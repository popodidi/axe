#!/usr/bin/env bash
# Installs a built app, walks through it on a made-up server and keeps a
# picture of each main screen, light and dark, and of a widget and the tiles at the largest text:
#   screens/screens.sh android <file.apk> <out dir>   on the running emulator
#   screens/screens.sh ios <Some.app> <out dir>       on a simulator it starts
# and tries the widget that wants to get out of its closed page (breakout.yaml):
# breakout.txt lists each attempt. PACKETS: a packet capture of the phone that
# is being written, to know which names it looks up.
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
export MAESTRO_DRIVER_STARTUP_TIMEOUT=420000
tool=${XDG_CACHE_HOME:-$HOME/.cache}/maestro-$version
if [ ! -x "$tool/maestro/bin/maestro" ]; then
  mkdir -p "$tool"
  curl -fsSL --retry 3 -o "$tool/maestro.zip" "https://github.com/mobile-dev-inc/maestro/releases/download/cli-$version/maestro.zip"
  echo "$sha256  $tool/maestro.zip" | shasum -a 256 -c -
  unzip -q "$tool/maestro.zip" -d "$tool"
fi

# The break-out widget's outside is this machine, as the phone reaches it: on a
# simulator at its address in the network, which a proxy treats unlike localhost.
case $platform in
  android) export OUT_HOST=10.0.2.2 ;;
  ios) OUT_HOST=$(ipconfig getifaddr "$(route -n get default | awk '/interface:/ { print $2 }')"); export OUT_HOST ;;
esac
# It remembers what is read and written, as a server does: each walk gets a new one.
server=
again=
stop() { [ -z "$server" ] || { kill "$server" && wait "$server"; } 2> /dev/null || true; }
photos=$(mktemp -d)
trap 'stop; [ -z "$again" ] || kill "$again"; rm -rf "$photos"' EXIT
serve() {
  stop
  node "$here/server.mjs" &
  server=$!
  # The first one builds the models: 20 s on a CI machine, minutes on a busy Mac.
  curl -fsS --retry 300 --retry-delay 1 --retry-connrefused -o /dev/null http://localhost:8787/healthz
}

# Two pictures that say where they were taken, and a file, for attach.yaml.
node "$here/photos.mjs" "$photos"
printf 'Week,Bookings\n1,412\n2,530\n' > "$photos/bookings.csv"

