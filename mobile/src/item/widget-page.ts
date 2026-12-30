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
  // iOS opens its own list of files and photos before the app is asked.
  const file = (el) => el instanceof HTMLInputElement && el.type === "file";
  for (const name of ["click", "showPicker"]) {
    const own = HTMLInputElement.prototype[name] ?? HTMLElement.prototype[name];
    if (own) Object.defineProperty(HTMLInputElement.prototype, name, { value() { if (!file(this)) own.call(this); } });
  }
  addEventListener("click", (e) => { if (e.composedPath().some(file)) e.preventDefault(); }, true);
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
