/** What the phone adds to the page every bot-made widget runs in (client-core's widget-page.ts). */
import { SANDBOX_BOOTSTRAP_JS, SANDBOX_HTML, WIDGET_SANDBOX_CSP } from "@axe-os/client-core";
import { SANDBOX_TOKENS_CSS, text } from "@axe-os/tokens";
import type { Page } from "../../modules/closed-web-view";

/** Text grows with the phone's up to this: charts and tables have fixed parts. */
const MOST = 2;
/** A manifest may ask for any width; no phone needs more. */
const MAX_WIDTH = 2000;

/**
 * What no header takes from a page, in the page and each of its frames: WebRTC,
 * which reaches the network by itself, and the phone's own functions.
 */
export const BEFORE = `(() => {
  "use strict";
  const gone = (of, names) => {
    for (const name of names) {
      try { delete of[name]; } catch {}
      if (name in of) try { Object.defineProperty(of, name, { value: undefined, configurable: false, writable: false }); } catch {}
    }
  };
  gone(globalThis, ["RTCPeerConnection", "webkitRTCPeerConnection", "mozRTCPeerConnection", "RTCDataChannel", "RTCIceTransport", "RTCDtlsTransport", "WebTransport", "PaymentRequest", "Notification", "print", "SharedWorker", "SpeechRecognition", "webkitSpeechRecognition"]);
  gone(Navigator.prototype, ["bluetooth", "canShare", "clipboard", "contacts", "credentials", "geolocation", "getBattery", "getInstalledRelatedApps", "hid", "locks", "mediaDevices", "nfc", "requestMIDIAccess", "sendBeacon", "serial", "serviceWorker", "share", "storage", "usb", "vibrate", "wakeLock", "webkitGetUserMedia"]);
  gone(Element.prototype, ["requestFullscreen", "webkitRequestFullscreen", "webkitRequestFullScreen"]);
  gone(HTMLVideoElement.prototype, ["requestPictureInPicture", "webkitEnterFullscreen", "webkitEnterFullScreen", "webkitSetPresentationMode"]);
  const command = Document.prototype.execCommand;
  Object.defineProperty(Document.prototype, "execCommand", { value(name, ...rest) { return /^(copy|cut|paste)$/i.test(name) ? false : command.call(this, name, ...rest); } });
  // A click on a link or a file field does nothing by itself, only what the widget made it do. WebKit
  // connects to a link's server before the app may refuse to go there, past the proxy to one near the
  // phone; and it can show its own list of files before the app is asked. The widget may replace any
  // function here later and send events of its own making: what this uses is taken now.
  const { apply } = Reflect;
  const getter = (of, name) => { const { get } = Object.getOwnPropertyDescriptor(of, name); return (it) => { try { return apply(get, it, []); } catch {} }; };
  const fixed = (of, name, value) => Object.defineProperty(of, name, { value, writable: false, configurable: false });
  const E = Element.prototype, V = Event.prototype, T = EventTarget.prototype;
  const tag = getter(E, "localName"), kind = getter(HTMLInputElement.prototype, "type");
  const typeOf = getter(V, "type"), bubbles = getter(V, "bubbles"), composed = getter(V, "composed"), related = getter(MouseEvent.prototype, "relatedTarget");
  const { composedPath, preventDefault, initEvent } = V;
  const { getRootNode } = Node.prototype;
  const page = document;
  const inert = (el) => { const name = tag(el); return name === "a" || name === "A" || name === "area" || name === "AREA" || kind(el) === "file"; };
  addEventListener("click", (e) => {
    const path = apply(composedPath, e, []);
    for (let i = 0; i < path.length; i++) if (inert(path[i])) return apply(preventDefault, e, []);
  }, { capture: true, passive: false });
  // The listener sees every click only if none is sent where it does not pass, or marked as stopped before.
  const passes = (el, out) => { try { return apply(getRootNode, el, [{ composed: out }]) === page; } catch { return true; } };
  const { click } = HTMLElement.prototype, { dispatchEvent } = T;
  fixed(HTMLElement.prototype, "click", function () { if (passes(this, true)) apply(click, this, []); });
  fixed(T, "dispatchEvent", function (e) {
    if (typeOf(e) === "click") {
      if (!passes(this, true) || (!composed(e) && !passes(this, false)) || related(e)) return true;
      apply(initEvent, e, ["click", bubbles(e), true]);
    }
    return apply(dispatchEvent, this, [e]);
  });
  // No part of the page is closed to it either.
  const { attachShadow } = E;
  fixed(E, "attachShadow", function (o) { return apply(attachShadow, this, [{ delegatesFocus: !!(o && o.delegatesFocus), slotAssignment: (o && o.slotAssignment) || "named", mode: "open" }]); });
  for (const of of [E, ShadowRoot.prototype]) gone(of, ["setHTMLUnsafe"]);
  gone(Document, ["parseHTMLUnsafe"]);
  const { showPicker } = HTMLInputElement.prototype;
  if (showPicker) fixed(HTMLInputElement.prototype, "showPicker", function () { if (kind(this) !== "file") apply(showPicker, this, []); });
})();`;

export function widgetPage({ minWidth, scale }: { minWidth: number; /** The phone's text size. */ scale: number }): Page {
  const by = Math.min(Math.max(scale, 1), MOST);
  const sizes = Object.entries(text).flatMap(([name, t]) => [`--text-${name}:${Math.round(t.fontSize * by)}px`, `--lh-${name}:${Math.round(t.lineHeight * by)}px`]);
  return {
    html: SANDBOX_HTML,
    css: `${SANDBOX_TOKENS_CSS}
html:root { ${sizes.join("; ")}; --card-bg: var(--surface-2); -webkit-text-size-adjust: 100%; }
html, body { background: transparent; -webkit-tap-highlight-color: transparent; }
/* The page scrolls and not a part of it: the phone knows only then that a drag is the page's. */
body { overflow: visible; }
/* Wider than the screen it is moved sideways, not squeezed. */
#root { min-width: ${Math.max(0, Math.min(minWidth, MAX_WIDTH))}px; }
`,
    script: SANDBOX_BOOTSTRAP_JS,
    before: BEFORE,
    csp: `${WIDGET_SANDBOX_CSP}; sandbox allow-scripts`,
  };
}
