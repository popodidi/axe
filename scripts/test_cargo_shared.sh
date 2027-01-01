#!/bin/sh
# Regression tests for scripts/cargo_shared.sh using synthetic git checkouts
# and a stub cargo binary (no real builds, no network).
#
# Usage: scripts/test_cargo_shared.sh
set -eu
unset AXE_TARGET_CAP_GIB AXE_TARGET_DIR AXE_TARGET_MIN_FREE_GIB
unset CARGO_PROFILE_DEV_DEBUG CARGO_PROFILE_TEST_DEBUG CARGO_BUILD_RUSTFLAGS   # a caller's settings must not leak in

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
  case " $* " in
    *" --workspace "*)
      printf 'clean-workspace %s\n' "$*" >> "$log"
      exit "${STUB_WORKSPACE_CLEAN_EXIT:-0}" ;;
  esac
  printf 'clean %s\n' "$CARGO_TARGET_DIR" >> "$log"
  rm -rf "$CARGO_TARGET_DIR"
  exit 0
fi
if [ -n "${STUB_READY:-}" ]; then
  printf '%s\n' "$$" > "$STUB_READY"
fi
printf 'debug dev=%s test=%s flags=%s\n' "${CARGO_PROFILE_DEV_DEBUG:-}" "${CARGO_PROFILE_TEST_DEBUG:-}" \
  "${CARGO_BUILD_RUSTFLAGS:-}" >> "$log"
printf 'start %s %s %s\n' "${STUB_TAG:-run}" "$CARGO_TARGET_DIR" "$*" >> "$log"
if [ -n "${STUB_SLEEP:-}" ]; then
  sleep "$STUB_SLEEP"
fi
printf 'end %s %s\n' "${STUB_TAG:-run}" "$CARGO_TARGET_DIR" >> "$log"
EOF
# A disk with STUB_FREE_GIB free (default: plenty), plus what the target dir
# held once it is cleaned. STUB_HELD_GIB is that size (default: the real one).
cat > "$stub/df" <<'EOF'
#!/bin/sh
free=${STUB_FREE_GIB:-1000}
[ -e "$CARGO_TARGET_DIR/held" ] || free=$((free + ${STUB_HELD_GIB:-0}))
echo 'Filesystem 1024-blocks Used Available Capacity Mounted on'
echo "/dev/stub 0 0 $((free * 1048576)) 0% /"
EOF
cat > "$stub/du" <<'EOF'
#!/bin/sh
[ -n "${STUB_HELD_GIB:-}" ] || exec /usr/bin/du "$@"
held=0
[ ! -e "$CARGO_TARGET_DIR/held" ] || held=$STUB_HELD_GIB
printf '%s\t%s\n' "$((held * 1048576))" "$CARGO_TARGET_DIR"
EOF
chmod 755 "$stub/cargo" "$stub/df" "$stub/du"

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
order=$(awk '/^(start|end) / {print $1 ":" $2}' "$log" | tr '\n' ' ')
test "$order" = "start:first end:first start:second end:second " || { cat "$log"; fail "concurrent builds overlapped: $order"; }
echo "ok: concurrent builds serialize cleanly"

# 5. Exceeding AXE_TARGET_CAP_GIB triggers cargo clean before running.
: > "$log"
env PATH="$base_path" XDG_CACHE_HOME="$cache" AXE_TARGET_CAP_GIB=0 STUB_LOG="$log" STUB_TAG="cap" \
  sh "$co2/scripts/cargo_shared.sh" check >"$work/out5" 2>&1
head -n 1 "$log" | grep -q "^clean $cache/axe-target$" || { cat "$log"; fail "cap did not trigger cargo clean"; }
grep -q "^start cap $cache/axe-target check$" "$log" || { cat "$log"; fail "command did not run after clean"; }
echo "ok: size cap triggers cargo clean"

# 6. A checkout switch deletes the workspace artifacts (dev and release) and keeps the
# rest; a repeat in the same checkout deletes nothing.
: > "$log"
echo dep > "$cache/axe-target/dep"
env PATH="$base_path" XDG_CACHE_HOME="$cache" STUB_LOG="$log" STUB_TAG="switch" \
  sh "$co1/scripts/cargo_shared.sh" check >"$work/out6" 2>&1
order=$(awk '$1 != "debug" {print $1}' "$log" | tr '\n' ' ')
test "$order" = "clean-workspace clean-workspace start end " || { cat "$log"; fail "switch did not clean the workspace first: $order"; }
grep -q "^clean-workspace .*--manifest-path $co1/Cargo.toml .*--profile dev" "$log" || { cat "$log"; fail "dev artifacts not cleaned"; }
grep -q "^clean-workspace .*--profile release" "$log" || { cat "$log"; fail "release artifacts not cleaned"; }
test -e "$cache/axe-target/dep" || fail "switch deleted dependency artifacts"
: > "$log"
env PATH="$base_path" XDG_CACHE_HOME="$cache" STUB_LOG="$log" STUB_TAG="repeat" \
  sh "$co1/scripts/cargo_shared.sh" check >"$work/out6b" 2>&1
