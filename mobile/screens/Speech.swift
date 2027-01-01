// Feed the same stream as the microphone. Never ask for a download.
import AVFoundation

@main
struct Probe {
  @MainActor static func main() async throws {
    precondition(written("台湾天气", language: "zh-CN", preferred: ["zh-Hant"], region: "US") == "台灣天氣")
    precondition(written("天气", language: "zh-CN", preferred: ["en-US"], region: "TW") == "天氣")
    precondition(written("天气", language: "zh-CN", preferred: ["zh-Hans"], region: "CN") == "天气")
    let language = CommandLine.arguments[1]
    guard let live = await LiveSpeech(language) else {
      print("No usable local model for \(language)")
      exit(1)
    }
    let file = try AVAudioFile(forReading: URL(fileURLWithPath: CommandLine.arguments[2]))
    var text = ""
    var partials = 0
    let listener = Task {
      try await live.listen { words, final in
        if final { text += written(words, language: language) } else { partials += 1 }
      }
    }
    while file.framePosition < file.length {
      let buffer = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: 2048)!
      try file.read(into: buffer)
      try live.append(buffer)
      try await Task.sleep(for: .seconds(Double(buffer.frameLength) / buffer.format.sampleRate))
    }
    live.stop()
    try await listener.value
    print("\(language), \(partials) partial results: \(text)")
    guard partials > 0, !text.isEmpty else { exit(1) }
  }
}
