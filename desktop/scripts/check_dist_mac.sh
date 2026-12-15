#!/usr/bin/env bash
# Checks what `npm -w desktop run dist:mac` produced (macOS only; CI's
# desktop-macos job, or by hand after a local dist:mac):
#
# - dist/ has the arm64 DMG and ZIP; the app in each carries
#   Contents/Resources/bin/axe, and the bundle's ad-hoc signature verifies;
# - the bundled `axe --version` runs and names the crate version;
# - the bundled `axe upgrade` (directly, through a PATH symlink, and with
#   --check) exits 0 with the Desktop-managed message, asks no release server
#   and leaves the binary unchanged;
# - the app, copied out of the DMG as a user would, launches and stays up,
#   and its own CLI installer finds the bundled `axe` (the IPC trace's
#   `axe:cli-status` reply).
#
# Usage: desktop/scripts/check_dist_mac.sh [expected axe version]
set -euo pipefail
cd "$(dirname "$0")/.."

want=${1:-}
dmg=$(ls dist/Axe-Desktop-*-arm64.dmg)
zip=$(ls dist/Axe-Desktop-*-arm64-mac.zip)
echo "artifacts: $dmg $zip"

scratch=$(mktemp -d)
mnt="$scratch/mnt"
app_pid=
cleanup() {
  [ -n "$app_pid" ] && kill "$app_pid" 2>/dev/null || true
  hdiutil detach "$mnt" -quiet 2>/dev/null || true
  rm -rf "$scratch"
}
trap cleanup EXIT

hdiutil attach "$dmg" -nobrowse -readonly -mountpoint "$mnt" -quiet
ditto -x -k "$zip" "$scratch/zip"

for app in "$mnt/Axe Desktop.app" "$scratch/zip/Axe Desktop.app"; do
  axe="$app/Contents/Resources/bin/axe"
  test -x "$axe" || { echo "no bundled axe in $app"; exit 1; }
  file "$axe" | grep -q 'Mach-O.*arm64'
  codesign --verify --deep --strict "$app"
  version=$("$axe" --version)
  echo "$app: $version"
  if [ -n "$want" ]; then
    case "$version" in "axe $want"*) ;; *) echo "expected axe $want"; exit 1 ;; esac
  fi
done

# The user's copy: out of the DMG into an Applications folder.
apps="$scratch/Applications"
mkdir -p "$apps" "$scratch/bin" "$scratch/home"
ditto "$mnt/Axe Desktop.app" "$apps/Axe Desktop.app"
axe="$apps/Axe Desktop.app/Contents/Resources/bin/axe"
ln -s "$axe" "$scratch/bin/axe"
before=$(shasum -a 256 "$axe")
upgrade() {
  # Nothing listens on port 1: a release lookup would fail the command.
  local out
  out=$(HOME="$scratch/home" AXE_CONFIG="$scratch/home/missing.toml" AXE_RELEASE_API=http://127.0.0.1:1 "$@")
  echo "$* -> $out"
  case "$out" in "axe is managed by Axe Desktop; update via Axe Desktop → Check for Updates"*) ;; *) echo "not the Desktop-managed message"; exit 1 ;; esac
}
upgrade "$axe" upgrade
upgrade "$scratch/bin/axe" upgrade
upgrade "$axe" upgrade --check
upgrade "$axe" upgrade --channel edge
test "$(shasum -a 256 "$axe")" = "$before"

# Launch the copied app (a scratch profile store and IPC trace) and wait
# for its first-run screen to ask for the CLI status.
trace="$scratch/ipc.jsonl"
AXE_DESKTOP_USER_DATA="$scratch/user-data" AXE_DESKTOP_IPC_TRACE="$trace" \
  "$apps/Axe Desktop.app/Contents/MacOS/Axe Desktop" > "$scratch/app.log" 2>&1 &
app_pid=$!
for _ in $(seq 60); do
  grep -q '"axe:cli-status"' "$trace" 2>/dev/null && break
  kill -0 "$app_pid" 2>/dev/null || { echo "the app exited"; cat "$scratch/app.log"; exit 1; }
  sleep 1
done
kill -0 "$app_pid" || { echo "the app exited"; cat "$scratch/app.log"; exit 1; }
python3 - "$trace" "$apps/Axe Desktop.app/Contents/Resources/bin/axe" <<'EOF'
import json, os, sys
trace, want = sys.argv[1], os.path.realpath(sys.argv[2])
rows = [json.loads(l) for l in open(trace) if l.strip()]
status = next((r["v"] for r in rows if r["channel"] == "axe:cli-status"), None)
assert status and status["ok"], f"no CLI status in the trace: {rows!r}"
v = status["value"]
assert v["bundled"].endswith("/Axe Desktop.app/Contents/Resources/bin/axe") and os.path.realpath(v["bundled"]) == want, v
assert v["blocked"] is None, v
print("the app found its bundled axe:", v["bundled"])
EOF
echo "dist:mac output checked"
