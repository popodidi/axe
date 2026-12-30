// axe-parakeet: NVIDIA Parakeet TDT 0.6B v2 (English) for Axe Desktop's
// voice input, through FluidAudio (Core ML, macOS 14+ on Apple silicon).
// Desktop ships it beside the app's `axe` and keeps it running while voice
// input is in use (desktop/src/main/voice/parakeet.ts), so the model loads
// once.
//
//   axe-parakeet <folder of the model's files>
//
// One JSON object per line each way. Desktop writes to stdin:
//   {"op":"start","id":1,"live":true}     a recording begins
//   {"op":"audio","id":1,"pcm":"<b64>"}   its next audio: 16 kHz mono, 16-bit little-endian
//   {"op":"end","id":1}                   all of it was sent
//   {"op":"cancel","id":1}                drop it
// and reads from stdout:
//   {"event":"ready","ms":900}                        the model is loaded
//   {"event":"partial","id":1,"fixed":"...","text":"..."}  the text so far, replacing the one before
//   {"event":"final","id":1,"text":"...","ms":120}    the text, that long after `end`; the recording is over
//   {"event":"cancelled","id":1}                      so is a cancelled one
//   {"event":"error","id":1,"message":"..."}          and a failed one; without `id` the helper is ending
// `start` does not wait for `ready`. A new `start` drops the recording
// before it. Lines and fields a side does not know are ignored.
//
// With `"live":true` in its `start`, a recording sends `partial` events while
// it goes on (Live.swift): `fixed` is final but for the last pass, `text` is
// the sentence being spoken and may change.
//
// It ends when stdin closes, so never outlives Desktop. It never opens the
// microphone, reads only the model folder and the voice detector beside it
// (Silero VAD, fetched by .github/actions/build-parakeet), and gives up the network before
// it loads anything.
import FluidAudio
import Foundation

@_silgen_name("sandbox_init")
func sandboxInit(
    _ profile: UnsafePointer<CChar>, _ flags: UInt64,
    _ error: UnsafeMutablePointer<UnsafeMutablePointer<CChar>?>
) -> Int32

struct Command: Decodable {
    let op: String
    let id: Int?
    let pcm: String?
    let live: Bool?
}

struct Event: Encodable {
    let event: String
    var id: Int?
    var fixed: String?
    var text: String?
    var ms: Int?
    /// A live recording's final text is one pass over all of it, not its sentences.
    var whole: Bool?
    var message: String?
}

/// The real stdout; a library's prints go to stderr instead.
let out: FileHandle = {
    let fd = dup(STDOUT_FILENO)
    dup2(STDERR_FILENO, STDOUT_FILENO)
    return FileHandle(fileDescriptor: fd)
}()

func emit(_ e: Event) {
    guard var line = try? JSONEncoder().encode(e) else { return }
    line.append(0x0A)
    // Nobody reads any more: Desktop is gone.
    do { try out.write(contentsOf: line) } catch { exit(0) }
}

func since(_ t: Date) -> Int { Int(Date().timeIntervalSince(t) * 1000) }

func samples(_ pcm: String) -> [Float]? {
    guard let d = Data(base64Encoded: pcm), d.count % 2 == 0 else { return nil }
    return d.withUnsafeBytes { raw in
        (0..<d.count / 2).map {
            Float(Int16(littleEndian: raw.loadUnaligned(fromByteOffset: $0 * 2, as: Int16.self))) / 32768
        }
    }
}

/// The recording in progress. Everything that ends one goes through here,
/// so each gets exactly one last event.
actor Recordings {
    private let engine: Task<Engine, Error>
    private var id: Int?
    private var audio = Audio()
    private var work: Task<Void, Never>?

    init(engine: Task<Engine, Error>) { self.engine = engine }

    func handle(_ c: Command) async {
        guard let cid = c.id else { return }
        if c.op == "start" {
            drop()
            id = cid
            audio = Audio()
            work = Task { [engine, audio] in await self.done(cid, await self.run(cid, audio, engine, live: c.live == true)) }
            return
        }
        guard cid == id else { return }
        switch c.op {
        case "audio":
            guard let more = c.pcm.flatMap(samples) else {
                work?.cancel()
                return finish(Event(event: "error", id: cid, message: "unreadable audio"))
            }
            await audio.add(more)
        case "end": await audio.end()
        case "cancel": drop()
        default: break
        }
    }

    private func drop() {
        guard let id else { return }
        work?.cancel()
        finish(Event(event: "cancelled", id: id))
    }

    private func done(_ cid: Int, _ e: Event) {
        if cid == id { finish(e) }
    }

    private func finish(_ e: Event) {
        id = nil
        work = nil
        // Wakes work that waits for more of it.
        Task { [audio] in await audio.end() }
        emit(e)
    }

    private func shown(_ cid: Int, _ fixed: String, _ text: String) {
        if cid == id { emit(Event(event: "partial", id: cid, fixed: fixed, text: text)) }
    }

    private func run(_ cid: Int, _ audio: Audio, _ engine: Task<Engine, Error>, live: Bool) async -> Event {
        do {
            let engine = try await engine.value
            let text: String
            var whole: Bool?
            if live, let vad = engine.vad {
                (text, whole) = try await Live(engine: engine, vad: vad, audio: audio) { await self.shown(cid, $0, $1) }.run()
            } else {
                while await !audio.ended { await audio.wait(for: .max) }
                text = try await engine.hear(await audio.slice(0..<audio.count)).text
            }
            return Event(event: "final", id: cid, text: text, ms: since(await audio.endedAt ?? Date()), whole: whole)
        } catch {
            return Event(event: "error", id: cid, message: error.localizedDescription)
        }
    }
}

@main
struct Helper {
    static func main() async {
        guard CommandLine.arguments.count == 2 else {
            FileHandle.standardError.write(Data("usage: axe-parakeet <model folder>\n".utf8))
            exit(2)
        }
        _ = out
        var why: UnsafeMutablePointer<CChar>?
        guard sandboxInit("no-internet", 1, &why) == 0 else {
            emit(Event(event: "error", message: "could not give up the network"))
            exit(1)
        }
        let folder = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
        let model = Task.detached {
            let t = Date()
            // `loadLocal` reads exactly this folder and never downloads.
            let engine = Engine(
                asr: AsrManager(models: try AsrModels.loadLocal(from: folder, version: .v2)), vad: Engine.detector())
            emit(Event(event: "ready", ms: since(t)))
            return engine
        }
        Task {
            do { _ = try await model.value } catch {
                emit(Event(event: "error", message: "the model did not load: \(error.localizedDescription)"))
                exit(1)
            }
        }
        let (commands, feed) = AsyncStream.makeStream(of: Command.self)
        Thread.detachNewThread {
            while let line = readLine() {
                if let c = try? JSONDecoder().decode(Command.self, from: Data(line.utf8)) { feed.yield(c) }
            }
            exit(0)
        }
        let recordings = Recordings(engine: model)
        for await c in commands { await recordings.handle(c) }
    }
}
