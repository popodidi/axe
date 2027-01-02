/**
 * What a link in a message or a doc names: an item of Axe, a page on the web,
 * or nothing that may open. Each client decides where it opens.
 */
import { parseRef, parseRunId } from "./refs";
import { isStoreWidgetId, storeWidgetIdFromPath } from "./store-widgets";

const SAFE_EXTERNAL_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);
const SHA256_RE = /^[0-9a-f]{64}$/i;

export type ParsedAppLink =
  | { kind: "anchor"; hash: string }
  | { kind: "preset"; widgetId: "axe.doc" | "axe.task" | "axe.service" | "axe.routine" | "axe.run" | "axe.blob" | "axe.chat" | "axe.browser"; bindings: Record<string, unknown> }
  | { kind: "bot"; bot: string }
  | { kind: "widget"; id: string }
  | { kind: "portal_ref"; ref: string }
  | { kind: "external"; url: string }
  | { kind: "denied"; reason: "unsafe_protocol" | "invalid_target" };

/** The part of a parsed address this reads (a `URL`). */
export type ParsedUrl = {
  protocol: string;
  host: string;
  hostname: string;
  port: string;
  username: string;
  password: string;
  pathname: string;
  search: string;
  hash: string;
  toString(): string;
};

export type LinkOrigin = {
  /** The client's address parser; it throws on what is no address. */
  parseUrl: (url: string) => ParsedUrl;
  /** The active server's host: its own pages are items of Axe. */
  serverHost?: string;
  /** Whether an address is on the active server's host for files. */
  isBlobHost?: (url: string) => boolean;
};

/** Whether a host is an IPv4 address. */
export function isValidIpv4(host: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  return !!m && m.slice(1).every((part) => Number(part) <= 255);
}

/**
 * Whether `rawUrl` is a credential-free `http:`/`https:` URL on the server's
 * host for files (`b.<host>` or `b-<host>`, per axe's `b{sep}D` host model)
 * with the scheme and port of `serverUrl`. Rejects IP literals, embedded
 * credentials, scheme and port mismatches and lookalike hosts (e.g.
 * `b.axe.example.evil.com`, `other.axe.example`).
 */
export function isBlobOrigin(rawUrl: string, serverUrl: string, parseUrl: LinkOrigin["parseUrl"]): boolean {
  let target: ParsedUrl;
  let server: ParsedUrl;
  try {
    target = parseUrl(rawUrl.trim());
    server = parseUrl(serverUrl.trim());
  } catch {
    return false;
  }
  for (const u of [target, server]) if ((u.protocol !== "http:" && u.protocol !== "https:") || u.username || u.password) return false;
  if (target.protocol !== server.protocol || target.port !== server.port) return false;
  const host = server.hostname.toLowerCase();
  if (!host || isValidIpv4(host) || host.startsWith("[")) return false;
  const at = target.hostname.toLowerCase();
  return at === `b.${host}` || at === `b-${host}`;
}

