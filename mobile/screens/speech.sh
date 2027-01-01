#!/usr/bin/env bash
# On a Mac with English and Taiwan Mandarin installed.
set -euo pipefail
cd "$(dirname "$0")/.."
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
xcrun swiftc -target arm64-apple-macos26 modules/dictation/ios/{SpeechModels,LiveSpeech}.swift screens/Speech.swift -o "$work/listen"
sample() {
  say -v "$2" -o "$work/words.aiff" "$3"
  "$work/listen" "$1" "$work/words.aiff"
}
sample en-US Samantha "Please check tomorrow's weather in the mountains."
sample zh-TW Meijia "明天請幫我確認臺灣的天氣預報。"
sample zh-TW Meijia "請幫我 check the calendar 然後安排 meeting。"
