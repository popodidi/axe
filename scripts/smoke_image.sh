#!/usr/bin/env bash
# Smoke-test a built axe image: version, revision, health and the embedded UI.
# Usage: scripts/smoke_image.sh <image-ref> <git-commit> <version>
# Uses disposable state inside the container; never mount production data.
set -euo pipefail
image=$1 revision=$2 version=$3
name="axe-smoke-${RANDOM}-$$"
trap 'docker rm -f "$name" >/dev/null 2>&1 || true' EXIT

test "$(docker run --rm "$image" --version)" = "axe $version (${revision:0:12})"
docker run -d --name "$name" --entrypoint sh "$image" -c \
  'mkdir -p /tmp/state; DO_NOT_TRACK=1 AXE_DB=/tmp/state/axe.db AXE_CONFIG=/tmp/missing exec axe server --listen 0.0.0.0:8790' >/dev/null
# Reads need a credential since pages and the API are private: an owner API
# key, made from the ops token (there is no instance token).
key=
get() {
  docker exec "$name" python3 -c 'import sys, urllib.request; r = urllib.request.urlopen(urllib.request.Request("http://127.0.0.1:8790" + sys.argv[1], headers={"Authorization": "Bearer " + sys.argv[2]})); assert r.status == 200; sys.stdout.write(r.read().decode())' "$1" "$key"
}
# Without it a page is the login page (401).
anon_login() {
  docker exec "$name" python3 -c '
import urllib.error, urllib.request
try:
    urllib.request.urlopen("http://127.0.0.1:8790/")
    raise SystemExit("/ served without a sign-in")
except urllib.error.HTTPError as e:
    assert e.code == 401 and b"axe web login-link" in e.read()
'
}
for _ in $(seq 30); do get /healthz >/dev/null 2>&1 && break; sleep 1; done
get /healthz | grep -q '"ok":true'
key=$(docker exec -i "$name" python3 - http://127.0.0.1:8790 /tmp/state/ops.token < "$(dirname "$0")/owner_key.py")
get / | grep -qi '<html'
anon_login
test "$(docker exec "$name" cat /etc/axe-revision)" = "$revision"
# The doc store (git backend) writes and reads back.
docker exec "$name" python3 -c '
import json, sys, urllib.request
h = {"Authorization": "Bearer " + sys.argv[1], "Content-Type": "application/json"}
put = urllib.request.Request("http://127.0.0.1:8790/api/docs", method="POST", headers=h,
                             data=json.dumps({"path": "smoke.md", "content": "ok\n"}).encode())
assert urllib.request.urlopen(put).status == 201
get = urllib.request.Request("http://127.0.0.1:8790/api/docs/file?path=smoke.md", headers=h)
assert json.load(urllib.request.urlopen(get))["content"] == "ok\n"
' "$key"
echo "smoke ok: $image"
