import AVFoundation
import Speech

/// The tap, and the Mac test, supply the microphone's native format. Keep
/// one resampler across buffers so words that cross a buffer stay intact.
@available(iOS 26, macOS 26, *)
final class LiveSpeech {
  private let module: any SpeechModule
  private let format: AVAudioFormat
  private var converter: AVAudioConverter?
  private let input = AsyncStream<AnalyzerInput>.makeStream()

  init?(_ language: String) async {
    let models = await SpeechModels(only: language)
    guard !models.ready.isEmpty,
          let module = models.module(for: language),
          let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [module]) else { return nil }
    self.module = module
    self.format = format
  }

  func append(_ buffer: AVAudioPCMBuffer) throws {
    if buffer.format == format {
      input.continuation.yield(AnalyzerInput(buffer: buffer))
      return
    }
    if converter?.inputFormat != buffer.format {
      converter = AVAudioConverter(from: buffer.format, to: format)
      converter?.primeMethod = .none
    }
    let capacity = ceil(Double(buffer.frameLength) * format.sampleRate / buffer.format.sampleRate)
    guard let converter, let output = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(capacity)) else {
      throw CocoaError(.fileReadCorruptFile)
    }
    var supplied = false
    var error: NSError?
    let status = converter.convert(to: output, error: &error) { _, state in
      if supplied { state.pointee = .noDataNow; return nil }
      supplied = true
      state.pointee = .haveData
      return buffer
    }
    if let error { throw error }
    guard status != .error else { throw CocoaError(.fileReadCorruptFile) }
    if output.frameLength > 0 { input.continuation.yield(AnalyzerInput(buffer: output)) }
  }

  func stop() {
    input.continuation.finish()
  }

  /// Stop drains the last words. Cancelling ends both the analyzer and its
  /// results immediately, even if the microphone never supplied a buffer.
  func listen(_ words: @escaping @MainActor (String, Bool) -> Void) async throws {
    let analyzer = SpeechAnalyzer(modules: [module])
    try await withTaskCancellationHandler {
      try Task.checkCancellation()
      try await analyzer.start(inputSequence: input.stream)
      async let finished: Void = analyzer.finalizeAndFinishThroughEndOfInput()
      if let speech = module as? SpeechTranscriber {
        for try await result in speech.results {
          await words(String(result.text.characters), result.isFinal)
        }
      } else if let dictation = module as? DictationTranscriber {
        for try await result in dictation.results {
          await words(String(result.text.characters), result.isFinal)
        }
      }
      try await finished
    } onCancel: {
      Task { await analyzer.cancelAndFinishNow() }
    }
  }
}
