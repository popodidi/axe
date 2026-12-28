#!/usr/bin/env bash
# What a release keeps working, for a candidate `axe` and one older release
# (release-gate.yml, job compat-n1, runs it for the previous minor and the
# oldest one promised, scripts/compat_minors.py; "previous" below is either):
# a database written by that release opens and migrates under the candidate, that release's CLI works against the candidate
# server, and so does its node, unless the candidate raised the nodes' minimum
# protocol past it: then it is paused cleanly until it is upgraded. Disposable state in a scratch HOME on loopback; no
# network beyond 127.0.0.1.
#
# 1. The previous release's server, node and CLI run a stub task (its
#    database is the fixture, at that release's schema).
# 2. The candidate server opens the same database: it migrates to this
#    checkout's SCHEMA_VERSION (crates/axe-core/src/db.rs) and the first task
#    reads back.
# 3. The previous release's CLI adds, reads and changes tasks, bots, chats,
#    services, docs and subscriptions on the candidate server, and `GET /api/version` serves its protocol. Its node, by protocol:
#    - served (`min_node_protocol` or above): it runs a second stub task;
#    - older (a contract release): it stays connected across the server's
#      upgrade, gets HTTP 426 `upgrade_required` for new work, finishes the
#      run it has, starts nothing, and the candidate's node, started in its
#      place, runs what waited.
#
# Usage: scripts/compat_n1.sh <candidate-axe> <previous-axe>
set -euo pipefail

new=$(realpath "${1:?usage: compat_n1.sh <candidate-axe> <previous-axe>}")
old=$(realpath "${2:?usage: compat_n1.sh <candidate-axe> <previous-axe>}")
root=$(cd "$(dirname "$0")/.." && pwd)
schema=$(sed -n 's/^\(pub \)\{0,1\}const SCHEMA_VERSION: i64 = \([0-9]*\);/\2/p' "$root/crates/axe-core/src/db.rs")
test -n "$schema" || { echo "FAIL: no SCHEMA_VERSION in crates/axe-core/src/db.rs" >&2; exit 1; }

work=$(mktemp -d)
pid= node=
cleanup() {
  rm -f "$work/hold"
  if [ -n "$node" ]; then kill "$node" 2>/dev/null || true; wait "$node" 2>/dev/null || true; fi
  if [ -n "$pid" ]; then kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; fi
  rm -rf "$work"
}
trap cleanup EXIT
mkdir -p "$work/home" "$work/old" "$work/new"
# Each binary alone in its own PATH dir: the stub agent calls `axe`, and that
# must be the same release as the node running it.
ln -s "$old" "$work/old/axe"
ln -s "$new" "$work/new/axe"
port=$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
url=http://127.0.0.1:$port
db=$work/home/.local/share/axe/axe.db

