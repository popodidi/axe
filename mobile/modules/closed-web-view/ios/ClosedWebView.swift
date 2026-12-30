import ExpoModulesCore
import Network
import WebKit

/// All a page is made of. Nothing else is ever answered.
struct ClosedPage: Record {
  @Field var html: String = ""
  @Field var css: String = ""
  @Field var script: String = ""
  /// Runs first, in the page and in every frame it makes.
  @Field var before: String = ""
  @Field var csp: String = ""
}

private let scheme = "axe-widget"
private let address = "axe-widget://sandbox/"

/// More messages than this in a row, or a longer one, and the page is stopped. They refill by `rate` a second.
private let burst = 600.0
private let rate = 100.0
private let longest = 256 * 1024

/// Hands the page its port and its messages on to the app. It runs in a world
/// of its own: the page sees neither it nor the app's message handler.
private let bridge = """
(() => {
  let port = null;
  addEventListener("message", (e) => {
    if (port || !e.data || e.data.type !== "__axe_sandbox_ready__") return;
    const channel = new MessageChannel();
    port = channel.port1;
    port.onmessage = (m) => {
      if (typeof m.data === "string") webkit.messageHandlers.axe.postMessage(m.data);
    };
    window.postMessage("__axe_widget_port__", "*", [channel.port2]);
  });
  window.axePost = (text) => port && port.postMessage(text);
})();
"""

/// Blocks every request that is not the page's own. A filter knows no "or".
private let rules = """
[{"trigger":{"url-filter":".*"},"action":{"type":"block"}},
 {"trigger":{"url-filter":"^axe-widget:"},"action":{"type":"ignore-previous-rules"}},
 {"trigger":{"url-filter":"^blob:"},"action":{"type":"ignore-previous-rules"}},
 {"trigger":{"url-filter":"^data:"},"action":{"type":"ignore-previous-rules"}}]
"""

/**
 A page of somebody else's code, closed off: it has only what the app gives it,
 and no way out but short messages to the app. Every limit is held here and not
 in the page. It is made for one page and is gone with it.
 */
final class ClosedWebView: ExpoView {
  let onMessage = EventDispatcher()
  let onTap = EventDispatcher()
  let onClosed = EventDispatcher()
  let onDrawn = EventDispatcher()
  let onHeight = EventDispatcher()

  private let world = WKContentWorld.world(name: "axe")
  private var page: ClosedPage?
  private var web: WKWebView?
  private var guardian: Guardian?
  /// Starts the page once this view has a size.
  private var start: (() -> Void)?
  private var heights: NSKeyValueObservation?
  private var measured = CGSize.zero
  private var turns = 0
  private var paused = false
  private var left = burst
  private var leftAt = ClosedWebView.now

  /// Milliseconds on a clock no page can set.
  static var now: Double { ProcessInfo.processInfo.systemUptime * 1000 }

