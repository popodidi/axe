/**
 * Shared types and pure security/routing helpers for the bundled `axe.browser`
 * canvas preset (Phase 2 — Main-managed isolated `WebContentsView`).
 */

export type BrowserBounds = {
  x: number;
  y: number;
  width: number;
  height: number;
};

/**
 * Corner radius (DIP) of a canvas pane's native `WebContentsView` (web pages
 * and generated widgets). Native views draw over the DOM, so the pane's CSS
 * rim cannot clip them: Main rounds the view itself and the renderer insets its
 * slot inside the rim. Must equal `--canvas-native-radius` in desktop-tokens.css.
 */
export const CANVAS_NATIVE_VIEW_RADIUS = 4;

/**
 * DIP bounds for a native view laid over a DOM slot rect. Snaps each edge to
 * a whole DIP rather than the origin and size separately, so a slot at a
 * half-pixel offset (a split's second pane) never pushes the view's far edge a
 * DIP past the slot into the rim inset.
 */
export function nativeSlotBounds(r: { left: number; top: number; right: number; bottom: number }): BrowserBounds {
  const x = Math.max(0, Math.round(r.left));
  const y = Math.max(0, Math.round(r.top));
  return {
    x,
    y,
    width: Math.max(0, Math.round(r.right) - x),
    height: Math.max(0, Math.round(r.bottom) - y),
  };
}

/** Corner radius (DIP) of the preview modal's browser view. */
export const OVERLAY_NATIVE_VIEW_RADIUS = 10;

/** The longest web link Axe opens, in characters: about what servers take. */
export const MAX_WEB_URL = 8192;
export const LINK_TOO_LONG = `This link is longer than ${MAX_WEB_URL.toLocaleString("en-US")} characters, the most Axe can open.`;
export const LINK_HAS_LOGIN = "This link has a user name or password in it, so Axe does not open it.";

/** `focus`: give keyboard focus back to the page (Escape or Enter in the address field). */
export type BrowserNavAction = "back" | "forward" | "reload" | "stop" | "authenticate" | "focus";

export type ControlPlaneAuthState = {
  status: "authenticated" | "signed_out" | "error";
  error?: string;
};

export type ControlPlaneSessionCookie = {
  name: "axe_read" | "__Host-axe_read";
  value: string;
  origin: string;
  path: "/";
  httpOnly: true;
  secure: boolean;
  sameSite: "lax";
  maxAge?: number;
};

export type BrowserErrorInfo = {
  code: number;
  description: string;
  url: string;
};

export type BrowserBlockedNotice = {
  kind: "scheme" | "popup" | "external" | "picture";
  url: string;
  reason: string;
  at: number;
};

export type BrowserPaneState = {
  paneId: string;
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  zoomFactor: number;
  partition: string;
  visible: boolean;
  attached: boolean;
  error: BrowserErrorInfo | null;
  blocked: BrowserBlockedNotice | null;
  controlPlaneAuth?: ControlPlaneAuthState | null;
};

export type BrowserZoomAction = "in" | "out" | "reset";

export type BrowserEvent =
  | { type: "state"; state: BrowserPaneState }
  /** A link the page sends to a new window; `disposition` is Electron's (`background-tab` for ⌘-click). */
  | { type: "new_window"; paneId: string; url: string; disposition?: string }
  | { type: "focus"; paneId: string }
  | { type: "escape"; paneId: string }
  /** `Cmd+L` / `Ctrl+L` in the page: focus and select the pane's address field. */
  | { type: "focus_address"; paneId: string }
  | { type: "zoom_shortcut"; action: BrowserZoomAction }
  /** `evicted`: Main dropped the view itself (`destroyAll` on a client
   * reconnect); the pane, if still mounted, mounts a new one. */
  | { type: "destroyed"; paneId: string; evicted?: boolean };

export type BrowserMountOptions = {
  url?: string;
  tunnelId?: string;
  zoomFactor?: number;
  bounds?: BrowserBounds;
  visible?: boolean;
  /** When true, mounts as a Preview Modal overlay view that paints above canvas panes and is not occluded by canvas-level occlusion. */
  overlay?: boolean;
};

export type BrowserNavigateTarget = {
  url?: string;
  tunnelId?: string;
};

export const BROWSER_MIN_ZOOM = 0.5;
export const BROWSER_MAX_ZOOM = 2.0;
export const BROWSER_ZOOM_STEP = 0.1;

