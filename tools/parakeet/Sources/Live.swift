// Text while you speak. Parakeet is not a streaming model, so the sentence
// being spoken is transcribed again as it grows and fixed after a pause.
// Silero VAD (FluidAudio) hears where speech starts and pauses.
//
// One transcription runs at a time, always on the newest audio: a slow Mac
// shows fewer previews, never late ones. When the recording ends, the whole
// of it is transcribed once more (a sentence is heard better in its context);
// where that takes too long, the sentences already fixed are the text.
import CoreML
import FluidAudio
import Foundation

/// The detector looks at 256 ms at a time; every length below is whole chunks.
private let chunk = VadManager.chunkSize
private let second = VadManager.sampleRate

enum Pace {
    /// Speech heard before the first text, then between two previews.
    static let first = 3 * chunk
    static let every = 2 * chunk
    /// The pause that fixes a sentence is three quiet chunks, 0.77 s: the
    /// detector counts this many seconds after the first of them.
    static let pause = 0.5
    /// Kept before the point where speech was heard: soft first sounds.
    static let before = second / 2
    /// The longest sentence: one window of the model is 15 s. A longer one is
    /// cut at the quietest point of its last `cutWithin`.
    static let longest = 14 * second
    static let cutWithin = 5 * second
    /// A last word that ends this close to the newest audio may be half spoken.
    static let unsure = 0.2
    /// How long the text may take once the recording ended.
    static let final = 0.9
    /// Transcriptions this quick leave time to prepare the last pass early.
    static let quick = 0.2
}

/// The audio of one recording, 16 kHz mono, as it arrives.
actor Audio {
    private var samples: [Float] = []
    private var waiting: CheckedContinuation<Void, Never>?
    private var wanted = 0
    private(set) var endedAt: Date?
    var ended: Bool { endedAt != nil }
    var count: Int { samples.count }

    func add(_ more: [Float]) {
        guard !ended else { return }
        samples += more
        if samples.count >= wanted { wake() }
    }

    func end() {
        if endedAt == nil { endedAt = Date() }
        wake()
    }

    /// Returns once `n` samples are here or the recording ended.
    func wait(for n: Int) async {
        guard !ended, samples.count < n else { return }
        wanted = n
        await withCheckedContinuation { waiting = $0 }
    }

    func slice(_ r: Range<Int>) -> [Float] { Array(samples[r]) }

    private func wake() {
        waiting?.resume()
        waiting = nil
    }
}

struct Engine: Sendable {
    let asr: AsrManager
    /// Missing: no live text, only the final one.
    let vad: VadManager?

    static func detector() -> VadManager? {
        let config = MLModelConfiguration()
        // Tiny: the CPU answers in a millisecond and leaves the rest to Parakeet.
        config.computeUnits = .cpuOnly
        guard let bin = Bundle.main.executableURL?.resolvingSymlinksInPath(),
            let model = try? MLModel(
                contentsOf: bin.deletingLastPathComponent().appendingPathComponent("silero-vad.mlmodelc"), configuration: config)
        else {
            FileHandle.standardError.write(Data("no voice detector: text comes at the end only\n".utf8))
            return nil
        }
        return VadManager(config: VadConfig(defaultThreshold: 0.5), vadModel: model)
    }

    func hear(_ pcm: [Float], reuse: BatchWindowReuseContext? = nil) async throws -> ASRResult {
        // Silence after a very short sound: the model refuses less than 0.3 s.
        let pcm = pcm.count < second ? pcm + [Float](repeating: 0, count: second - pcm.count) : pcm
        var state = TdtDecoderState.make(decoderLayers: await asr.decoderLayerCount)
        return try await asr.transcribe(pcm, decoderState: &state, reuse: reuse)
    }
}

/// One live recording, from its first audio to its final text.
struct Live {
    let engine: Engine
    let vad: VadManager
    let audio: Audio
    /// The fixed text and the sentence that may still change.
    let show: (String, String) async -> Void