  func show(_ next: ClosedPage) {
    guard page == nil else { return }
    page = next
    // Before iOS 17 a page can reach a server by a hint to connect early: no rule sees it, only a proxy.
    guard #available(iOS 17.0, *) else {
      return DispatchQueue.main.async { self.stop("too_old") }
    }
    WKContentRuleListStore.default().compileContentRuleList(forIdentifier: "axe-closed-page", encodedContentRuleList: rules) { [weak self] list, _ in
      guard let self else { return }
      guard let list else { return self.stop("too_old") }
      self.start = { [unowned self] in self.load(next, list) }
      self.setNeedsLayout()
    }
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    if measured != bounds.size {
      measured = bounds.size
      measure()
    }
    guard bounds.width > 0, bounds.height > 0, let start else { return }
    self.start = nil
    start()
  }

  @available(iOS 17.0, *)
  private func load(_ page: ClosedPage, _ list: WKContentRuleList) {
    let guardian = Guardian(owner: self, page: page)
    let config = WKWebViewConfiguration()
    let store = WKWebsiteDataStore.nonPersistent()
    // Nobody is there: what no rule of a page covers ends here too, but for a machine near the phone,
    // which WebKit reaches past any proxy. Only a link asks for that, and the page has none (`before`).
    store.proxyConfigurations = [ProxyConfiguration(socksv5Proxy: .hostPort(host: "127.0.0.1", port: 1))]
    config.websiteDataStore = store
    config.setURLSchemeHandler(guardian, forURLScheme: scheme)
    // WebRTC and much else of the web is not there at all in this mode.
    config.defaultWebpagePreferences.isLockdownModeEnabled = true
    config.preferences.javaScriptCanOpenWindowsAutomatically = false
    config.preferences.isElementFullscreenEnabled = false
    config.preferences.isTextInteractionEnabled = false
    config.allowsInlineMediaPlayback = true
    config.mediaTypesRequiringUserActionForPlayback = .all
    config.allowsAirPlayForMediaPlayback = false
    config.allowsPictureInPictureMediaPlayback = false
    config.dataDetectorTypes = []
    let content = config.userContentController
    content.add(list)
    content.add(guardian, contentWorld: world, name: "axe")
    content.addUserScript(WKUserScript(source: page.before, injectionTime: .atDocumentStart, forMainFrameOnly: false))
    content.addUserScript(WKUserScript(source: bridge, injectionTime: .atDocumentStart, forMainFrameOnly: true, in: world))

    let view = WKWebView(frame: bounds, configuration: config)
    view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    view.navigationDelegate = guardian
    view.uiDelegate = guardian
    view.allowsLinkPreview = false
    view.allowsBackForwardNavigationGestures = false
    view.isOpaque = false
    view.backgroundColor = .clear
    view.scrollView.backgroundColor = .clear
    view.scrollView.contentInsetAdjustmentBehavior = .never
    let tap = UITapGestureRecognizer(target: self, action: #selector(tapped))
    tap.cancelsTouchesInView = false
    tap.delegate = guardian
    view.addGestureRecognizer(tap)
    self.guardian = guardian
    web = view
    addSubview(view)
    view.isHidden = paused
    // WebKit sets it with every frame, changed or not.
    heights = view.scrollView.observe(\.contentSize, options: [.old, .new]) { [weak self] _, change in
      if change.oldValue != change.newValue { self?.measure() }
    }
    view.load(URLRequest(url: URL(string: address)!))
    look(view)
  }

  /// Says how high the page is once it is laid out for the size its view has now, which a picture of it
  /// waits for: until then a page in a view that got lower is as high as the view was.
  private func measure() {
    guard let web else { return }
    turns += 1
    let turn = turns
    let picture = WKSnapshotConfiguration()
    picture.rect = CGRect(x: 0, y: 0, width: 1, height: 1)
    web.takeSnapshot(with: picture) { [weak self, weak web] _, _ in
      // Laid out anew it has another height a moment later, and that starts another turn.
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) {
        guard let self, let web, self.web === web, turn == self.turns else { return }
        self.onHeight(["height": web.scrollView.contentSize.height, "view": web.scrollView.bounds.height])
      }
    }
  }

  /// Says once that the page is on the screen. WebKit has its text long before its pixels on a busy phone,
  /// so these are looked at themselves: something is drawn when they are not all of one colour.
  private func look(_ view: WKWebView) {
    guard web === view else { return }
    if !paused, window != nil, ClosedWebView.hasDrawn(view) { return onDrawn() }
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { [weak self, weak view] in
      if let view { self?.look(view) }
    }
  }

  private static func hasDrawn(_ view: UIView) -> Bool {
    let width = Int(view.bounds.width / 2), height = Int(view.bounds.height / 2)
    guard width > 0, height > 0 else { return false }
    let area = CGRect(x: 0, y: 0, width: width, height: height)
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    format.preferredRange = .standard
    let picture = UIGraphicsImageRenderer(bounds: area, format: format).image { _ in
      _ = view.drawHierarchy(in: area, afterScreenUpdates: false)
    }
    var pixels = [UInt32](repeating: 0, count: width * height)
    pixels.withUnsafeMutableBytes { bytes in
      guard let image = picture.cgImage, let context = CGContext(data: bytes.baseAddress, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return }
      context.draw(image, in: area)
    }
    return pixels.contains { $0 != pixels[0] }
  }

  func setPaused(_ next: Bool) {
    paused = next
    // WebKit slows down a page out of sight by itself.
    web?.isHidden = next
  }

  func post(_ message: String) {
    web?.callAsyncJavaScript("window.axePost(text)", arguments: ["text": message], in: nil, in: world, completionHandler: nil)
  }

  /// Frees the web view and everything the page had.
  private func close() {
    guard let view = web else { return }
    web = nil
    guardian = nil
    heights = nil
    view.stopLoading()
    view.navigationDelegate = nil
    view.uiDelegate = nil
    view.configuration.userContentController.removeAllUserScripts()
    view.configuration.userContentController.removeAllScriptMessageHandlers()
    view.removeFromSuperview()
  }

  fileprivate func stop(_ why: String) {
    close()
    onClosed(["why": why])
  }

  fileprivate func received(_ body: Any) {
    guard web != nil, let data = body as? String else { return }
    let now = ClosedWebView.now
    left = min(burst, left + (now - leftAt) * rate / 1000) - 1
    leftAt = now
    if left < 0 || data.utf16.count > longest { return stop("flood") }
    onMessage(["data": data, "at": now])
  }

  @objc private func tapped() {
    onTap(["at": ClosedWebView.now])
  }

  deinit {
    let view = web
    DispatchQueue.main.async { view?.removeFromSuperview() }
  }
}

