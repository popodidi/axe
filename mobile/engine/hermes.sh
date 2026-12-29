#!/usr/bin/env bash
# Builds the JavaScript engine that this app's React Native ships, for Linux:
#   engine/hermes.sh <output file>
# Nobody publishes it for Linux. engine/run.mjs fails when TAG is not the one in
# react-native/sdks/.hermesv1version, so update both lines with React Native.
# Needs git, cmake, ninja, a C++ compiler, python3 and ICU's headers.
set -euo pipefail

TAG=hermes-v260318099.0.5
COMMIT=9a115f15785851f4ff2747ebb090ddd066fc8ad2

out=$(realpath -m "${1:?usage: engine/hermes.sh <output file>}")
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

git init -q "$tmp/src"
git -C "$tmp/src" fetch -q --depth 1 https://github.com/facebook/hermes "refs/tags/$TAG"
[ "$(git -C "$tmp/src" rev-parse 'FETCH_HEAD^{commit}')" = "$COMMIT" ] || { echo "$TAG is not $COMMIT" >&2; exit 1; }
git -C "$tmp/src" checkout -q FETCH_HEAD
cmake -S "$tmp/src" -B "$tmp/build" -G Ninja -DCMAKE_BUILD_TYPE=Release >"$tmp/cmake.log" || { cat "$tmp/cmake.log"; exit 1; }
cmake --build "$tmp/build" --target hermes -j "${JOBS:-$(nproc)}" >"$tmp/build.log" || { tail -50 "$tmp/build.log"; exit 1; }
mkdir -p "$(dirname "$out")"
install -m 755 "$tmp/build/bin/hermes" "$out"