fail() { echo "FAIL: $*" >&2; for f in "$work"/*.log; do [ -f "$f" ] && { echo "== $f" >&2; tail -n 40 "$f" >&2; }; done; exit 1; }
# with <old|new> <args...>: that release's `axe` in a clean environment.
with() {
  local which=$1; shift
  env -i DO_NOT_TRACK=1 HOME="$work/home" PATH="$work/$which:/usr/bin:/bin" AXE_SERVER="$url" axe "$@"
}
serve() {
  local which=$1
  # env execs axe, so $! is the server itself.
  env -i DO_NOT_TRACK=1 HOME="$work/home" PATH="$work/$which:/usr/bin:/bin" \
    "$work/$which/axe" server --no-auth --listen "127.0.0.1:$port" > "$work/server-$which.log" 2>&1 &
  pid=$!
  for _ in $(seq 60); do
    kill -0 "$pid" 2>/dev/null || fail "the $which server exited"
    curl -fsS "$url/healthz" > /dev/null 2>&1 && return 0
    sleep 1
  done
  fail "the $which server is not healthy after 60 s"
}
stop() { kill "$pid"; wait "$pid" 2>/dev/null || true; pid=; }
user_version() { python3 -c 'import sqlite3, sys; print(sqlite3.connect(sys.argv[1]).execute("PRAGMA user_version").fetchone()[0])' "$db"; }
state_of() { with new task show "$1" | sed -n 's/^state: //p'; }
# add_stub <which> <title>: add a stub task, print its id.
add_stub() {
  local out
  out=$(with "$1" task add --owner bot:cos --label compat --title "$2" --agent stub) || fail "$1 CLI: task add"
  printf '%s\n' "$out" | grep -Eo '[0-9]+' | head -n 1
}
# daemon <old|new>: that release's node, running until stop_node.
daemon() {
  env -i DO_NOT_TRACK=1 HOME="$work/home" PATH="$work/$1:/usr/bin:/bin" AXE_SERVER="$url" \
    "$work/$1/axe" node > "$work/daemon-$1.log" 2>&1 &
  node=$!
}
stop_node() { kill "$node"; wait "$node" 2>/dev/null || true; node=; }
# until_state <id> <state> <seconds>
until_state() {
  for _ in $(seq "$3"); do
    test "$(state_of "$1")" = "$2" && return 0
    kill -0 "$node" 2>/dev/null || fail "the node exited while task $1 was to be $2"
    sleep 1
  done
  fail "task $1 is '$(state_of "$1")', not $2, after $3 s"
}
# stub_task <which> <title>: add a stub task, run one node pass, expect done.
stub_task() {
  local which=$1 title=$2 id state
  id=$(add_stub "$which" "$title")
  with "$which" node --once > "$work/node-$which.log" 2>&1 || fail "$which node --once"
  state=$(with "$which" task show "$id" | sed -n 's/^state: //p')
  test "$state" = done || fail "$which node: task $id is '$state', not done"
  echo "$id"
}

echo "previous: $(with old --version)  candidate: $(with new --version)  schema: $schema"
with old init > /dev/null
# The stub agent waits while $work/hold exists: a run in progress.
config=$work/home/.config/axe/config.toml
sed -i "s|^cmd = \[\"sh\", \"-c\", \"|&while [ -e $work/hold ]; do sleep 1; done; |" "$config"
grep -qF "$work/hold" "$config" || fail "no stub agent to hold in $config"

# 1. The fixture: the previous release's own database.
serve old
with old bot add cos > /dev/null || fail "old CLI: bot add"
old_protocol=$(curl -fsS "$url/api/version" | python3 -c 'import json, sys; print(json.load(sys.stdin)["protocol"])')
first=$(stub_task old "written by the previous release")
# A run in progress, with its node, across the server's upgrade.
touch "$work/hold"
running=$(add_stub old "in progress when the server is upgraded")
daemon old
until_state "$running" in_progress 60
stop
before=$(user_version)
echo "ok: previous release wrote schema $before (task $first done)"
test "$before" -le "$schema" || fail "previous schema $before is newer than the candidate's $schema"

# 2. The candidate server migrates it.
serve new
after=$(user_version)
test "$after" = "$schema" || fail "candidate left schema $after, not $schema"
state=$(with new task show "$first" | sed -n 's/^state: //p')
test "$state" = done || fail "candidate CLI: task $first is '$state' after the migration"
echo "ok: candidate migrated schema $before -> $after; task $first reads back"

# 3. The previous node and CLI against the candidate server.
# The candidate serves the previous release's protocol level.
curl -fsS "$url/api/version" | python3 -c '
import json, sys
v, p = json.load(sys.stdin), int(sys.argv[1])
lo, hi = v["min_protocol"], v["protocol"]
assert lo <= p <= hi, f"protocol {p} outside {lo}..{hi}"
print(f"ok: candidate serves protocols {lo}..{hi}, previous release speaks {p}")
' "$old_protocol" || fail "candidate does not serve protocol $old_protocol"
min_node=$(curl -fsS "$url/api/version" | python3 -c '
import json, sys
v = json.load(sys.stdin)
print(v.get("min_node_protocol", v["min_protocol"]))')
if [ "$old_protocol" -ge "$min_node" ]; then
  rm "$work/hold"
  until_state "$running" done 90
  stop_node
  second=$(stub_task old "run by the previous node on the candidate server")
  echo "ok: previous node ran task $second on the candidate server"
else
  # Paused: its log says why, its run goes on, new work waits.
  for _ in $(seq 90); do
    grep -q "server needs protocol >= $min_node" "$work/daemon-old.log" && break
    kill -0 "$node" 2>/dev/null || fail "the previous node exited instead of pausing"
    sleep 1
  done
  grep -q "server needs protocol >= $min_node" "$work/daemon-old.log" \
    || fail "the previous node did not say it is below protocol $min_node"
  second=$(add_stub old "waits for the node's upgrade")
  code=$(curl -sS -o "$work/426.json" -w '%{http_code}' -H "x-axe-protocol: $old_protocol" \
    -H 'content-type: application/json' "$url/api/dispatcher/operation" -d "$(python3 - "$db" <<'PY'
import json, sqlite3, sys
node, generation = sqlite3.connect(sys.argv[1]).execute("SELECT id, generation FROM dispatcher").fetchone()
print(json.dumps({"dispatcher": node, "generation": generation, "operation_id": "compat-n1",
                  "op": "claim", "body": {"claim": "dispatch:compat-n1"}}))
PY
)")
  test "$code" = 426 && grep -q '"upgrade_required"' "$work/426.json" \
    || fail "a claim by the previous node got $code $(cat "$work/426.json"), not 426 upgrade_required"
  test "$(state_of "$running")" = in_progress || fail "task $running did not survive the pause"
  rm "$work/hold"
  until_state "$running" done 60
  sleep 10
  test "$(state_of "$second")" = pending || fail "the paused node took task $second"
  echo "ok: previous node is paused (426, needs $min_node); it finished task $running and left task $second"
  stop_node
  daemon new
  until_state "$second" done 60
  stop_node
  echo "ok: the candidate's node in its place ran task $second"
fi
# Its CLI: a command that fails or that it cannot parse the reply of (it then
# retries, so the time is bounded) is a break. A removed one is dropped here
# only when no release in the promise has it.
cli() {
  timeout 20 env -i DO_NOT_TRACK=1 HOME="$work/home" PATH="$work/old:/usr/bin:/bin" AXE_SERVER="$url" \
    axe "$@" > "$work/cli.log" 2>&1 || fail "old CLI: axe $*"
}
echo hello > "$work/note.md"
cli task list --all
cli task show "$first"
cli task note "$first" "a note"
cli bot add helper --label compat
cli bot list
cli bot show cos
cli bot set cos --why compat --notes-file "$work/note.md"
cli bot pause helper
cli bot resume helper
cli bot schedule add tick --bot cos --cron "0 5 * * *" --objective compat --why compat
cli bot schedule rm tick --bot cos --why compat
cli chat new --with bot:cos
cli chat list
cli service set compat-svc --owner bot:cos --command "sleep 1000"
cli service list
cli service rm compat-svc
cli subscription set --label compat
cli subscription rm --label compat
cli doc set compat/note.md "$work/note.md"
cli doc show compat/note.md
# Routes older clients call and this release's own do not: `task claim`
# (a CLI before v0.17), removing a subscription (Axe Desktop before v0.17) and
# a bot's services.
route() {
  curl -sS --fail-with-body -X "$1" -H "x-axe-protocol: $old_protocol" -H 'content-type: application/json' \
    ${3:+-d "$3"} "$url$2" > "$work/route.log" 2>&1 || fail "$1 $2"
}
route POST /api/claim '{"by":"compat"}'
route POST /api/subscriptions '{"principal":"bot:cos","label":"compat","why":"compat"}'
route POST /api/subscriptions/remove '{"principal":"bot:cos","label":"compat","why":"compat"}'
route GET /api/bots/cos/services
echo "ok: previous CLI and routes work on the candidate server"
stop
echo "compat-n1 ok"