export function clampBrowserZoom(z: number): number {
  if (!Number.isFinite(z)) return 1;
  return Math.round(Math.min(BROWSER_MAX_ZOOM, Math.max(BROWSER_MIN_ZOOM, z)) * 100) / 100;
}

export function stepBrowserZoom(current: number, action: BrowserZoomAction): number {
  if (action === "reset") return 1;
  const base = clampBrowserZoom(current);
  return clampBrowserZoom(base + (action === "in" ? BROWSER_ZOOM_STEP : -BROWSER_ZOOM_STEP));
}

export type BrowserZoomKeyInput = {
  type?: string;
  key: string;
  code?: string;
  meta: boolean;
  control: boolean;
  shift: boolean;
  alt: boolean;
};

/**
 * Matches browser zoom shortcuts (`Cmd/Ctrl +`, `Cmd/Ctrl =`, `Cmd/Ctrl -`,
 * `Cmd/Ctrl 0`) without intercepting ordinary text editing or unrelated chords.
 */
export function matchBrowserZoomShortcut(input: BrowserZoomKeyInput, isMac: boolean): BrowserZoomAction | null {
  if (input.type !== undefined && input.type !== "keyDown") return null;
  if (input.alt) return null;
  const primary = isMac ? input.meta && !input.control : input.control && !input.meta;
  if (!primary) return null;
  if (input.key === "+" || input.key === "=" || input.code === "Equal" || input.code === "NumpadAdd") {
    return "in";
  }
  if (!input.shift && (input.key === "-" || input.code === "Minus" || input.code === "NumpadSubtract")) {
    return "out";
  }
  if (!input.shift && (input.key === "0" || input.code === "Digit0" || input.code === "Numpad0")) {
    return "reset";
  }
  return null;
}

export type QuietBrowserUrl = {
  scheme: "https" | "http" | "other";
  host: string;
  path: string;
  /** Safe full URL for editing/copying (strips credentials and auth handoff query tokens). */
  displayUrl: string;
};

/**
 * Splits a browser URL into scheme, clear origin host, and dimmer path for
 * quiet unfocused display. Never exposes embedded credentials or reserved
 * auth handoff query parameters.
 */
export function formatQuietBrowserUrl(rawUrl: string): QuietBrowserUrl {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { scheme: "other", host: "", path: "", displayUrl: "" };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { scheme: "other", host: trimmed, path: "", displayUrl: trimmed };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { scheme: "other", host: trimmed, path: "", displayUrl: trimmed };
  }
  const scheme = parsed.protocol === "https:" ? "https" : "http";
  const host = parsed.host;
  if (parsed.pathname.startsWith("/__axe_") || parsed.pathname === "/tunnel/auth") {
    const cleanUrl = `${parsed.protocol}//${host}${parsed.pathname}`;
    return { scheme, host, path: parsed.pathname, displayUrl: cleanUrl };
  }
  const rawPath = `${parsed.pathname}${parsed.search}${parsed.hash}`;
  const path = rawPath === "/" ? "" : rawPath;
  const displayUrl = `${parsed.protocol}//${host}${rawPath}`;
  return { scheme, host, path, displayUrl };
}

/**
 * Plain Chrome user agent for browser panes: Electron's default UA minus the
 * app (`Axe/<ver>`, `Axe Edge/<ver>`) and `Electron/<ver>` tokens, so sites
 * that sniff the UA see the bundled Chromium. Everything between
 * `(KHTML, like Gecko)` and `Chrome/` (or `Safari/` when there is no
 * `Chrome/`) is the embedder's and is dropped; `chromeVersion`
 * (`process.versions.chrome`) fills in a missing `Chrome/<ver>`.
 */
