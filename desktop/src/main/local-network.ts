/**
 * macOS (15+) Local Network privacy refuses a connection to the LAN
 * (`192.168.x.x`, `<host>.lan`) until the user allows the app, and judges
 * each app on its own: Axe Edge asks again even when Axe is allowed. The
 * refusal reads as an unreachable host (`EHOSTUNREACH`, `No route to
 * host`, `os error 65`, Chromium's `net::ERR_ADDRESS_UNREACHABLE`), so
 * every place that shows a connection failure adds what to do.
 */
let app = "Axe";

/** The app the hint names (index.ts: `Axe` or `Axe Edge`). */
export function setLocalNetworkApp(name: string) {
  app = name;
}

const REFUSED = /No route to host|os error 65\b|EHOSTUNREACH|net::ERR_ADDRESS_UNREACHABLE|net::ERR_NETWORK_ACCESS_DENIED/;

/** `reason` with what to do when it is macOS refusing a local network connection. */
export function withLocalNetworkHint(reason: string): string {
  if (!REFUSED.test(reason)) return reason;
  return `${reason}. macOS refused a local network connection: allow ${app} in System Settings → Privacy & Security → Local Network`;
}
