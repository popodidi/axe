import AVFoundation
import ExpoModulesCore
import Speech
import UIKit

public final class DictationModule: Module {
  private var recording: Recording?
  private var download: Task<Void, Never>?

  public func definition() -> ModuleDefinition {
    Name("Dictation")
    Events("onSpeech")

    AsyncFunction("languages") { () async -> [String: Any] in
      let phone = Locale(identifier: Locale.preferredLanguages.first ?? Locale.current.identifier)
      if #available(iOS 26, *) {
        let models = await SpeechModels()
        return [
          "on": !models.supported.isEmpty, "phone": named(phone), "all": models.ready.map(named),
          "more": models.supported.subtracting(models.ready).map(named),
          "reserved": await AssetInventory.reservedLocales.map(named),
        ]
      }
      let ready = SFSpeechRecognizer.supportedLocales().filter { SFSpeechRecognizer(locale: $0)?.supportsOnDeviceRecognition == true }
      return ["on": !ready.isEmpty, "phone": named(phone), "all": ready.map(named), "more": [[String: String]]()]
    }

    AsyncFunction("install") { [self] (id: Int, language: String) in
      guard #available(iOS 26, *) else { return }
      self.download?.cancel()
      self.download = Task { [weak self] in
        do {
          try await SpeechModels(only: language).install(language) { [weak self] fraction in
            self?.sendEvent("onSpeech", ["id": id, "type": "progress", "fraction": fraction])
          }
          if !Task.isCancelled { self?.sendEvent("onSpeech", ["id": id, "type": "installed"]) }
        } catch {
          if !Task.isCancelled { self?.sendEvent("onSpeech", ["id": id, "type": "failed"]) }
        }
      }
    }.runOnQueue(.main)

    AsyncFunction("cancelDownload") { self.download?.cancel() }.runOnQueue(.main)
    AsyncFunction("release") { (language: String) async -> Bool in
      guard #available(iOS 26, *),
            let locale = await AssetInventory.reservedLocales.first(where: { $0.identifier(.bcp47) == language }) else { return false }
      return await AssetInventory.release(reservedLocale: locale)
    }

    AsyncFunction("allow") { (promise: Promise) in
      let speech = { (microphone: Bool) in
        guard microphone else { return promise.resolve(false) }
        SFSpeechRecognizer.requestAuthorization { promise.resolve($0 == .authorized) }
      }
      if #available(iOS 26, *) {
        AVAudioApplication.requestRecordPermission { promise.resolve($0) }
      } else if #available(iOS 17.0, *) {
        AVAudioApplication.requestRecordPermission(completionHandler: speech)
      } else {
        AVAudioSession.sharedInstance().requestRecordPermission(speech)
      }
    }

    AsyncFunction("start") { [self] (id: Int, language: String) in
      self.recording?.abort()
      let recording = Recording(language: language) { [weak self] event in
        self?.sendEvent("onSpeech", event.merging(["id": id]) { a, _ in a })
      }
      self.recording = recording
      recording.start()
    }.runOnQueue(.main)

    AsyncFunction("stop") { self.recording?.stop() }.runOnQueue(.main)
    AsyncFunction("abort") { self.abort() }.runOnQueue(.main)
    OnDestroy {
      DispatchQueue.main.async {
        self.download?.cancel()
        self.abort()
      }
    }
  }

  private func abort() {
    recording?.abort()
    recording = nil
  }
}

private func named(_ locale: Locale) -> [String: String] {
  let id = locale.identifier(.bcp47)
  let name = id == "zh-HK" ? "yue-HK" : locale.identifier
  return ["id": id, "name": Locale.current.localizedString(forIdentifier: name) ?? id]
}

/// One dictation, on the main thread. The audio goes from the microphone to the
/// recognizer in memory only.
private final class Recording {
  private let language: String
  private let send: ([String: Any]) -> Void
  private let engine = AVAudioEngine()
  private var recognizer: SFSpeechRecognizer?
  private var request: SFSpeechAudioBufferRecognitionRequest?
  private var task: SFSpeechRecognitionTask?
  private var analyzer: Task<Void, Never>?
  private var append: ((AVAudioPCMBuffer) throws -> Void)?
  private var finish: (() -> Void)?
  private var begun = Date.distantPast
  /// Heard, and may still change.
  private var loose = ""
  private var stopping = false
  private var over = false
  private var observers: [NSObjectProtocol] = []

  init(language: String, send: @escaping ([String: Any]) -> Void) {
    self.language = language
    self.send = send
  }

