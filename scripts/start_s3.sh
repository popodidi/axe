#!/usr/bin/env bash
# Start a local S3 server (Versity S3 Gateway, https://github.com/versity/versitygw)
# for crates/axe/tests/blobs.rs and print the AXE_TEST_S3_* variables it needs.
# It checks request signatures, listens on loopback only, and gets credentials
# made up here, so they are worth nothing anywhere else. Linux x86_64. It runs
# until it is killed: its process ID is in the folder named on stderr.
set -euo pipefail

VERSION=1.12.0
SHA256=15b44981a0e50e3c96eaa44c416b396a12122fe3f625e71f2db1c26cf36d508e

dir=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/axe-s3.XXXXXX")
curl -fsSL --retry 3 -o "$dir/server.tar.gz" \
  "https://github.com/versity/versitygw/releases/download/v$VERSION/versitygw_v${VERSION}_Linux_x86_64.tar.gz"
echo "$SHA256  $dir/server.tar.gz" | sha256sum -c - >&2
mkdir "$dir/bin" "$dir/data" "$dir/meta"
tar -xzf "$dir/server.tar.gz" -C "$dir/bin" --strip-components=1

access=$(openssl rand -hex 10) secret=$(openssl rand -hex 20)
port=$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
ROOT_ACCESS_KEY=$access ROOT_SECRET_KEY=$secret \
  nohup "$dir/bin/versitygw" --port "127.0.0.1:$port" --region us-east-1 \
  posix --sidecar "$dir/meta" "$dir/data" >"$dir/log" 2>&1 &
echo $! >"$dir/pid"
echo "S3 server: $dir" >&2

for _ in $(seq 50); do
  # Any answer will do: an unsigned request is refused with 403.
  if curl -s -o /dev/null "http://127.0.0.1:$port/"; then
    echo "AXE_TEST_S3_ENDPOINT=http://127.0.0.1:$port"
    echo "AXE_TEST_S3_ACCESS_KEY=$access"
    echo "AXE_TEST_S3_SECRET_KEY=$secret"
    exit 0
  fi
  sleep 0.2
done
cat "$dir/log" >&2
exit 1
