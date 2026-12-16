#!/bin/sh
# Run cargo in one target dir shared by every checkout of this repo on the
# machine, so N checkouts hold one build (~8-15 GiB) instead of N.
#
# Usage: scripts/cargo_shared.sh <cargo args>   (e.g. test --locked)
#
# A plain shared CARGO_TARGET_DIR is unsafe: workspace crates hash the same
# in every checkout and freshness is by mtime, so a checkout whose files are
# older than another checkout's last build silently gets that build. So:
# - one command at a time, tests included (flock; cargo's own lock is
#   released before tests run, and another build would replace the binaries);
# - when the last command ran in another checkout, touch this checkout's
#   tracked files so cargo rebuilds the workspace crates (deps stay cached);
# - past AXE_TARGET_CAP_GIB (default 30), `cargo clean` first.
#
# AXE_TARGET_DIR overrides the dir (default ~/.cache/axe-target). Copy a
# binary out before running it outside this script: the next build replaces it.
set -eu

dir=${AXE_TARGET_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/axe-target}
cap=${AXE_TARGET_CAP_GIB:-30}
root=$(git -C "$(dirname "$0")/.." rev-parse --show-toplevel)
mkdir -p "$dir"
export CARGO_TARGET_DIR="$dir"

exec 9>"$dir.lock"   # beside the dir: `cargo clean` removes the dir
flock 9
if [ "$(du -s --block-size=1G "$dir" | cut -f1)" -gt "$cap" ]; then
  cargo clean
  mkdir -p "$dir"
fi
if [ "$(cat "$dir/.checkout" 2>/dev/null)" != "$root" ]; then
  git -C "$root" ls-files -z | (cd "$root" && xargs -0 touch -c)
  echo "$root" >"$dir/.checkout"
fi
cargo "$@"
