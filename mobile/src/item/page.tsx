/**
 * A stored HTML page, closed off: no script runs in it, nothing of the app is
 * in it, and there is no way from it to the app but a link the reader taps.
 *
 * What it may load is Desktop's rule (client-core's html-csp.ts): styles,
 * pictures, fonts and media over http(s), and no script, request, frame or
 * form. The page has no origin, so none of these carry a sign-in.
 */
import { frameCsp } from "@axe-os/client-core";
import { useContext, useRef, useState } from "react";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { WebView } from "react-native-webview";
import { Follow } from "../links";

const BLANK = "about:blank";
/** A link to the server's own pages: a page without an address cannot name them. */
const OWN = "axe-own:";

/**
 * The document the web view gets. The page's own `meta` could reload it, its
 * `base` could change where its links lead, and Android asks the app about a
 * sent `form` before the CSP refuses it: none of them stays one.
 */
export function closedPage(html: string): string {
  const body = html
    // Renamed, not cut out: what is left on both sides of a cut can be a new tag.
    .replace(/<(\/?)(meta|base|form)(?=[\s/>])/gi, "<$1x-$2")
    .replace(/(<a\b[^>]*?\shref\s*=\s*["']?)(\/(?:d|tasks|b)\/)/gi, `$1${OWN}$2`);
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${frameCsp()}"><meta name="referrer" content="no-referrer"><meta name="viewport" content="width=device-width, initial-scale=1">${body}`;
}

/** A tap says so on iOS; on Android a page that moves by itself comes long after the last touch. */
const TOUCH_MS = 1500;

export function ClosedPage({ html, label }: { html: string; label: string }) {
  const follow = useContext(Follow);
  const [round, setRound] = useState(0);
  const { bottom } = useSafeAreaInsets();
  const touched = useRef(0);
  const open = (url: string) => follow(url.startsWith(OWN) ? url.slice(OWN.length) : url);
  return (
    <WebView
      key={round}
      testID="page"
      accessibilityLabel={label}
      source={{ html: closedPage(html), baseUrl: BLANK }}
      style={{ flex: 1, marginBottom: bottom, backgroundColor: "#fff" }}
      originWhitelist={["*"]}
      javaScriptEnabled={false}
      javaScriptCanOpenWindowsAutomatically={false}
      domStorageEnabled={false}
      incognito
      sharedCookiesEnabled={false}
      thirdPartyCookiesEnabled={false}
      allowFileAccess={false}
      allowFileAccessFromFileURLs={false}
      allowUniversalAccessFromFileURLs={false}
      geolocationEnabled={false}
      mediaCapturePermissionGrantType="deny"
      allowsLinkPreview={false}
      dataDetectorTypes={["none"]}
      nestedScrollEnabled
      onTouchEnd={() => {
        touched.current = Date.now();
      }}
      onShouldStartLoadWithRequest={(r): boolean => {
        if (r.url === BLANK || r.url.startsWith(`${BLANK}#`)) return true;
        if (r.navigationType === "click" || Date.now() - touched.current < TOUCH_MS) open(r.url);
        return false;
      }}
      onOpenWindow={(e) => open(e.nativeEvent.targetUrl)}
      onLoadStart={(e) => {
        // The system may go on when the answer above comes late: back to the page.
        if (/^https?:/i.test(e.nativeEvent.url)) setRound((n) => n + 1);
      }}
      onContentProcessDidTerminate={() => setRound((n) => n + 1)}
      onRenderProcessGone={() => setRound((n) => n + 1)}
    />
  );
}