export function plainChromeUserAgent(electronUa: string, chromeVersion?: string): string {
  let ua = electronUa.replace(/\s+Electron\/\S+/g, "");
  const gecko = "(KHTML, like Gecko)";
  const at = ua.indexOf(gecko);
  if (at >= 0) {
    const head = ua.slice(0, at + gecko.length);
    const rest = ua.slice(at + gecko.length);
    const m = /\sChrome\//.exec(rest) ?? /\sSafari\//.exec(rest);
    let tail = m ? rest.slice(m.index) : rest;
    if (!/\sChrome\//.test(tail) && chromeVersion) tail = ` Chrome/${chromeVersion}${tail}`;
    ua = head + tail;
  }
  return ua.replace(/\s{2,}/g, " ").trim();
}

/**
 * Derives the per-profile persistent Electron session partition name (`D2`).
 * External websites and hosted POCs share cookies/storage within a profile
 * and stay strictly isolated across profiles and from Desktop's defaultSession.
 */
export function browserPartitionForProfile(profileId: string | null | undefined): string {
  const raw = (profileId ?? "default").trim();
  const safe = raw.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || "default";
  return `persist:axe-browser-${safe}`;
}

/**
 * Host-controlled URL allowlist for `axe.browser` navigation and window-open.
 * Permits only `http:` and `https:` URLs without embedded credentials.
 * Blocks `javascript:`, `data:`, `file:`, `vbscript:`, `axe-blob:`, `axe-desktop:`, etc.
 * `reason` is what the person reads.
 */
export function validateBrowserUrl(raw: string): { ok: true; url: string; parsed: URL } | { ok: false; reason: string } {
  const trimmed = raw.trim();
  if (trimmed.length > MAX_WEB_URL) return { ok: false, reason: LINK_TOO_LONG };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "This is not a complete web address." };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, reason: `Axe opens only http and https links here, not ${parsed.protocol.slice(0, -1)}.` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: LINK_HAS_LOGIN };
  }
  // Other scripts grow when encoded, and the encoded address is what loads.
  const url = parsed.toString();
  if (url.length > MAX_WEB_URL) return { ok: false, reason: LINK_TOO_LONG };
  return { ok: true, url, parsed };
}

/**
 * Common filename extensions that should remain ordinary search terms rather
 * than being treated as bare domain names in ⌘K (an explicit `http://` or
 * `https://` scheme still opens them).
 */
const NON_DOMAIN_FILE_EXTS = new Set([
  "md", "txt", "log", "json", "yaml", "yml", "toml", "xml", "csv",
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "css", "scss", "html", "htm",
  "rs", "py", "sh", "go", "rb", "java", "c", "h", "cpp",
  "png", "jpg", "jpeg", "gif", "webp", "svg", "pdf",
  "zip", "tar", "gz", "dmg", "pkg", "env", "lock", "bak", "tmp", "sql", "db", "sqlite",
]);

const LOCAL_BARE_TLDS = new Set(["local", "lan", "home", "internal", "localhost"]);
const EXPLICIT_HTTP_RE = /^https?:\/\//i;
const IPV4_HOST_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

function isValidIpv4(host: string): boolean {
  const m = IPV4_HOST_RE.exec(host);
  if (!m) return false;
  return m.slice(1).every((part) => Number(part) <= 255);
}

