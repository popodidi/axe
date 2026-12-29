/** Which web addresses a client opens, and which typed words are one. */
import { isValidIpv4, type ParsedUrl } from "./app-link";
import { MAX_WEB_URL } from "./widgets";

export const LINK_TOO_LONG = `This link is longer than ${MAX_WEB_URL.toLocaleString("en-US")} characters, the most Axe can open.`;
export const LINK_HAS_LOGIN = "This link has a user name or password in it, so Axe does not open it.";

/**
 * Host-controlled URL allowlist for a page of the web.
 * Permits only `http:` and `https:` URLs without embedded credentials.
 * Blocks `javascript:`, `data:`, `file:`, `vbscript:`, `axe-blob:`, `axe-desktop:`, etc.
 * `reason` is what the person reads.
 */
export function validateWebUrl<U extends ParsedUrl>(raw: string, parseUrl: (url: string) => U): { ok: true; url: string; parsed: U } | { ok: false; reason: string } {
  const trimmed = raw.trim();
  if (trimmed.length > MAX_WEB_URL) return { ok: false, reason: LINK_TOO_LONG };
  let parsed: U;
  try {
    parsed = parseUrl(trimmed);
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
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

function formatBrowserDisplayUrl(rawTrimmed: string, parsed: ParsedUrl): string {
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
 * `docs.example.org/guide?v=1`, `localhost:3000/app`, `127.0.0.1:4173`) for a search's
 * "Web page" row.
 *
 * Reuses `validateWebUrl` so unsupported/dangerous schemes (`javascript:`,
 * `data:`, `file:`, `vbscript:`, etc.) and embedded credentials are always rejected,
 * and ordinary searches, filenames, and filter prefixes are never hijacked.
 */
export function typedWebUrl(raw: string, parseUrl: (url: string) => ParsedUrl): { url: string; display: string } | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_WEB_URL || /\s/.test(trimmed)) return null;

  // 1. Explicit http:// or https:// URL.
  if (EXPLICIT_HTTP_RE.test(trimmed)) {
    const checked = validateWebUrl(trimmed, parseUrl);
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
    const checked = validateWebUrl(`http://${trimmed}`, parseUrl);
    if (!checked.ok) return null;
    return { url: checked.url, display: formatBrowserDisplayUrl(trimmed, checked.parsed) };
  }

  // 4. Unambiguous bare IPv4 host (e.g. `127.0.0.1:4173/demo`).
  if (isValidIpv4(lowerHost)) {
    const checked = validateWebUrl(`http://${trimmed}`, parseUrl);
    if (!checked.ok) return null;
    return { url: checked.url, display: formatBrowserDisplayUrl(trimmed, checked.parsed) };
  }

  // 5. Unambiguous dotted domain (at least two valid DNS labels, alphabetic TLD, not a filename extension).
  const labels = lowerHost.split(".");
  if (labels.length < 2) return null;
  if (!labels.every((label) => DNS_LABEL_RE.test(label))) return null;
  const tld = labels[labels.length - 1]!;
  if (!/^[a-z]{2,24}$/.test(tld)) return null;
  if (NON_DOMAIN_FILE_EXTS.has(tld)) return null;

  const scheme = LOCAL_BARE_TLDS.has(tld) ? "http://" : "https://";
  const checked = validateWebUrl(`${scheme}${trimmed}`, parseUrl);
  if (!checked.ok) return null;
  return { url: checked.url, display: formatBrowserDisplayUrl(trimmed, checked.parsed) };
}