  func start() {
    observe(UIApplication.didEnterBackgroundNotification, nil) { [weak self] _ in self?.end("interrupted") }
    if #available(iOS 26, *) {
      analyzer = Task { @MainActor [weak self, language] in
        let live = await LiveSpeech(language)
        guard let self, !self.over else { return }
        guard let live else { return self.end("language") }
        guard UIApplication.shared.applicationState != .background else { return self.end("interrupted") }
        self.append = live.append
        self.finish = live.stop
        self.begin()
        do {
          try await live.listen { [weak self] text, final in
            guard let self, !self.over else { return }
            self.send(["type": "words", "text": written(text, language: language), "final": final, "segment": true])
          }
          self.end(self.stopping ? "done" : "interrupted")
        } catch {
          self.end("failed")
        }
      }
      return
    }
    // Without on-device support iOS would ignore the request's own rule and use its service.
    guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: language)), recognizer.supportsOnDeviceRecognition else { return end("language") }
    self.recognizer = recognizer
    begin()
  }

  private func begin() {
    do {
      let audio = AVAudioSession.sharedInstance()
      try audio.setCategory(.record, mode: .measurement, options: .duckOthers)
      try audio.setActive(true)
      if recognizer != nil { recognize() }
      guard !over else { return }
      try listen()
    } catch {
      return end("failed")
    }
    // Nobody touches the phone while talking to it.
    UIApplication.shared.isIdleTimerDisabled = true
    observe(AVAudioSession.interruptionNotification, nil) { [weak self] note in
      let type = (note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt).flatMap(AVAudioSession.InterruptionType.init)
      if type == .began { self?.end("interrupted") }
    }
    observe(AVAudioSession.mediaServicesWereResetNotification, nil) { [weak self] _ in self?.end("interrupted") }
    // Another microphone, as when headphones are plugged in, stops the engine.
    observe(.AVAudioEngineConfigurationChange, engine) { [weak self] _ in
      guard let self, !self.stopping, !self.over, !self.engine.isRunning else { return }
      do { try self.listen() } catch { self.end("interrupted") }
    }
  }

  func stop() {
    guard !stopping, !over else { return }
    stopping = true
    hush()
    if analyzer != nil && finish == nil { return end("done") }
    finish?()
    request?.endAudio()
  }

  func abort() {
    guard !over else { return }
    over = true
    hush()
    analyzer?.cancel()
    finish?()
    finish = nil
    append = nil
    task?.cancel()
    observers.forEach(NotificationCenter.default.removeObserver)
    UIApplication.shared.isIdleTimerDisabled = false
    try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
  }

  private func end(_ why: String) {
    guard !over else { return }
    abort()
    send(["type": "end", "why": why])
  }

  private func observe(_ name: Notification.Name, _ object: Any?, _ then: @escaping (Notification) -> Void) {
    observers.append(NotificationCenter.default.addObserver(forName: name, object: object, queue: .main, using: then))
  }

  private func hush() {
    engine.stop()
    engine.inputNode.removeTap(onBus: 0)
  }

  private func listen() throws {
    let input = engine.inputNode
    input.removeTap(onBus: 0)
    let format = input.outputFormat(forBus: 0)
    // No microphone: installing a tap would end the app.
    guard format.sampleRate > 0, format.channelCount > 0 else { throw NSError(domain: "Dictation", code: 1) }
    input.installTap(onBus: 0, bufferSize: 2048, format: format) { [weak self] buffer, _ in
      let level = loudness(buffer)
      DispatchQueue.main.async {
        guard let self, !self.over, !self.stopping else { return }
        do { try self.append?(buffer) } catch { return self.end("failed") }
        self.request?.append(buffer)
        self.send(["type": "level", "level": level])
      }
    }
    engine.prepare()
    try engine.start()
  }

  /// The recognizer ends by itself now and then, as after a long silence: another one goes on.
  private func recognize() {
    let request = SFSpeechAudioBufferRecognitionRequest()
    request.requiresOnDeviceRecognition = true
    request.shouldReportPartialResults = true
    request.addsPunctuation = true
    request.taskHint = .dictation
    self.request = request
    begun = Date()
    task = recognizer?.recognitionTask(with: request) { [weak self] result, error in
      DispatchQueue.main.async {
        guard let self, !self.over, self.request === request else { return }
        if let result {
          let text = written(result.bestTranscription.formattedString, language: self.language)
          self.loose = result.isFinal ? "" : text
          self.send(["type": "words", "text": text, "final": result.isFinal])
        }
        guard error != nil || result?.isFinal == true else { return }
        // It broke off without a result: what it had heard stays.
        if !self.loose.isEmpty { self.send(["type": "words", "text": self.loose, "final": true]) }
        self.loose = ""
        if self.stopping { return self.end("done") }
        // "Siri and Dictation are disabled", which no permission tells.
        if let error = error as NSError?, error.domain == "kLSRErrorDomain", error.code == 201 { return self.end("off") }
        // One that cannot start would be started over and over.
        if error != nil, Date().timeIntervalSince(self.begun) < 1 { return self.end("failed") }
        self.recognize()
      }
    }
    if task == nil { end("failed") }
  }
}

/// 0 at -50 dB, a quiet room, and 1 at -10 dB.
private func loudness(_ buffer: AVAudioPCMBuffer) -> Double {
  guard let samples = buffer.floatChannelData?[0], buffer.frameLength > 0 else { return 0 }
  var sum: Float = 0
  for i in 0..<Int(buffer.frameLength) { sum += samples[i] * samples[i] }
  let db = 10 * log10(Double(sum) / Double(buffer.frameLength) + 1e-10)
  return min(max((db + 50) / 40, 0), 1)
}
