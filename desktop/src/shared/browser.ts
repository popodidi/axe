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

export type BrowserNavAction = "back" | "forward" | "reload" | "stop";

export type BrowserErrorInfo = {
  code: number;
  description: string;
  url: string;
};

export type BrowserBlockedNotice = {
  kind: "scheme" | "popup";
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
};

export type BrowserEvent =
  | { type: "state"; state: BrowserPaneState }
  | { type: "new_window"; paneId: string; url: string }
  | { type: "focus"; paneId: string }
  | { type: "destroyed"; paneId: string };

export type BrowserMountOptions = {
  url?: string;
  tunnelId?: string;
  zoomFactor?: number;
  bounds?: BrowserBounds;
  visible?: boolean;
};

export type BrowserNavigateTarget = {
  url?: string;
  tunnelId?: string;
};

export const BROWSER_MIN_ZOOM = 0.5;
export const BROWSER_MAX_ZOOM = 2.0;

export function clampBrowserZoom(z: number): number {
  if (!Number.isFinite(z)) return 1;
  return Math.round(Math.min(BROWSER_MAX_ZOOM, Math.max(BROWSER_MIN_ZOOM, z)) * 100) / 100;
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
 */
export function validateBrowserUrl(raw: string): { ok: true; url: string; parsed: URL } | { ok: false; reason: string } {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) {
    return { ok: false, reason: "Invalid URL" };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "Malformed URL" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, reason: `Blocked disallowed scheme: ${parsed.protocol}` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "Blocked URL with embedded credentials" };
  }
  return { ok: true, url: parsed.toString(), parsed };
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
  if (!trimmed || trimmed.length > 2048 || /\s/.test(trimmed)) return null;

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
