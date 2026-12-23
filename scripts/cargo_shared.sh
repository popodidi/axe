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
# AXE_TARGET_CAP_GIB (default 12): past it, `cargo clean` first. One full
# `test --locked` is about 9.5 GiB, about 1 GiB of it dependencies, so 12
# holds one and a full clean recompiles little more than a switch does. Both
# run before the command, so the peak is the cap plus what one command writes.
#
# The shared target dir is always ${XDG_CACHE_HOME:-$HOME/.cache}/axe-target
# (AXE_TARGET_DIR overrides are refused so parallel checkouts cannot leak
# per-checkout caches). Copy a binary out before running it outside this
# script: the next build replaces it.
set -eu

dir=${XDG_CACHE_HOME:-$HOME/.cache}/axe-target
if [ -n "${AXE_TARGET_DIR:-}" ] && [ "$AXE_TARGET_DIR" != "$dir" ]; then
  echo "cargo_shared.sh: refusing AXE_TARGET_DIR=$AXE_TARGET_DIR; all checkouts share $dir" >&2
  exit 2
fi
cap=${AXE_TARGET_CAP_GIB:-12}
root=$(git -C "$(dirname "$0")/.." rev-parse --show-toplevel)
mkdir -p "$dir"
export CARGO_TARGET_DIR="$dir"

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
if [ "$(du -s --block-size=1G "$dir" | cut -f1)" -gt "$cap" ]; then
  cargo clean --manifest-path "$root/Cargo.toml"
  mkdir -p "$dir"
fi
if [ "$(cat "$dir/.checkout" 2>/dev/null)" != "$root" ]; then
  git -C "$root" ls-files -z --cached --others --exclude-standard | (cd "$root" && xargs -0 -r touch -c)
  echo "$root" >"$dir/.checkout"
fi
exec cargo "$@"
