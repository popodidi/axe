/**
 * Main's security boundary (Electron security checklist): the window's web
 * preferences, the renderer CSP, which frames may call IPC, and which URLs
 * may leave the app through `shell.openExternal`.
 */
import { BLOB_SCHEME, HTML_FRAME_SCHEME, htmlFrameUrl } from "../shared/ipc";
import { LINK_HAS_LOGIN, LINK_TOO_LONG, MAX_WEB_URL } from "../shared/browser";
import { OPEN_STABLE } from "../shared/desktop-compat";

export const WEB_PREFERENCES = {
  sandbox: true,
  contextIsolation: true,
  nodeIntegration: false,
  nodeIntegrationInWorker: false,
  nodeIntegrationInSubFrames: false,
  webSecurity: true,
  allowRunningInsecureContent: false,
  webviewTag: false,
  spellcheck: false,
} as const;

/**
 * Spell check in the app's window: only where the system checks. On macOS
 * Electron asks the system's own checker; elsewhere it would download a
 * dictionary from Google, so it stays off. Which fields have it: `index.html`.
 */
export const SPELLCHECK = process.platform === "darwin";

/** The renderer's CSP: its own bundle only, blobs through Main. */
export function csp(devServer?: string): string {
  const dev = devServer ? ` ${new URL(devServer).origin}` : "";
  const devWs = devServer ? ` ${new URL(devServer).origin.replace(/^http/, "ws")}` : "";
  return [
    `default-src 'self'${dev}`,
    `script-src 'self'${dev}`,
    `style-src 'self' 'unsafe-inline'${dev}`,
    `img-src 'self' data: blob: ${BLOB_SCHEME}:`,
    `media-src 'self' blob: ${BLOB_SCHEME}:`,
    `font-src 'self'`,
    `connect-src 'self'${dev}${devWs}`,
    `frame-src ${HTML_FRAME_SCHEME}:`,
    `object-src 'none'`,
    `base-uri 'none'`,
    `form-action 'none'`,
    `frame-ancestors 'none'`,
  ].join("; ");
}

/** The nonce of the frame a stored HTML page is shown in, when `url` is that frame. */
export function htmlFrameNonce(url: string): string | null {
  const nonce = /[?]n=([0-9a-f]{32})$/.exec(url)?.[1];
  return nonce && url === htmlFrameUrl(nonce) ? nonce : null;
}

/**
 * Whether a frame URL is the app's own renderer: the packaged `index.html`
 * (a file URL under `rendererDir`) or, in development, the dev server.
 */
export function isAppUrl(url: string, app: { rendererFile: string; devServer?: string }): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (app.devServer) {
    try {
      return u.origin === new URL(app.devServer).origin;
    } catch {
      return false;
    }
  }
  if (u.protocol !== "file:") return false;
  const own = new URL(`file://${app.rendererFile.startsWith("/") ? "" : "/"}${app.rendererFile.replaceAll("\\", "/")}`);
  return u.pathname === own.pathname;
}

/** The sender of an IPC call: its frame must be the app's renderer. */
export function validSender(
  frame: { url: string; parent?: unknown } | null | undefined,
  app: { rendererFile: string; devServer?: string },
): boolean {
  return !!frame && !frame.parent && isAppUrl(frame.url, app);
}

/**
 * Whether `url` may open in the system browser: any `https:` URL without
 * credentials, the active server's own origin (its Portal, also over
 * `http:` on a LAN), or `http:` on loopback when the active server is local
 * (`127.0.0.1`/`localhost`, same port).
 */
export function allowedExternal(url: string, serverUrl: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.username || u.password) return false;
  if (u.protocol === "https:") return true;
  // Axe Edge's "Open in Axe" (desktop-compat.ts): launches Axe, nothing else.
  if (url === OPEN_STABLE) return true;
  if (u.protocol !== "http:") return false;
  let s: URL;
  try {
    s = new URL(serverUrl);
  } catch {
    return false;
  }
  if (u.origin === s.origin) return true;
  const loopback = (h: string) => h === "127.0.0.1" || h === "localhost" || h === "[::1]";
  return loopback(u.hostname) && loopback(s.hostname) && u.port === s.port;
}

/** Why `url` may not open in the system browser, for the person who clicked it; null when it may. */
export function externalRefusal(url: string, serverUrl: string): string | null {
  if (url.length > MAX_WEB_URL) return LINK_TOO_LONG;
  if (allowedExternal(url, serverUrl)) return null;
  const u = URL.canParse(url) ? new URL(url) : null;
  return u && (u.username || u.password) ? LINK_HAS_LOGIN : "From Axe, only https links and your own server's pages open in your browser.";
}
