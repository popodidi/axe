#!/bin/sh
# Run cargo in one target dir shared by every checkout of this repo on the
# machine, so N checkouts hold one build instead of N.
#
# Usage: scripts/cargo_shared.sh <cargo args>   (e.g. test --locked)
#
# A plain shared CARGO_TARGET_DIR is unsafe: workspace crates hash the same
# in every checkout and freshness is by mtime, so a checkout whose files are
# older than another checkout's last build silently gets that build. So:
# - one command at a time, tests included (flock; cargo's own lock is
#   released before tests run, and another build would replace the binaries);
# - when the last command ran in another checkout, touch this checkout's
#   workspace files so cargo rebuilds the workspace crates (deps stay cached).
#
# Size: nearly all of the dir is the workspace's own test binaries, and a
# checkout with another Cargo.lock or crate version gets new hashes, so its
# build lands beside the old one. A checkout switch rebuilds the workspace
# crates anyway, so it first deletes their old artifacts (no extra compile
# time). What one checkout piles up by itself is bounded by
# AXE_TARGET_CAP_GIB (default 8): past it, `cargo clean` first. One full
# `test --locked` is about 6 GiB, about 1 GiB of it dependencies, so 8
# holds one and a full clean recompiles little more than a switch does.
#
# Debug info: line tables only, and compressed on Linux, where every test
# program holds its own copy of it. That is the least that still gives file and
# line in a panic backtrace; uncompressed the dir is twice the size. It is set
# here and not in Cargo.toml, so CI and a developer's own builds stay as they
# are. CARGO_PROFILE_DEV_DEBUG=full brings all of it back; release builds are
# not touched.
#
# Free space: the command starts only with AXE_TARGET_MIN_FREE_GIB free
# (default 23: 7 for one full build, 16 that stay free for the rest of the
# machine; 0: no check). With less, the dir is cleaned first if that frees
# enough, else the script stops before cargo with exit code 1.
#
# The shared target dir is always ${XDG_CACHE_HOME:-$HOME/.cache}/axe-target
# (AXE_TARGET_DIR overrides are refused so parallel checkouts cannot leak
# per-checkout caches). The next build replaces its programs, so run them in
# here; for several steps under one lock, put them in a `cargo-<name>` file on
# PATH and run `scripts/cargo_shared.sh <name>`.
set -eu

dir=${XDG_CACHE_HOME:-$HOME/.cache}/axe-target
if [ -n "${AXE_TARGET_DIR:-}" ] && [ "$AXE_TARGET_DIR" != "$dir" ]; then
  echo "cargo_shared.sh: refusing AXE_TARGET_DIR=$AXE_TARGET_DIR; all checkouts share $dir" >&2
  exit 2
fi
cap=${AXE_TARGET_CAP_GIB:-8}
min_free=${AXE_TARGET_MIN_FREE_GIB:-23}
root=$(git -C "$(dirname "$0")/.." rev-parse --show-toplevel)
mkdir -p "$dir"
export CARGO_TARGET_DIR="$dir"
export CARGO_PROFILE_DEV_DEBUG="${CARGO_PROFILE_DEV_DEBUG:-line-tables-only}"
export CARGO_PROFILE_TEST_DEBUG="${CARGO_PROFILE_TEST_DEBUG:-$CARGO_PROFILE_DEV_DEBUG}"
case "$(uname -s) $* " in
  *" --release "* | *" -r "*) ;;
  # zlib, not zstd: the standard library cannot read zstd in a backtrace.
  Linux*) export CARGO_BUILD_RUSTFLAGS="${CARGO_BUILD_RUSTFLAGS:-} -Clink-arg=-Wl,--compress-debug-sections=zlib" ;;
esac

gib=1048576   # in KiB, the unit of `du -k` and `df -k` on Linux and macOS
used_kib() { du -sk "$dir" | cut -f1; }
free_kib() { df -Pk "$dir" | awk 'NR == 2 { print $4 }'; }
clean_all() {
  cargo clean --manifest-path "$root/Cargo.toml"
  mkdir -p "$dir"
}

exec 9>"$dir.lock"   # beside the dir: `cargo clean` removes the dir
if ! flock -n 9; then
  holder=$(cat "$dir.lock.owner" 2>/dev/null || true)
  holder_pid=${holder#pid=}
  holder_pid=${holder_pid%% *}
  if [ -n "$holder" ] && [ -n "$holder_pid" ] && kill -0 "$holder_pid" 2>/dev/null; then
    echo "cargo_shared.sh: waiting for shared target lock ($dir.lock; held by $holder)" >&2
  else
    echo "cargo_shared.sh: waiting for shared target lock ($dir.lock)" >&2
  fi
  flock 9
fi
printf 'pid=%s root=%s\n' "$$" "$root" >"$dir.lock.owner"

if [ "$(cat "$dir/.checkout" 2>/dev/null || echo "$root")" != "$root" ]; then
  # Only saves space: if it fails, the touch below still keeps builds right.
  for profile in dev release; do
    cargo clean --quiet --locked --manifest-path "$root/Cargo.toml" --workspace --profile "$profile" ||
      echo "cargo_shared.sh: could not delete the last checkout's $profile artifacts" >&2
  done
fi
if [ "$(used_kib)" -gt $((cap * gib)) ]; then
  clean_all
fi
if [ "${1:-}" != clean ] && [ "$(free_kib)" -lt $((min_free * gib)) ]; then
  if [ $(($(free_kib) + $(used_kib))) -ge $((min_free * gib)) ]; then
    echo "cargo_shared.sh: $(($(free_kib) / gib)) GiB free, $min_free GiB needed: cleaning $dir first" >&2
    clean_all
  fi
  if [ "$(free_kib)" -lt $((min_free * gib)) ]; then
    echo "cargo_shared.sh: not started, the disk is too full: $(($(free_kib) / gib)) GiB free, $min_free GiB needed" \
      "(one full build plus a reserve); $dir holds $(($(used_kib) / gib)) GiB." \
      "Free some space, or set AXE_TARGET_MIN_FREE_GIB to a lower number (0: no check)." >&2
    exit 1
  fi
fi
if [ "$(cat "$dir/.checkout" 2>/dev/null)" != "$root" ]; then
  git -C "$root" ls-files -z --cached --others --exclude-standard | (cd "$root" && xargs -0 -r touch -c)
  echo "$root" >"$dir/.checkout"
fi
exec cargo "$@"