/** A query's first value of `name`; null without one. */
function queryValue(search: string, name: string): string | null {
  for (const pair of search.split("&")) {
    const [k, ...v] = pair.split("=");
    if (k !== name) continue;
    const raw = v.join("=").replace(/\+/g, " ");
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return null;
}

/** Parses a ref string or URL into a canonical app link target. */
export function parseAppLink(rawTarget: string, { parseUrl, serverHost, isBlobHost }: LinkOrigin): ParsedAppLink {
  const target = rawTarget.trim();
  if (!target) return { kind: "denied", reason: "invalid_target" };

  // 1. In-document anchor (`#heading-id`).
  if (target.startsWith("#")) {
    return { kind: "anchor", hash: target.slice(1) };
  }

  // 2. Typed axe ref (`doc:...`, `task:...`, `blob:...`, `chat:...`, etc.).
  const ref = parseRef(target);
  if (ref) {
    switch (ref.kind) {
      case "doc": {
        const cleanPath = ref.id.split(/[#?]/)[0]!.replace(/^\/+/, "");
        if (!cleanPath) return { kind: "denied", reason: "invalid_target" };
        return { kind: "preset", widgetId: "axe.doc", bindings: { path: cleanPath } };
      }
      case "task": {
        if (!/^\d+$/.test(ref.id)) return { kind: "denied", reason: "invalid_target" };
        const taskId = Number(ref.id);
        if (!Number.isSafeInteger(taskId) || taskId <= 0) return { kind: "denied", reason: "invalid_target" };
        return { kind: "preset", widgetId: "axe.task", bindings: { taskId } };
      }
      case "service": {
        const name = ref.id.trim();
        if (!name || name.length > 128) return { kind: "denied", reason: "invalid_target" };
        return { kind: "preset", widgetId: "axe.service", bindings: { name } };
      }
      case "routine": {
        if (!/^\d+$/.test(ref.id)) return { kind: "denied", reason: "invalid_target" };
        const routineId = Number(ref.id);
        if (!Number.isSafeInteger(routineId) || routineId <= 0) return { kind: "denied", reason: "invalid_target" };
        return { kind: "preset", widgetId: "axe.routine", bindings: { routineId } };
      }
      case "run": {
        const run = parseRunId(ref.id);
        return run ? { kind: "preset", widgetId: "axe.run", bindings: run } : { kind: "denied", reason: "invalid_target" };
      }
      case "blob": {
        if (!SHA256_RE.test(ref.id)) return { kind: "denied", reason: "invalid_target" };
        return { kind: "preset", widgetId: "axe.blob", bindings: { sha256: ref.id.toLowerCase() } };
      }
      case "chat": {
        const [rawId = "", search = ""] = ref.id.split("?");
        if (!/^\d+$/.test(rawId)) return { kind: "denied", reason: "invalid_target" };
        const chatId = Number(rawId);
        if (!Number.isSafeInteger(chatId) || chatId <= 0) return { kind: "denied", reason: "invalid_target" };
        const threadRaw = queryValue(search, "thread");
        const threadId = threadRaw && /^\d+$/.test(threadRaw) ? Number(threadRaw) : undefined;
        return {
          kind: "preset",
          widgetId: "axe.chat",
          bindings: { chatId, ...(threadId && Number.isSafeInteger(threadId) && threadId > 0 ? { threadId } : {}) },
        };
      }
      case "bot": {
        if (!/^[a-z0-9][a-z0-9-]{0,39}$/i.test(ref.id)) return { kind: "denied", reason: "invalid_target" };
        return { kind: "bot", bot: ref.id };
      }
      case "tunnel": {
        if (!/^[a-z0-9][a-z0-9-]*$/i.test(ref.id)) return { kind: "denied", reason: "invalid_target" };
        return { kind: "preset", widgetId: "axe.browser", bindings: { tunnelId: ref.id } };
      }
      case "widget":
        return isStoreWidgetId(ref.id) ? { kind: "widget", id: ref.id } : { kind: "denied", reason: "invalid_target" };
      default:
        return { kind: "portal_ref", ref: `${ref.kind}:${ref.id}` };
    }
  }

  // 3. Relative portal path (`/d/<path>`, `/tasks/<id>`, `/b/<sha256>`).
  if (target.startsWith("/")) {
    const mapped = parsePortalPathname(target);
    if (mapped) return mapped;
    return { kind: "denied", reason: "invalid_target" };
  }

  // 4. Full URL: enforce protocol allowlist first.
  let parsed: ParsedUrl;
  try {
    parsed = parseUrl(target);
  } catch {
    return { kind: "denied", reason: "invalid_target" };
  }

  if (!SAFE_EXTERNAL_PROTOCOLS.has(parsed.protocol)) {
    return { kind: "denied", reason: "unsafe_protocol" };
  }

  // Recognize same-host portal links (`http(s)://<serverHost>/d/...`, `/tasks/...`, `/b/...`).
  if ((parsed.protocol === "http:" || parsed.protocol === "https:") && serverHost) {
    const normalizedServer = serverHost.replace(/^https?:\/\//i, "").replace(/\/.*$/, "").toLowerCase();
    if (parsed.host.toLowerCase() === normalizedServer) {
      const mapped = parsePortalPathname(parsed.pathname + parsed.search);
      if (mapped) return mapped;
    }
  }

  // Recognize active-server blob-host links (`b.<host>` / `b-<host>` serving `/b/<sha256>[/<name>]`).
  if (isBlobHost?.(parsed.toString())) {
    const mapped = parsePortalPathname(parsed.pathname + parsed.search);
    if (mapped?.kind === "preset" && mapped.widgetId === "axe.blob") {
      return mapped;
    }
  }

  return { kind: "external", url: parsed.toString() };
}

function parsePortalPathname(pathWithQuery: string): ParsedAppLink | null {
  const [pathname = "", search = ""] = pathWithQuery.split("?");

  // `/d/<doc path>`
  if (pathname.startsWith("/d/")) {
    const raw = pathname.slice(3);
    const decoded = raw
      .split("/")
      .filter(Boolean)
      .map((s) => {
        try {
          return decodeURIComponent(s);
        } catch {
          return s;
        }
      })
      .join("/");
    if (!decoded) return null;
    const version = queryValue(search, "version") || undefined;
    // A link to a widget's manifest names the widget; a pinned version stays the doc.
    const widgetId = version ? null : storeWidgetIdFromPath(decoded);
    if (widgetId) return { kind: "widget", id: widgetId };
    return {
      kind: "preset",
      widgetId: "axe.doc",
      bindings: { path: decoded, ...(version ? { version } : {}) },
    };
  }

  // `/tasks/<id>`
  const taskMatch = /^\/tasks\/(\d+)(?:\/|$)/.exec(pathname);
  if (taskMatch) {
    const taskId = Number(taskMatch[1]);
    if (Number.isSafeInteger(taskId) && taskId > 0) {
      return { kind: "preset", widgetId: "axe.task", bindings: { taskId } };
    }
  }

  // `/services/<name>`
  const serviceMatch = /^\/services\/([^/]+)(?:\/|$)/.exec(pathname);
  if (serviceMatch) {
    let name: string;
    try {
      name = decodeURIComponent(serviceMatch[1]!);
    } catch {
      name = serviceMatch[1]!;
    }
    if (name && name.length <= 128) {
      return { kind: "preset", widgetId: "axe.service", bindings: { name } };
    }
  }

  // `/routines/<id>`
  const routineMatch = /^\/routines\/(\d+)(?:\/|$)/.exec(pathname);
  if (routineMatch) {
    const routineId = Number(routineMatch[1]);
    if (Number.isSafeInteger(routineId) && routineId > 0) {
      return { kind: "preset", widgetId: "axe.routine", bindings: { routineId } };
    }
  }

  // `/b/<sha256>[/<name>]`
  const blobMatch = /^\/b\/([0-9a-f]{64})(?:\/([^/]+))?/i.exec(pathname);
  if (blobMatch) {
    let name: string | undefined;
    if (blobMatch[2]) {
      try {
        name = decodeURIComponent(blobMatch[2]);
      } catch {
        name = blobMatch[2];
      }
    }
    return {
      kind: "preset",
      widgetId: "axe.blob",
      bindings: { sha256: blobMatch[1]!.toLowerCase(), ...(name ? { name } : {}) },
    };
  }

  // `/bots/<name>`
  const botMatch = /^\/bots\/([a-z0-9][a-z0-9-]{0,39})(?:\/|$)/i.exec(pathname);
  if (botMatch) {
    return { kind: "bot", bot: botMatch[1]! };
  }

  // `/chats/<id>`
  const chatMatch = /^\/chats\/(\d+)(?:\/|$)/.exec(pathname);
  if (chatMatch) {
    const chatId = Number(chatMatch[1]);
    if (Number.isSafeInteger(chatId) && chatId > 0) {
      const threadRaw = queryValue(search, "thread");
      const threadId = threadRaw && /^\d+$/.test(threadRaw) ? Number(threadRaw) : undefined;
      return {
        kind: "preset",
        widgetId: "axe.chat",
        bindings: { chatId, ...(threadId && Number.isSafeInteger(threadId) && threadId > 0 ? { threadId } : {}) },
      };
    }
  }

  return null;
}
