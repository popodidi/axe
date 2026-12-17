#!/bin/sh
# Regression tests for scripts/cargo_shared.sh using synthetic git checkouts
# and a stub cargo binary (no real builds, no network).
#
# Usage: scripts/test_cargo_shared.sh
set -eu

root=$(cd "$(dirname "$0")/.." && pwd)
src_script=$root/scripts/cargo_shared.sh
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

fail() { echo "FAIL: $*" >&2; exit 1; }

make_checkout() {
  co=$1
  mkdir -p "$co/scripts"
  cp "$src_script" "$co/scripts/cargo_shared.sh"
  chmod 755 "$co/scripts/cargo_shared.sh"
  printf 'tracked\n' > "$co/tracked.rs"
  git -C "$co" init -q
  git -C "$co" config user.email "test@example.com"
  git -C "$co" config user.name "Test"
  git -C "$co" add scripts/cargo_shared.sh tracked.rs
  git -C "$co" commit -q -m "init"
}

co1=$work/co1
co2=$work/co2
make_checkout "$co1"
make_checkout "$co2"

stub=$work/bin
mkdir -p "$stub"
cat > "$stub/cargo" <<'EOF'
#!/bin/sh
set -eu
log=${STUB_LOG:?}
if [ "${1:-}" = "clean" ]; then
  printf 'clean %s\n' "$CARGO_TARGET_DIR" >> "$log"
  rm -rf "$CARGO_TARGET_DIR"
  exit 0
fi
if [ -n "${STUB_READY:-}" ]; then
  printf '%s\n' "$$" > "$STUB_READY"
fi
printf 'start %s %s %s\n' "${STUB_TAG:-run}" "$CARGO_TARGET_DIR" "$*" >> "$log"
if [ -n "${STUB_SLEEP:-}" ]; then
  sleep "$STUB_SLEEP"
fi
printf 'end %s %s\n' "${STUB_TAG:-run}" "$CARGO_TARGET_DIR" >> "$log"
EOF
chmod 755 "$stub/cargo"

cache=$work/cache
mkdir -p "$cache"
log=$work/events.log
base_path="$stub:/usr/local/bin:/usr/bin:/bin"

# 1. AXE_TARGET_DIR override to a per-task cache is refused without creating it.
bad_dir=$cache/axe-target-9999
if env PATH="$base_path" XDG_CACHE_HOME="$cache" AXE_TARGET_DIR="$bad_dir" STUB_LOG="$log" \
  sh "$co1/scripts/cargo_shared.sh" check >"$work/out1" 2>&1; then
  cat "$work/out1"
  fail "AXE_TARGET_DIR override was not refused"
fi
grep -q "refusing AXE_TARGET_DIR=$bad_dir" "$work/out1" || { cat "$work/out1"; fail "missing refusal message"; }
test ! -e "$bad_dir" || fail "per-task target dir was created"
test ! -e "$bad_dir.lock" || fail "per-task lock file was created"
echo "ok: refuses AXE_TARGET_DIR escape path"

# 2. Always uses shared XDG_CACHE_HOME/axe-target even if CARGO_TARGET_DIR was set elsewhere.
: > "$log"
env PATH="$base_path" XDG_CACHE_HOME="$cache" CARGO_TARGET_DIR="$work/other-target" STUB_LOG="$log" STUB_TAG="co1" \
  sh "$co1/scripts/cargo_shared.sh" check >"$work/out2" 2>&1
grep -q "^start co1 $cache/axe-target check$" "$log" || { cat "$log"; fail "did not use shared target dir"; }
test ! -e "$work/other-target" || fail "caller CARGO_TARGET_DIR was created"
echo "ok: enforces shared target dir"

# 3. Switching checkouts touches tracked and untracked files; same-checkout repeat does not.
printf 'untracked\n' > "$co2/untracked.rs"
touch -t 202001010000 "$co2/tracked.rs" "$co2/untracked.rs"
old_tracked=$(stat -c %Y "$co2/tracked.rs")
old_untracked=$(stat -c %Y "$co2/untracked.rs")
env PATH="$base_path" XDG_CACHE_HOME="$cache" STUB_LOG="$log" STUB_TAG="co2" \
  sh "$co2/scripts/cargo_shared.sh" check >"$work/out3" 2>&1
new_tracked=$(stat -c %Y "$co2/tracked.rs")
new_untracked=$(stat -c %Y "$co2/untracked.rs")
test "$new_tracked" -gt "$old_tracked" || fail "tracked file mtime not refreshed on checkout switch"
test "$new_untracked" -gt "$old_untracked" || fail "untracked file mtime not refreshed on checkout switch"
touch -t 202001010000 "$co2/tracked.rs"
env PATH="$base_path" XDG_CACHE_HOME="$cache" STUB_LOG="$log" STUB_TAG="co2-again" \
  sh "$co2/scripts/cargo_shared.sh" check >"$work/out3b" 2>&1
same_tracked=$(stat -c %Y "$co2/tracked.rs")
test "$same_tracked" -eq "$old_tracked" || fail "same checkout unnecessarily re-touched files"
echo "ok: cross-checkout touch refreshes workspace files"

# 4. Concurrent builds serialize under flock and report lock contention.
: > "$log"
ready=$work/co1.ready
env PATH="$base_path" XDG_CACHE_HOME="$cache" STUB_LOG="$log" STUB_TAG="first" STUB_SLEEP=1 STUB_READY="$ready" \
  sh "$co1/scripts/cargo_shared.sh" test >"$work/out4a" 2>&1 &
p1=$!
i=0
while [ ! -s "$ready" ]; do
  i=$((i + 1))
  test "$i" -lt 100 || fail "first build did not acquire lock"
  sleep 0.05
done
env PATH="$base_path" XDG_CACHE_HOME="$cache" STUB_LOG="$log" STUB_TAG="second" \
  sh "$co2/scripts/cargo_shared.sh" test >"$work/out4b" 2>&1 &
p2=$!
wait "$p1"
wait "$p2"
grep -q "waiting for shared target lock" "$work/out4b" || { cat "$work/out4b"; fail "no lock-wait message"; }
grep -q "root=$co1" "$work/out4b" || { cat "$work/out4b"; fail "lock holder root missing"; }
order=$(awk '{print $1 ":" $2}' "$log" | tr '\n' ' ')
test "$order" = "start:first end:first start:second end:second " || { cat "$log"; fail "concurrent builds overlapped: $order"; }
echo "ok: concurrent builds serialize cleanly"

# 5. Exceeding AXE_TARGET_CAP_GIB triggers cargo clean before running.
: > "$log"
env PATH="$base_path" XDG_CACHE_HOME="$cache" AXE_TARGET_CAP_GIB=0 STUB_LOG="$log" STUB_TAG="cap" \
  sh "$co2/scripts/cargo_shared.sh" check >"$work/out5" 2>&1
head -n 1 "$log" | grep -q "^clean $cache/axe-target$" || { cat "$log"; fail "cap did not trigger cargo clean"; }
grep -q "^start cap $cache/axe-target check$" "$log" || { cat "$log"; fail "command did not run after clean"; }
echo "ok: size cap triggers cargo clean"