    /// The final text, and whether it is one pass over the whole recording.
    func run() async throws -> (String, whole: Bool?) {
        let pauses = VadSegmentationConfig(minSilenceDuration: Pace.pause)
        // Windows transcribed ahead of the last pass are not done again in it.
        let ahead = BatchWindowReuseContext(maximumEntries: 32)
        var heard = VadStreamState.initial()
        var seen = 0
        var fixed: [String] = []
        /// The sentence being spoken: its first sample, and where speech was heard.
        var sentence: (from: Int, spoken: Int)?
        var text = ""
        var previewed = 0
        var free = 0
        var prepared = 0
        var took = 0.0

        func fix(_ r: Range<Int>) async throws {
            let t = Date()
            let more = try await engine.hear(await audio.slice(r)).text
            took = Date().timeIntervalSince(t)
            if !more.isEmpty { fixed.append(more) }
            text = ""
            free = r.upperBound
            await show(fixed.joined(separator: " "), "")
        }

        while await !audio.ended {
            await audio.wait(for: seen + chunk)
            while await audio.count >= seen + chunk {
                try Task.checkCancellation()
                let r = try await vad.processStreamingChunk(await audio.slice(seen..<seen + chunk), state: heard, config: pauses)
                heard = r.state
                if r.event?.isStart == true, sentence == nil {
                    sentence = (max(free, seen - Pace.before), seen)
                    previewed = seen + Pace.first - Pace.every
                }
                seen += chunk
                guard let s = sentence else { continue }
                if r.event?.isEnd == true {
                    try await fix(s.from..<seen)
                    sentence = nil
                } else if seen - s.from >= Pace.longest {
                    let cut = quietest(await audio.slice(seen - Pace.cutWithin..<seen)) + seen - Pace.cutWithin
                    try await fix(s.from..<cut)
                    sentence = (cut, cut)
                }
                // With time to spare, the windows complete by now.
                if text.isEmpty, took < Pace.quick, seen - prepared >= Pace.longest, await audio.count < seen + chunk {
                    _ = try? await engine.hear(await audio.slice(0..<seen), reuse: ahead)
                    prepared = seen
                }
            }
            if let s = sentence, seen - previewed >= Pace.every, await !audio.ended {
                previewed = seen
                let t = Date()
                let r = try await engine.hear(await audio.slice(s.from..<seen))
                took = Date().timeIntervalSince(t)
                text = preview(r, speaking: heard.tempEndSample == nil, length: Double(seen - s.from) / Double(second))
                await show(fixed.joined(separator: " "), text)
            }
        }
        try Task.checkCancellation()

        let all = await audio.slice(0..<audio.count)
        let shown = (fixed + [text]).filter { !$0.isEmpty }.joined(separator: " ")
        // One window: the last sentence alone would take as long as all of it.
        if all.count <= Pace.longest {
            do { return (try await engine.hear(all).text, true) } catch {
                if shown.isEmpty || error is CancellationError { throw error }
                return (shown, false)
            }
        }
        var joined = shown
        // Also what the detector has not seen yet: nothing said is left out.
        let rest = sentence?.from ?? max(free, seen - Pace.before)
        if rest < all.count, let last = try? await engine.hear(Array(all[rest...])).text {
            joined = (fixed + [last]).filter { !$0.isEmpty }.joined(separator: " ")
        }
        let until = (await audio.endedAt ?? Date()).addingTimeInterval(Pace.final)
        let whole = await within(until) { try await engine.hear(all, reuse: ahead).text }
        if let whole, !whole.isEmpty { return (whole, true) }
        return (joined, false)
    }

    /// The words of a preview, without a last one that may be half spoken.
    private func preview(_ r: ASRResult, speaking: Bool, length: Double) -> String {
        var words = buildWordTimings(from: r.tokenTimings ?? [])
        if speaking, let last = words.last, last.endTime > length - Pace.unsure { words.removeLast() }
        return words.map(\.word).joined(separator: " ")
    }
}

/// The middle of the quietest 0.1 s.
func quietest(_ pcm: [Float]) -> Int {
    let (size, step) = (second / 10, second / 100)
    var best = (at: pcm.count / 2, sum: Float.infinity)
    for at in stride(from: 0, through: pcm.count - size, by: step) {
        let sum = pcm[at..<at + size].reduce(0) { $0 + $1 * $1 }
        if sum < best.sum { best = (at + size / 2, sum) }
    }
    return best.at
}

/// What `work` returns by `until`; `nil` when it is late or fails.
func within<T: Sendable>(_ until: Date, _ work: @escaping @Sendable () async throws -> T) async -> T? {
    let (first, feed) = AsyncStream.makeStream(of: T?.self)
    let task = Task { feed.yield(try? await work()) }
    let timer = Task {
        try? await Task.sleep(for: .seconds(max(0, until.timeIntervalSinceNow)))
        feed.yield(nil)
    }
    defer {
        task.cancel()
        timer.cancel()
    }
    for await v in first { return v }
    return nil
}
