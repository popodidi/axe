import CryptoKit
import ExpoModulesCore

public final class ClosedWebViewModule: Module {
  public func definition() -> ModuleDefinition {
    Name("ClosedWebView")

    /// SHA-256 of `bytes`, in hex. Not async: `bytes` may be read on the thread of the script only.
    Function("sha256") { (bytes: Uint8Array) -> String in
      let data = Data(bytes: bytes.rawPointer, count: bytes.byteLength)
      return SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    View(ClosedWebView.self) {
      Events("onMessage", "onTap", "onClosed", "onDrawn", "onHeight")

      Prop("page") { (view: ClosedWebView, page: ClosedPage) in view.show(page) }
      Prop("paused") { (view: ClosedWebView, paused: Bool) in view.setPaused(paused) }

      AsyncFunction("post") { (view: ClosedWebView, message: String) in view.post(message) }
    }
  }
}
