// axe-parakeet: NVIDIA Parakeet TDT 0.6B v2 (English) for Axe Desktop's
// voice input, through FluidAudio (Core ML, macOS 14+ on Apple silicon).
// Desktop ships it beside the app's `axe` and keeps it running while voice
// input is in use (desktop/src/main/voice/parakeet.ts), so the model loads
// once.
//
//   axe-parakeet <folder of the model's files>
//
// One JSON object per line each way. Desktop writes to stdin:
//   {"op":"start","id":1}                 a recording begins
//   {"op":"audio","id":1,"pcm":"<b64>"}   its next audio: 16 kHz mono, 16-bit little-endian
//   {"op":"end","id":1}                   all of it was sent
//   {"op":"cancel","id":1}                drop it
// and reads from stdout:
//   {"event":"ready","ms":900}                        the model is loaded
//   {"event":"partial","id":1,"text":"..."}           the text so far, replacing the one before
//   {"event":"final","id":1,"text":"...","ms":120}    the text; the recording is over
//   {"event":"cancelled","id":1}                      so is a cancelled one
//   {"event":"error","id":1,"message":"..."}          and a failed one; without `id` the helper is ending
// `start` does not wait for `ready`. A new `start` drops the recording
// before it. Lines and fields a side does not know are ignored. `partial`
// is reserved: this version sends only the final text.
//
// It ends when stdin closes, so never outlives Desktop. It never opens the
// microphone, reads only the model folder, and gives up the network before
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
}

struct Event: Encodable {
    let event: String
    var id: Int?
    var text: String?
    var ms: Int?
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
    private let model: Task<AsrManager, Error>
    private var id: Int?
    private var audio: [Float] = []
    private var work: Task<Void, Never>?

    init(model: Task<AsrManager, Error>) { self.model = model }

    func handle(_ c: Command) {
        guard let cid = c.id else { return }
        if c.op == "start" {
            drop()
            id = cid
            return
        }
        guard cid == id else { return }
        switch c.op {
        case "audio":
            guard let more = c.pcm.flatMap(samples) else {
                return finish(Event(event: "error", id: cid, message: "unreadable audio"))
            }
            audio += more
        case "end":
            let (pcm, model) = (audio, model)
            audio = []
            work = Task { await self.done(cid, await Self.run(pcm, cid, model)) }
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
        audio = []
        work = nil
        emit(e)
    }

    private static func run(_ pcm: [Float], _ id: Int, _ model: Task<AsrManager, Error>) async -> Event {
        do {
            let asr = try await model.value
            let t = Date()
            var state = TdtDecoderState.make(decoderLayers: await asr.decoderLayerCount)
            let r = try await asr.transcribe(pcm, decoderState: &state)
            return Event(event: "final", id: id, text: r.text, ms: since(t))
        } catch {
            return Event(event: "error", id: id, message: error.localizedDescription)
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
            let asr = AsrManager(models: try AsrModels.loadLocal(from: folder, version: .v2))
            emit(Event(event: "ready", ms: since(t)))
            return asr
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
        let recordings = Recordings(model: model)
        for await c in commands { await recordings.handle(c) }
    }
}
