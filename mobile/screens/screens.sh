#!/usr/bin/env bash
# Installs a built app, walks through it on a made-up server and keeps a
# picture of each main screen, light and dark:
#   screens/screens.sh android <file.apk> <out dir>   on the running emulator
#   screens/screens.sh ios <Some.app> <out dir>       on a simulator it starts
# Needs `npm ci`, Node 24, Java 17 or later, and adb or Xcode. DEVICE picks the iPhone.
set -euo pipefail

platform=$1
app=$(cd "$(dirname "$2")" && pwd)/$(basename "$2")
mkdir -p "$3"
out=$(cd "$3" && pwd)
here=$(cd "$(dirname "$0")" && pwd)

# Maestro drives both kinds of phone. Pinned, and it reports nothing home.
version=2.14.0
sha256=8ec4d45b57d8fe1cabac5063fba93fe8badd1b0768a01918be2c192b28b96500
export MAESTRO_CLI_NO_ANALYTICS=1 MAESTRO_CLI_ANALYSIS_NOTIFICATION_DISABLED=true MAESTRO_DISABLE_UPDATE_CHECK=1
export MAESTRO_DRIVER_STARTUP_TIMEOUT=180000
tool=${XDG_CACHE_HOME:-$HOME/.cache}/maestro-$version
if [ ! -x "$tool/maestro/bin/maestro" ]; then
  mkdir -p "$tool"
  curl -fsSL --retry 3 -o "$tool/maestro.zip" "https://github.com/mobile-dev-inc/maestro/releases/download/cli-$version/maestro.zip"
  echo "$sha256  $tool/maestro.zip" | shasum -a 256 -c -
  unzip -q "$tool/maestro.zip" -d "$tool"
fi

node "$here/server.mjs" &
server=$!
trap 'kill $server' EXIT
curl -fsS --retry 20 --retry-delay 1 --retry-connrefused -o /dev/null http://localhost:8787/healthz

case $platform in
  android)
    device=$(adb get-serialno)
    adb install -r "$app"
    # The phone's own localhost:8787 is the made-up server, as on a simulator.
    adb reverse tcp:8787 tcp:8787
    # Under reduced motion the working mark keeps still. Maestro waits for a
    # still screen before each step.
    adb shell settings put global animator_duration_scale 0
    adb shell settings put global transition_animation_scale 0
    adb shell settings put global window_animation_scale 0
    mode() { adb shell cmd uimode night "$([ "$1" = dark ] && echo yes || echo no)"; }
    ;;
  ios)
    device=$(xcrun simctl list devices available -j | DEVICE=${DEVICE:-iPhone 17} python3 -c '
import json, os, sys
found = [d["udid"] for _, ds in sorted(json.load(sys.stdin)["devices"].items()) for d in ds if d["name"] == os.environ["DEVICE"]]
print(found[-1] if found else sys.exit("no such simulator: " + os.environ["DEVICE"]))')
    xcrun simctl bootstatus "$device" -b
    xcrun simctl spawn "$device" defaults write com.apple.Accessibility ReduceMotionEnabled -bool true
    xcrun simctl install "$device" "$app"
    mode() { xcrun simctl ui "$device" appearance "$1"; }
    ;;
  *) echo "usage: $0 android|ios <app> <out dir>" >&2; exit 2 ;;
esac

for m in light dark; do
  mode "$m"
  rm -rf "$out/log-$m"
  "$tool/maestro/bin/maestro" --device "$device" test -e MODE="$m" --debug-output "$out/log-$m" --flatten-debug-output "$here/flow.yaml"
  mv "$out/log-$m"/*/takeScreenshot/*.png "$out"
done
