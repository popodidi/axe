// axe-apple-speech: transcribes one 16 kHz mono WAV with Apple's on-device
// SpeechAnalyzer (SpeechTranscriber, macOS 26+), for axe's `apple-speech`
// speech-to-text model (crates/axe-core/src/transcribe.rs). Built and
// published by .github/workflows/stt-engines.yml.
//
//   axe-apple-speech --check
//       exit 0 when SpeechTranscriber is available on this Mac
//   axe-apple-speech <file.wav> [--language auto|en|zh|yue|ja|ko]
//       prints one JSON line {"text": "...", "lang": "<code>"}
//
// SpeechTranscriber has no language detection: `auto` (the default) uses
// this Mac's current locale. The locale's model is OS-managed: installed
// through AssetInventory on first use, never bundled.
import AVFoundation
import Foundation
import Speech

func fail(_ message: String, code: Int32 = 1) -> Never {
    FileHandle.standardError.write((message + "\n").data(using: .utf8)!)
    exit(code)
}

/// axe's language codes as locales; `auto` is the current one.
func locale(for language: String) -> Locale {
    switch language {
    case "en": return Locale(identifier: "en-US")
    case "zh": return Locale(identifier: "zh-CN")
    case "yue": return Locale(identifier: "yue-CN")
    case "ja": return Locale(identifier: "ja-JP")
    case "ko": return Locale(identifier: "ko-KR")
    default: return Locale.current
    }
}

func json(_ fields: [String: String]) -> String {
    let data = try! JSONSerialization.data(withJSONObject: fields, options: [.sortedKeys])
    return String(data: data, encoding: .utf8)!
}

func transcribe(_ path: String, language: String) async throws -> (String, String) {
    guard let wanted = await SpeechTranscriber.supportedLocale(equivalentTo: locale(for: language)) else {
        fail("apple-speech: no on-device model for \(locale(for: language).identifier)")
    }
    let transcriber = SpeechTranscriber(locale: wanted, preset: .transcription)
    if let request = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
        try await request.downloadAndInstall()
    }
    let analyzer = SpeechAnalyzer(modules: [transcriber])
    let file = try AVAudioFile(forReading: URL(fileURLWithPath: path))
    async let text = transcriber.results.reduce("") { all, r in all + String(r.text.characters) }
    if let last = try await analyzer.analyzeSequence(from: file) {
        try await analyzer.finalizeAndFinish(through: last)
    } else {
        await analyzer.cancelAndFinishNow()
    }
    let code = wanted.language.languageCode?.identifier ?? ""
    return (try await text, code)
}

let args = Array(CommandLine.arguments.dropFirst())
if args == ["--check"] {
    exit(SpeechTranscriber.isAvailable ? 0 : 1)
}
var file: String?
var language = "auto"
var i = 0
while i < args.count {
    switch args[i] {
    case "--language":
        i += 1
        guard i < args.count else { fail("--language needs a value", code: 2) }
        language = args[i]
    case let a where a.hasPrefix("-"):
        fail("unknown flag \(a)", code: 2)
    default:
        file = args[i]
    }
    i += 1
}
guard let file else { fail("usage: axe-apple-speech <file.wav> [--language L] | --check", code: 2) }
guard SpeechTranscriber.isAvailable else { fail("apple-speech: SpeechTranscriber is not available on this Mac") }
do {
    let (text, lang) = try await transcribe(file, language: language)
    print(json(["text": text.trimmingCharacters(in: .whitespacesAndNewlines), "lang": lang]))
} catch {
    fail("apple-speech: \(error.localizedDescription)")
}
