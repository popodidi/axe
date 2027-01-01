import Foundation
import Speech

/// A Taiwan region or a preference for Traditional Chinese applies even when
/// the user chose a Mainland Mandarin model, and even to provisional words.
func written(_ text: String, language: String, preferred: [String] = Locale.preferredLanguages, region: String? = Locale.current.region?.identifier) -> String {
  let locale = Locale(identifier: language)
  guard locale.language.languageCode == "zh", locale.region?.identifier != "HK" else { return text }
  let chinese = preferred.lazy.map { Locale(identifier: $0).language }.first { $0.languageCode == "zh" || $0.languageCode == "yue" }
  guard locale.language.script == "Hant" || chinese?.script == "Hant" || region == "TW" else { return text }
  return text.applyingTransform(StringTransform("Hans-Hant"), reverse: false) ?? text
}

/// Use an installed model before asking for a download. An asset shared
/// with another app can be installed without a reservation of our own.
@available(iOS 26, macOS 26, *)
struct SpeechModels {
  let supported: Set<Locale>
  let ready: Set<Locale>
  private let speech: Set<Locale>
  private let transcribe: Set<Locale>

  init(only id: String? = nil) async {
    let speech = SpeechTranscriber.isAvailable ? Set(await SpeechTranscriber.supportedLocales) : []
    let dictation = Set(await DictationTranscriber.supportedLocales)
    self.speech = speech
    supported = speech.union(dictation).filter { id == nil || $0.identifier(.bcp47) == id }
    // The simulator can claim a model is installed but have no audio format for it.
    var usable = Set<Locale>()
    if !speech.isEmpty {
      for locale in supported.intersection(speech).intersection(await SpeechTranscriber.installedLocales) {
        let module = SpeechTranscriber(locale: locale, preset: .progressiveTranscription)
        if await !module.availableCompatibleAudioFormats.isEmpty { usable.insert(locale) }
      }
    }
    transcribe = usable
    for locale in supported.intersection(dictation).intersection(await DictationTranscriber.installedLocales).subtracting(usable) {
      let module = DictationTranscriber(locale: locale, preset: .progressiveLongDictation)
      if await !module.availableCompatibleAudioFormats.isEmpty { usable.insert(locale) }
    }
    ready = usable
  }

  func module(for id: String) -> (any SpeechModule)? {
    guard let locale = supported.first(where: { $0.identifier(.bcp47) == id }) else { return nil }
    if transcribe.contains(locale) || (!ready.contains(locale) && speech.contains(locale)) {
      return SpeechTranscriber(locale: locale, preset: .progressiveTranscription)
    }
    return DictationTranscriber(locale: locale, preset: .progressiveLongDictation)
  }

  func install(_ id: String, progress: @escaping (Double) -> Void) async throws {
    guard let module = module(for: id) else { throw CocoaError(.fileNoSuchFile) }
    try Task.checkCancellation()
    if let request = try await AssetInventory.assetInstallationRequest(supporting: [module]) {
      let observer = request.progress.observe(\.fractionCompleted, options: [.initial, .new]) { value, _ in
        progress(value.fractionCompleted)
      }
      defer { observer.invalidate() }
      try await withTaskCancellationHandler {
        try Task.checkCancellation()
        try await request.downloadAndInstall()
      } onCancel: {
        request.progress.cancel()
      }
    }
    try Task.checkCancellation()
    guard await !SpeechModels(only: id).ready.isEmpty else { throw CocoaError(.fileNoSuchFile) }
  }
}