case $platform in
  android)
    device=$(adb get-serialno)
    adb install -r "$app"
    for f in morning evening; do
      adb push "$photos/$f.png" "/sdcard/Pictures/$f.png" > /dev/null
      adb shell am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d "file:///sdcard/Pictures/$f.png" > /dev/null
    done
    adb push "$photos/bookings.csv" /sdcard/Download/ > /dev/null
    # The phone's own localhost:8787 is the made-up server, as on a simulator;
    # each time the connection to the phone breaks off, this is gone with it.
    reach() { timeout 60 adb wait-for-device && adb reverse tcp:8787 tcp:8787 > /dev/null; }
    # Also in the middle of a walk.
    while sleep 5; do adb reverse tcp:8787 tcp:8787 > /dev/null 2>&1 || true; done &
    again=$!
    # Under reduced motion the working mark keeps still. Maestro waits for a
    # still screen before each step.
    adb shell settings put global animator_duration_scale 0
    adb shell settings put global transition_animation_scale 0
    adb shell settings put global window_animation_scale 0
    # The emulator captures its mobile network only, and a phone that just started puts Wi-Fi back on.
    # It writes the capture a few kilobytes at a time: the big packets push the lookup out.
    look() { adb shell "svc wifi disable; svc data enable; ping -c 1 -W 1 $1; ping -c 4 -i 0.2 -s 1400 10.0.2.2" > /dev/null 2>&1 || true; }
    # Now and then the mobile network does not come up after the start: its radio off and on.
    radio() { adb shell "cmd connectivity airplane-mode enable; sleep 2; cmd connectivity airplane-mode disable; sleep 5" || true; }
    copy() { :; }
    large() { adb shell settings put system font_scale 2.0; }
    mode() { adb shell cmd uimode night "$([ "$1" = dark ] && echo yes || echo no)"; }
    ;;
  ios)
    device=$(xcrun simctl list devices available -j | DEVICE=${DEVICE:-iPhone 17} python3 -c '
import json, os, sys
found = [d["udid"] for _, ds in sorted(json.load(sys.stdin)["devices"].items()) for d in ds if d["name"] == os.environ["DEVICE"]]
print(found[-1] if found else sys.exit("no such simulator: " + os.environ["DEVICE"]))')
    xcrun simctl bootstatus "$device" -b
    # On GitHub's Macs the phone's push service gets no certificate and tries again
    # 15 times a second, which starves everything else. Nothing here needs it.
    xcrun simctl spawn "$device" launchctl bootout system/com.apple.apsd || echo "the push service stays" >&2
    xcrun simctl spawn "$device" defaults write com.apple.Accessibility ReduceMotionEnabled -bool true
    # iOS asks before a link opens the app, and on a busy Mac passes the link on a minute after the answer: allow it beforehand.
    xcrun simctl spawn "$device" defaults write com.apple.launchservices.schemeapproval 'com.apple.CoreSimulator.CoreSimulatorBridge-->axe-desktop-edge' -string io.axeos.mobile.edge
    xcrun simctl install "$device" "$app"
    xcrun simctl addmedia "$device" "$photos/morning.png" "$photos/evening.png"
    # Files on the iPhone itself are in a folder that Files makes when it starts.
    xcrun simctl launch "$device" com.apple.DocumentsApp > /dev/null || true
    for _ in $(seq 120); do
      files=$(find "$HOME/Library/Developer/CoreSimulator/Devices/$device/data/Containers/Shared/AppGroup" -maxdepth 2 -name "File Provider Storage" 2> /dev/null | head -1)
      [ -z "$files" ] || break
      sleep 2
    done
    [ -n "$files" ] || { echo "Files did not start" >&2; exit 1; }
    # A simulator asks through its Mac.
    look() { dscacheutil -q host -a name "$1" > /dev/null || true; }
    radio() { :; }
    reach() { :; }
    # The simulator holds what its Mac copied for another device's, and gives that out for some minutes only.
    # Files shows what is put there while it runs; copy into every File Provider Storage group so LocalStorage always gets it.
    copy() {
      local d
      for d in "$HOME/Library/Developer/CoreSimulator/Devices/$device/data/Containers/Shared/AppGroup"/*/File\ Provider\ Storage; do
        [ -d "$d" ] && cp "$photos/bookings.csv" "$d/"
      done
      osascript -e "set the clipboard to (read (POSIX file \"$photos/evening.png\") as «class PNGf»)" && xcrun simctl pbsync host "$device" || echo "no file or no picture on the clipboard" >&2
    }
    large() { xcrun simctl ui "$device" content_size accessibility-extra-extra-extra-large; }
    mode() { xcrun simctl ui "$device" appearance "$1"; }
    ;;
  *) echo "usage: $0 android|ios <app> <out dir>" >&2; exit 2 ;;
esac

walk() { # <flow> <light|dark> <log dir> <seconds> [<name in its pictures>]
  # Maestro can lose its helper on the phone, and then stops or hangs for good
  # (exit 142 here): it starts over once. A walk that fails is not tried again.
  local try end
  for try in 1 2; do
    rm -rf "$out/$3"
    serve
    reach
    mode "$2"
    end=0
    perl -e 'alarm shift; exec @ARGV' "$4" \
      "$tool/maestro/bin/maestro" --device "$device" test -e MODE="${5:-$2}" --debug-output "$out/$3" --flatten-debug-output "$here/$1" || end=$?
    [ "$end" = 142 ] || { [ "$end" != 0 ] && grep -q "DeviceServerDiedException" "$out/$3/maestro.log"; } || break
    echo "$1 lost the phone (try $try)" >&2
    # It may be gone for a moment, and back.
    sleep 20
  done
  [ "$end" = 0 ] || return "$end"
  mv "$out/$3"/*/takeScreenshot/*.png "$out"
}
# A lookup of our own, made until the capture shows it: only then does it show the widget's.
control() {
  [ -n "${PACKETS:-}" ] || return 0
  local try
  for try in $(seq 20); do
    look "$1.breakout.example"
    sleep 3
    ! LC_ALL=C grep -qa "$1.breakout" "$PACKETS" || return 0
    [ $((try % 5)) != 0 ] || radio
  done
}
# No picture that arrived may say where it was taken.
attach() { # <light|dark> [<name in the pictures>]
  local got=$out/arrived-${2:-$1}.json
  copy
  walk attach.yaml "$1" "log-attach-${2:-$1}" 900 "${2:-$1}"
  curl -fsS http://localhost:8787/arrived | tee "$got"
  { [ "$platform" = ios ] && [ "${2:-$1}" != light ]; } || grep -q '"kind":"file"' "$got" || return 1
  grep -q '"kind":"[jp]' "$got" && ! grep -q '"place":true' "$got"
}
control before
# A busy Mac can take more than a minute to start a program, the app too: the
# walks wait four for a first screen.
walk flow.yaml light log-light 1200
walk flow.yaml dark log-dark 1200
attach light
attach dark
walk tiles.yaml light log-tiles-light 720
walk tiles.yaml dark log-tiles-dark 720
walk sync.yaml light log-sync-light 720
walk sync.yaml dark log-sync-dark 720
# The last pictures are worth having whatever the break-out says.
held=0
walk breakout.yaml light log-breakout 720 || held=$?
control after
[ "$held" != 0 ] || node "$here/held.mjs" "$out" ${PACKETS:+"$PACKETS"} || held=$?
large
walk large.yaml light log-large 720
walk sync.yaml light log-sync-large 720 large
attach light large
exit "$held"