function formatBrowserDisplayUrl(rawTrimmed: string, parsed: URL): string {
  // Preserve explicit scheme/path/query/fragment cleanly without noisy trailing slash on bare origins.
  const withoutScheme = parsed.toString().replace(/^https?:\/\//i, "");
  if (parsed.pathname === "/" && !parsed.search && !parsed.hash && !rawTrimmed.endsWith("/")) {
    return withoutScheme.replace(/\/$/, "");
  }
  return withoutScheme;
}

/**
 * Recognizes an explicit `http:`/`https:` URL (including local hostnames, ports,
 * paths, queries, and fragments) or an unambiguous bare domain/host (`example.com`,
 * `docs.example.org/guide?v=1`, `localhost:3000/app`, `127.0.0.1:4173`) for ⌘K's
 * "Open in browser" action.
 *
 * Reuses `validateBrowserUrl` so unsupported/dangerous schemes (`javascript:`,
 * `data:`, `file:`, `vbscript:`, etc.) and embedded credentials are always rejected,
 * and ordinary searches, filenames, and filter prefixes are never hijacked.
 */
export function normalizeCmdkBrowserUrl(raw: string): { url: string; display: string } | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_WEB_URL || /\s/.test(trimmed)) return null;

  // 1. Explicit http:// or https:// URL.
  if (EXPLICIT_HTTP_RE.test(trimmed)) {
    const checked = validateBrowserUrl(trimmed);
    if (!checked.ok || !checked.parsed.hostname) return null;
    return { url: checked.url, display: formatBrowserDisplayUrl(trimmed, checked.parsed) };
  }

  // 2. Reject any other scheme or colon-prefixed token (e.g. `javascript:`, `file:`, `bot:alex`, `error:500`).
  const firstDelimiter = trimmed.search(/[/?#]/);
  const authority = firstDelimiter === -1 ? trimmed : trimmed.slice(0, firstDelimiter);
  const colonIdx = authority.indexOf(":");
  let host = authority;
  let hasPort = false;
  if (colonIdx !== -1) {
    host = authority.slice(0, colonIdx);
    const portStr = authority.slice(colonIdx + 1);
    if (!/^\d{1,5}$/.test(portStr)) return null;
    const portNum = Number(portStr);
    if (portNum < 1 || portNum > 65535) return null;
    hasPort = true;
  }
  if (!host) return null;

  const lowerHost = host.toLowerCase();
  const hasPathOrQuery = firstDelimiter !== -1;

  // 3. Unambiguous bare `localhost` (requires port or path/query so plain "localhost" still searches).
  if (lowerHost === "localhost") {
    if (!hasPort && !hasPathOrQuery) return null;
    const checked = validateBrowserUrl(`http://${trimmed}`);
    if (!checked.ok) return null;
    return { url: checked.url, display: formatBrowserDisplayUrl(trimmed, checked.parsed) };
  }

  // 4. Unambiguous bare IPv4 host (e.g. `127.0.0.1:4173/demo`).
  if (isValidIpv4(lowerHost)) {
    const checked = validateBrowserUrl(`http://${trimmed}`);
    if (!checked.ok) return null;
    return { url: checked.url, display: formatBrowserDisplayUrl(trimmed, checked.parsed) };
  }

  // 5. Unambiguous dotted domain (at least two valid DNS labels, alphabetic TLD, not a filename extension).
  const labels = lowerHost.split(".");
  if (labels.length < 2) return null;
  if (!labels.every((label) => DNS_LABEL_RE.test(label))) return null;
  const tld = labels[labels.length - 1];
  if (!/^[a-z]{2,24}$/.test(tld)) return null;
  if (NON_DOMAIN_FILE_EXTS.has(tld)) return null;

  const scheme = LOCAL_BARE_TLDS.has(tld) ? "http://" : "https://";
  const checked = validateBrowserUrl(`${scheme}${trimmed}`);
  if (!checked.ok) return null;
  return { url: checked.url, display: formatBrowserDisplayUrl(trimmed, checked.parsed) };
}

/**
 * Extracts a tunnel ID from a tunnel host URL (`t-<id>.<D>` or `t-<id>-<D>`),
 * when `serverHost` is known.
 */
export function extractTunnelIdFromUrl(rawUrl: string, serverHost?: string): string | null {
  if (!serverHost) return null;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  const host = parsed.hostname.toLowerCase();
  const baseHost = serverHost
    .replace(/^https?:\/\//i, "")
    .replace(/\/.*$/, "")
    .replace(/:\d+$/, "")
    .toLowerCase();
  if (!baseHost) return null;

  // LAN style: t-<id>.<baseHost>
  if (host.endsWith(`.${baseHost}`)) {
    const prefix = host.slice(0, host.length - baseHost.length - 1);
    const m = /^t-([a-z0-9][a-z0-9-]*)$/.exec(prefix);
    if (m) return m[1];
  }
  // Cloud style: t-<id>-<baseHost>
  if (host.endsWith(`-${baseHost}`)) {
    const prefix = host.slice(0, host.length - baseHost.length - 1);
    const m = /^t-([a-z0-9][a-z0-9-]*)$/.exec(prefix);
    if (m) return m[1];
  }
  return null;
}

/**
 * Checks whether a navigation/redirect URL is the active axe server's tunnel
 * auth handoff route (`/tunnel/auth?tunnel=<id>&next=<path>`).
 */
export function parseTunnelAuthRedirect(rawUrl: string, serverUrl: string): { tunnelId: string; next: string } | null {
  if (!serverUrl) return null;
  let target: URL;
  let server: URL;
  try {
    target = new URL(rawUrl);
    server = new URL(serverUrl);
  } catch {
    return null;
  }
  if (target.origin !== server.origin) return null;
  if (target.pathname !== "/tunnel/auth") return null;
  const tunnelId = target.searchParams.get("tunnel")?.trim() ?? "";
  if (!tunnelId || !/^[a-z0-9][a-z0-9-]*$/i.test(tunnelId)) return null;
  const next = target.searchParams.get("next") || "/";
  return { tunnelId, next: next.startsWith("/") && !next.startsWith("//") ? next : "/" };
}

/**
 * Validates the `Location` returned by `GET /tunnel/auth?tunnel=<id>&next=<path>`.
 * Accepts either the reserved `/__axe_tunnel_auth` handoff path (private tunnel)
 * or a direct `t-<id>` host URL (public tunnel), always `http:`/`https:` without credentials.
 */
export function validateTunnelHandoffLocation(location: string, expectedTunnelId: string): { ok: true; url: string } | { ok: false; reason: string } {
  const checked = validateBrowserUrl(location);
  if (!checked.ok) return checked;
  const { parsed } = checked;
  const host = parsed.hostname.toLowerCase();
  const idLower = expectedTunnelId.toLowerCase();
  const hostMatches = host.startsWith(`t-${idLower}.`) || host.startsWith(`t-${idLower}-`);
  if (!hostMatches && parsed.pathname !== "/__axe_tunnel_auth") {
    return { ok: false, reason: "Tunnel auth handoff redirected to unexpected host" };
  }
  return { ok: true, url: checked.url };
}

/**
 * Derives the tunnel URL (`t-<id>.<D>` or `t-<id>-<D>`) from the active server URL.
 */
export function deriveTunnelUrl(tunnelId: string, serverUrl: string): string | null {
  if (!tunnelId || !serverUrl) return null;
  let server: URL;
  try {
    server = new URL(serverUrl);
  } catch {
    return null;
  }
  if (server.protocol !== "http:" && server.protocol !== "https:") return null;
  const host = server.hostname.toLowerCase();
  // Cloud flattened host model uses `-` separator under *.axe-os.app; LAN uses `.`.
  const sep = host.endsWith(".axe-os.app") ? "-" : ".";
  const port = server.port ? `:${server.port}` : "";
  return `${server.protocol}//t-${tunnelId}${sep}${host}${port}/`;
}

const CONTROL_PLANE_COOKIE_NAMES = new Set(["axe_read", "__Host-axe_read"]);

/**
 * Returns the canonical `scheme://host[:port]` origin for an `http:` or `https:`
 * URL with no embedded credentials, or `null` otherwise.
 */
export function canonicalOrigin(rawUrl: string | null | undefined): string | null {
  if (!rawUrl) return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;
  return parsed.origin;
}

/**
 * Returns `true` iff `rawUrl` matches the exact canonical origin (scheme + host + port)
 * of the active profile's Control Plane `serverUrl`.
 */
export function isControlPlaneUrl(rawUrl: string | null | undefined, serverUrl: string | null | undefined): boolean {
  const target = canonicalOrigin(rawUrl);
  const server = canonicalOrigin(serverUrl);
  return !!target && !!server && target === server;
}

/**
 * Returns `true` iff `rawUrl` is a credential-free `http:`/`https:` URL pointing
 * to the active server's blob host (`b.<activeHost>` or `b-<activeHost>`, per
 * axe's `b{sep}D` host model) with the exact same scheme and port as `serverUrl`.
 * Rejects IP literals, embedded credentials, scheme/port mismatches, and lookalike
 * third-party hosts (e.g. `b.axe.example.evil.com`, `other.axe.example`).
 */
export function isActiveServerBlobOrigin(
  rawUrl: string | null | undefined,
  serverUrl: string | null | undefined,
): boolean {
  const targetOrigin = canonicalOrigin(rawUrl);
  const serverOrigin = canonicalOrigin(serverUrl);
  if (!targetOrigin || !serverOrigin) return false;

  const target = new URL(targetOrigin);
  const server = new URL(serverOrigin);
  if (target.protocol !== server.protocol || target.port !== server.port) return false;

  const serverHost = server.hostname.toLowerCase();
  if (!serverHost || isValidIpv4(serverHost) || serverHost.startsWith("[")) return false;

  const targetHost = target.hostname.toLowerCase();
  return targetHost === `b.${serverHost}` || targetHost === `b-${serverHost}`;
}

/**
 * Returns `true` iff `rawUrl` is the Control Plane's `/login` route on the exact
 * canonical server origin.
 */
export function isControlPlaneLoginUrl(rawUrl: string | null | undefined, serverUrl: string | null | undefined): boolean {
  if (!isControlPlaneUrl(rawUrl, serverUrl) || !rawUrl) return false;
  try {
    return new URL(rawUrl).pathname === "/login";
  } catch {
    return false;
  }
}

/**
 * Extracts a safe relative `next` path from a Control Plane `/login?next=...` URL.
 * Rejects cross-origin, protocol-relative, backslash, or control-character targets.
 */
export function extractSafeLoginNext(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const next = parsed.searchParams.get("next");
    if (
      next &&
      next.startsWith("/") &&
      !next.startsWith("//") &&
      !next.startsWith("/\\") &&
      next.length <= 2048 &&
      !/[\x00-\x1f\x7f]/.test(next)
    ) {
      return next;
    }
  } catch {
    // Fallback to root.
  }
  return "/";
}

/**
 * Parses and validates the server's `Set-Cookie` header(s) from `POST /api/session`
 * against the exact canonical `serverUrl` origin and scheme.
 * Enforces `HttpOnly`, `SameSite=Lax`, host-only (no `Domain`), `Path=/`, and
 * `Secure` / `__Host-axe_read` rules per scheme.
 */
export function parseControlPlaneSetCookie(
  setCookieHeaders: readonly string[],
  serverUrl: string,
): { ok: true; cookie: ControlPlaneSessionCookie } | { ok: false; reason: string } {
  const origin = canonicalOrigin(serverUrl);
  if (!origin) return { ok: false, reason: "Invalid Control Plane server URL" };
  const isHttps = origin.startsWith("https://");

  for (const header of setCookieHeaders) {
    const parts = header.split(";").map((p) => p.trim()).filter(Boolean);
    if (parts.length === 0) continue;
    const eq = parts[0].indexOf("=");
    if (eq <= 0) continue;
    const name = parts[0].slice(0, eq).trim();
    const value = parts[0].slice(eq + 1).trim();
    if (name !== "axe_read" && name !== "__Host-axe_read") continue;
    if (!value) return { ok: false, reason: "Empty Control Plane session cookie" };

    if (name === "__Host-axe_read" && !isHttps) {
      return { ok: false, reason: "__Host-axe_read cookie requires HTTPS" };
    }

    let hasDomain = false;
    let hasSecure = false;
    let maxAge: number | undefined;
    for (const attr of parts.slice(1)) {
      const aEq = attr.indexOf("=");
      const k = (aEq >= 0 ? attr.slice(0, aEq) : attr).trim().toLowerCase();
      const v = aEq >= 0 ? attr.slice(aEq + 1).trim() : "";
      if (k === "domain") hasDomain = true;
      else if (k === "secure") hasSecure = true;
      else if (k === "max-age") {
        const n = Number.parseInt(v, 10);
        if (Number.isFinite(n) && n > 0) maxAge = n;
      }
    }

    if (hasDomain) {
      return { ok: false, reason: "Control Plane session cookie must be host-only" };
    }
    if (name === "__Host-axe_read" && !hasSecure) {
      return { ok: false, reason: "__Host-axe_read cookie must set Secure" };
    }

    return {
      ok: true,
      cookie: {
        name,
        value,
        origin,
        path: "/",
        httpOnly: true,
        secure: isHttps,
        sameSite: "lax",
        ...(maxAge !== undefined ? { maxAge } : {}),
      },
    };
  }

  return { ok: false, reason: "Server did not return a Control Plane session cookie" };
}

/**
 * Decides whether a browser partition request may carry `axe_read` / `__Host-axe_read`.
 * Enforces exact canonical origin (scheme + host + port) on every request and
 * requires the top-level document origin to match for all non-main-frame requests
 * (blocking cross-site subframes, subresources, wrong-port, and third-party leaks).
 */
export function shouldSendControlPlaneCookie(
  requestUrl: string,
  allowedOrigin: string | null | undefined,
  resourceType: string,
  topLevelUrl?: string | null,
): boolean {
  const allowed = canonicalOrigin(allowedOrigin);
  if (!allowed) return false;
  const reqOrigin = canonicalOrigin(requestUrl);
  if (!reqOrigin || reqOrigin !== allowed) return false;
  if (resourceType === "mainFrame") return true;
  const topOrigin = canonicalOrigin(topLevelUrl);
  return !!topOrigin && topOrigin === allowed;
}

/**
 * Removes `axe_read` and `__Host-axe_read` from an outbound `Cookie` header while
 * preserving any unrelated cookies. Returns `null` when no cookies remain.
 */
export function stripControlPlaneCookiesFromHeader(cookieHeader: string): string | null {
  const kept = cookieHeader
    .split(";")
    .map((p) => p.trim())
    .filter((pair) => {
      if (!pair) return false;
      const eq = pair.indexOf("=");
      const name = (eq >= 0 ? pair.slice(0, eq) : pair).trim();
      return !CONTROL_PLANE_COOKIE_NAMES.has(name);
    });
  return kept.length > 0 ? kept.join("; ") : null;
}