if grep -q "^clean" "$log"; then cat "$log"; fail "same checkout cleaned"; fi
echo "ok: checkout switch deletes only workspace artifacts"

# 7. If that clean fails, the command still runs, on touched files.
: > "$log"
touch -t 202001010000 "$co2/tracked.rs"
env PATH="$base_path" XDG_CACHE_HOME="$cache" STUB_LOG="$log" STUB_TAG="failed-clean" STUB_WORKSPACE_CLEAN_EXIT=101 \
  sh "$co2/scripts/cargo_shared.sh" check >"$work/out7" 2>&1 || { cat "$work/out7"; fail "failed clean stopped the command"; }
grep -q "could not delete the last checkout's dev artifacts" "$work/out7" || { cat "$work/out7"; fail "no failed-clean message"; }
grep -q "^start failed-clean " "$log" || { cat "$log"; fail "command did not run after a failed clean"; }
test "$(stat -c %Y "$co2/tracked.rs")" -gt "$old_tracked" || fail "files not touched after a failed clean"
echo "ok: failed workspace clean does not block or stale the build"

# 8-12: a disk with $1 GiB free and $2 GiB in the target dir, needing 20 GiB
# free unless the caller sets AXE_TARGET_MIN_FREE_GIB.
on_disk() {
  free=$1 held=$2
  shift 2
  : > "$log"
  mkdir -p "$cache/axe-target"
  echo "$co1" > "$cache/axe-target/.checkout"
  touch "$cache/axe-target/held"
  env PATH="$base_path" XDG_CACHE_HOME="$cache" STUB_LOG="$log" STUB_TAG="disk" STUB_FREE_GIB="$free" \
    STUB_HELD_GIB="$held" AXE_TARGET_MIN_FREE_GIB="${min_free-20}" CARGO_PROFILE_DEV_DEBUG="${debug-}" \
    sh "$co1/scripts/cargo_shared.sh" "$@" >"$work/out_disk" 2>&1
}
events() { awk '$1 != "debug" {print $1}' "$log" | tr '\n' ' '; }
fail_disk() { cat "$work/out_disk" "$log"; fail "$*"; }

# 8. Just enough space: runs, cleans nothing. One GiB less, nothing to clean: stops.
on_disk 20 5 check || fail_disk "stopped with enough space"
test "$(events)" = "start end " || fail_disk "did not just run with enough space"
if on_disk 19 0 check; then fail_disk "ran one GiB below the limit"; fi
echo "ok: runs with just enough free space"

# 9. Too little, but the target dir holds the rest: cleans it, then runs.
on_disk 16 5 check || fail_disk "stopped although cleaning frees enough"
test "$(events)" = "clean start end " || fail_disk "did not clean first"
grep -q "16 GiB free, 20 GiB needed: cleaning" "$work/out_disk" || fail_disk "no cleaning message"
echo "ok: cleans the target dir when that frees enough space"

# 10. Too little even after a clean: stops before cargo, keeps the build and
# says why. `clean` itself still runs.
if on_disk 14 5 check; then fail_disk "ran on a disk that is too full"; fi
test ! -s "$log" || fail_disk "called cargo on a disk that is too full"
grep -q "14 GiB free, 20 GiB needed" "$work/out_disk" || fail_disk "sizes missing"
grep -q "holds 5 GiB" "$work/out_disk" || fail_disk "size of the target dir missing"
grep -q "AXE_TARGET_MIN_FREE_GIB" "$work/out_disk" || fail_disk "override not named"
on_disk 14 5 clean || fail_disk "refused to clean a full disk"
echo "ok: stops before the build when the disk is too full"

# 11. The check is on by default; AXE_TARGET_MIN_FREE_GIB=0 turns it off.
if min_free='' on_disk 14 0 check; then fail_disk "no check by default"; fi
min_free=0
on_disk 1 5 check || fail_disk "override did not run"
test "$(events)" = "start end " || fail_disk "override did not just run"
unset min_free
echo "ok: AXE_TARGET_MIN_FREE_GIB overrides the check"

# 12. Dev and test builds carry line tables only, compressed on Linux, unless
# the caller asks for more. Release builds get no extra flags.
on_disk 20 5 test || fail_disk "stopped with enough space"
grep -q "^debug dev=line-tables-only test=line-tables-only " "$log" || fail_disk "debug info not reduced"
if [ "$(uname -s)" = Linux ]; then
  grep -q "^debug .*--compress-debug-sections=zlib$" "$log" || fail_disk "debug info not compressed"
fi
on_disk 20 5 build --release || fail_disk "release build failed"
grep -q "^debug .* flags=$" "$log" || fail_disk "release build got extra flags"
debug=full
on_disk 20 5 test || fail_disk "full debug info failed"
grep -q "^debug dev=full test=full " "$log" || fail_disk "the caller's debug level was not kept"
echo "ok: small debug info by default"
