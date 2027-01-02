import ExpoModulesCore
import ObjectiveC
import UIKit
import UniformTypeIdentifiers

/// Takes the pastes of the text view inside it. React Native's text view knows
/// only text, so this one instance gets a subclass of its own class that asks
/// here first.
final class PasteView: ExpoView {
  let onCaptureChange = EventDispatcher()
  let onPasted = EventDispatcher()
  var longText = Int.max
  private weak var watched: UITextView?

  // A sealed sheet leaves paste handling to UIKit. Cover the window before
  // iOS snapshots it, even when JavaScript is busy sealing a reply.
  var sealed = false { didSet { observePrivacy() } }
  private let cover = UIView()

  override func didMoveToWindow() {
    super.didMoveToWindow()
    observePrivacy()
  }

  private func observePrivacy() {
    let center = NotificationCenter.default
    center.removeObserver(self, name: UIApplication.willResignActiveNotification, object: nil)
    center.removeObserver(self, name: UIApplication.didBecomeActiveNotification, object: nil)
    center.removeObserver(self, name: UIScreen.capturedDidChangeNotification, object: nil)
    guard sealed, window != nil else { uncover(); return }
    center.addObserver(self, selector: #selector(hideSheet), name: UIApplication.willResignActiveNotification, object: nil)
    center.addObserver(self, selector: #selector(uncover), name: UIApplication.didBecomeActiveNotification, object: nil)
    center.addObserver(self, selector: #selector(reportCapture), name: UIScreen.capturedDidChangeNotification, object: nil)
    reportCapture()
    if UIApplication.shared.applicationState != .active { hideSheet() }
    setNeedsLayout()
  }

  @objc private func reportCapture() {
    if let screen = window?.windowScene?.screen {
      onCaptureChange(["captured": screen.isCaptured])
    }
  }

  @objc private func hideSheet() {
    guard let window else { return }
    cover.backgroundColor = .systemBackground
    cover.frame = window.bounds
    cover.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    window.addSubview(cover)
  }

  @objc private func uncover() { cover.removeFromSuperview() }

  private func literal(_ view: UIView) {
    if let input = view as? UITextView {
      input.smartQuotesType = .no
      input.smartDashesType = .no
      input.smartInsertDeleteType = .no
    }
    if let input = view as? UITextField {
      input.smartQuotesType = .no
      input.smartDashesType = .no
      input.smartInsertDeleteType = .no
    }
    for child in view.subviews { literal(child) }
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    if sealed { literal(self); return }
    guard let input = textView(in: self), input !== watched else { return }
    watched = input
    watch(input)
  }

  private func textView(in view: UIView) -> UITextView? {
    for child in view.subviews {
      if let found = child as? UITextView ?? textView(in: child) { return found }
    }
    return nil
  }

  /// True: it is taken care of.
  fileprivate func take(_ board: UIPasteboard) -> Bool {
    if board.hasImages {
      let pictures = board.itemProviders.compactMap { item in picture(of: item).map { (item, $0) } }
      if !pictures.isEmpty {
        copy(pictures)
        return true
      }
    }
    // As in JavaScript: UTF-16 units.
    if board.hasStrings, let text = board.string, text.utf16.count >= longText {
      onPasted(["text": text])
      return true
    }
    return false
  }

  /// The form a picture was copied in; others are made from it.
  private func picture(of item: NSItemProvider) -> UTType? {
    let types = item.registeredTypeIdentifiers.compactMap { UTType($0) }.filter { $0.conforms(to: .image) }
    return types.first { $0.preferredFilenameExtension != nil } ?? (item.canLoadObject(ofClass: UIImage.self) ? .png : nil)
  }

  private func copy(_ pictures: [(NSItemProvider, UTType)]) {
    var files = [[String: String]?](repeating: nil, count: pictures.count)
    let all = DispatchGroup()
    for (i, (item, type)) in pictures.enumerated() {
      all.enter()
      item.loadDataRepresentation(forTypeIdentifier: type.identifier) { data, _ in
        let file = data.flatMap { save($0, as: type) }
        DispatchQueue.main.async {
          files[i] = file
          all.leave()
        }
      }
    }
    all.notify(queue: .main) { [weak self] in
      self?.onPasted(["files": files.compactMap { $0 }, "failed": files.contains { $0 == nil }])
    }
  }
}

private func save(_ data: Data, as type: UTType) -> [String: String]? {
  let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString).appendingPathExtension(type.preferredFilenameExtension ?? "png")
  guard !data.isEmpty, (try? data.write(to: file)) != nil else { return nil }
  return ["uri": file.absoluteString, "mime": type.preferredMIMEType ?? "image/png"]
}

private func owner(of input: AnyObject) -> PasteView? {
  var view = (input as? UIView)?.superview
  while let now = view {
    if let found = now as? PasteView { return found }
    view = now.superview
  }
  return nil
}

private let paste = #selector(UIResponderStandardEditActions.paste(_:))
private let can = #selector(UIResponder.canPerformAction(_:withSender:))
private let suffix = "_AxePaste"

private func watch(_ input: UITextView) {
  guard let own = object_getClass(input) else { return }
  let name = String(cString: class_getName(own))
  guard !name.hasSuffix(suffix), let sub = NSClassFromString(name + suffix) ?? subclass(of: own, named: name + suffix) else { return }
  object_setClass(input, sub)
}

private func subclass(of own: AnyClass, named name: String) -> AnyClass? {
  guard let pasteMethod = class_getInstanceMethod(own, paste), let canMethod = class_getInstanceMethod(own, can), let sub = objc_allocateClassPair(own, name, 0) else { return nil }
  typealias Paste = @convention(c) (AnyObject, Selector, Any?) -> Void
  typealias Can = @convention(c) (AnyObject, Selector, Selector, Any?) -> Bool
  let pasteBefore = unsafeBitCast(method_getImplementation(pasteMethod), to: Paste.self)
  let canBefore = unsafeBitCast(method_getImplementation(canMethod), to: Can.self)
  let pasteNow: @convention(block) (AnyObject, Any?) -> Void = { input, sender in
    if owner(of: input)?.take(.general) != true { pasteBefore(input, paste, sender) }
  }
  // Whether there is a picture may be asked without the person being told; what it is may not.
  let canNow: @convention(block) (AnyObject, Selector, Any?) -> Bool = { input, action, sender in
    canBefore(input, can, action, sender) || (action == paste && UIPasteboard.general.hasImages && owner(of: input) != nil)
  }
  class_addMethod(sub, paste, imp_implementationWithBlock(pasteNow), method_getTypeEncoding(pasteMethod))
  class_addMethod(sub, can, imp_implementationWithBlock(canNow), method_getTypeEncoding(canMethod))
  objc_registerClassPair(sub)
  return sub
}