/// Answers for the web view, which holds on to it; it only looks at its view.
private final class Guardian: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler, WKURLSchemeHandler, UIGestureRecognizerDelegate {
  private weak var owner: ClosedWebView?
  private let page: ClosedPage
  private var started = false
  /// The page itself is answered once: a second time it would be a reload, without its host.
  private var served = false

  init(owner: ClosedWebView, page: ClosedPage) {
    self.owner = owner
    self.page = page
  }

  // MARK: what the page may load

  func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
    let url = task.request.url!
    var found: (type: String, body: String)?
    if task.request.httpMethod == "GET", url.host == "sandbox", url.query == nil {
      switch url.path {
      case "", "/":
        if !served { found = ("text/html", page.html) }
        served = true
      case "/tokens.css": found = ("text/css", page.css)
      case "/bootstrap.js": found = ("text/javascript", page.script)
      default: break
      }
    }
    let headers = [
      "Content-Type": "\(found?.type ?? "text/plain"); charset=utf-8",
      "Content-Security-Policy": page.csp,
      "Referrer-Policy": "no-referrer",
      "X-DNS-Prefetch-Control": "off",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
      "Permissions-Policy": "camera=(), microphone=(), geolocation=(), display-capture=(), fullscreen=(), web-share=(), screen-wake-lock=()",
    ]
    task.didReceive(HTTPURLResponse(url: url, statusCode: found == nil ? 403 : 200, httpVersion: "HTTP/1.1", headerFields: headers)!)
    task.didReceive(Data((found?.body ?? "").utf8))
    task.didFinish()
  }

  func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}

  // MARK: where it may go: nowhere

  func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
    let first = !started && action.targetFrame?.isMainFrame == true && action.request.url?.absoluteString == address
    started = true
    decisionHandler(first ? .allow : .cancel)
  }

  func webView(_ webView: WKWebView, didReceive challenge: URLAuthenticationChallenge, completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
    completionHandler(.cancelAuthenticationChallenge, nil)
  }

  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
    owner?.stop("crashed")
  }

  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
    owner?.stop("crashed")
  }

  func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? { nil }

  // MARK: what it may ask: nothing

  func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) { completionHandler() }
  func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) { completionHandler(false) }
  func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (String?) -> Void) { completionHandler(nil) }
  @available(iOS 18.4, *)
  func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) { completionHandler(nil) }
  func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType, decisionHandler: @escaping (WKPermissionDecision) -> Void) { decisionHandler(.deny) }
  func webView(_ webView: WKWebView, requestDeviceOrientationAndMotionPermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo, decisionHandler: @escaping (WKPermissionDecision) -> Void) { decisionHandler(.deny) }
  func webView(_ webView: WKWebView, contextMenuConfigurationForElement element: WKContextMenuElementInfo, completionHandler: @escaping (UIContextMenuConfiguration?) -> Void) { completionHandler(nil) }

  // MARK: what it says

  func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
    guard message.frameInfo.isMainFrame else { return }
    owner?.received(message.body)
  }

  func gestureRecognizer(_ g: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { true }
}
