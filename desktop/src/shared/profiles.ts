/**
 * Profiles as the renderer sees them, and the validators Main runs on every
 * profile payload. A profile has three parts (axe-desktop-app.md §3.6): the
 * `client`, a `server` (remote, or local with an allocated dir) and an
 * optional local `node` (its own allocated dir). The renderer gets the
 * redacted view only: whether a key is stored, never the key or its
 * ciphertext. A key travels the other way once, from the field the user
 * typed it in, and Main encrypts it before it touches the disk.
 */
import { botNameProblem } from "./api-types";
import { BUILT_ICON } from "./app-icon";
import { InvalidPayload } from "./ipc";
import { MODEL_ID } from "./stt";

/** Where the docked companion sits, and how wide it is (per profile). */
export type CompanionSide = "left" | "right";
/** The docked companion's drag range and default (desktop-tokens.css
 * `--side-width`, `--side-min`, `--side-max` mirror it). */
export const SIDE_WIDTH = { default: 380, min: 320, max: 560 } as const;
/** Full-area mode's left chat sidebar drag range and default (desktop-tokens.css
 * `--chat-rail-width`, `--chat-rail-min`, `--chat-rail-max` mirror it). */
export const RAIL_WIDTH = { default: 248, min: 200, max: 420 } as const;
/** Per-profile client settings: the companion's side, docked width, and full-area sidebar width. */
export type ClientSettings = { companionSide?: CompanionSide; sideWidth?: number; railWidth?: number };
export type Theme = "system" | "dark" | "light";
/** The Dock icon; `auto` follows macOS's own appearance, whatever `theme` is. */
export type AppIcon = "light" | "dark" | "auto";
export type UpdateChannel = "beta" | "edge";
/** How this Mac presents the owner's notifications (Settings → Axe
 * Desktop → Notifications): which ones arrive is the server's
 * (subscriptions). `mutedUntil`: epoch ms, or null. `offerDismissed`: the
 * opt-in card was closed on this Mac. */
export type NotificationPrefs = {
  sound: "silent" | "subtle";
  quietWhenViewing: boolean;
  preview: boolean;
  badge: boolean;
  mutedUntil: number | null;
  offerDismissed: boolean;
};
export const DEFAULT_NOTIFICATIONS: NotificationPrefs = { sound: "silent", quietWhenViewing: true, preview: true, badge: true, mutedUntil: null, offerDismissed: false };
/** Remote control policy on this Desktop (never exposed in the rc manifest):
 * master On/Off switch, W1 always-allowed bots (revocable), and bots muted
 * after 3 consecutive consent refusals (re-enabled in Settings). */
export type RcSettings = {
  enabled: boolean;
  allowedBots: string[];
  mutedBots: string[];
  screenshotAllowedBots?: string[];
};
export const DEFAULT_RC: RcSettings = { enabled: true, allowedBots: [], mutedBots: [], screenshotAllowedBots: [] };
export type AppSettings = {
  webLinks: "axe" | "browser";
  theme: Theme;
  appIcon: AppIcon;
  notifications: NotificationPrefs;
  /** Voice input's speech model on this Mac (`null`: automatic, `shared/stt.ts` `automaticModel`). */
  sttModel: string | null;
  rc: RcSettings;
};
/** A Settings change: `notifications` and `rc` merge into the stored ones. */
export type AppSettingsPatch = Partial<Omit<AppSettings, "notifications" | "rc">> & {
  notifications?: Partial<NotificationPrefs>;
  rc?: Partial<RcSettings>;
};
export const DEFAULT_APP: AppSettings = { webLinks: "axe", theme: "system", appIcon: BUILT_ICON.stable, notifications: DEFAULT_NOTIFICATIONS, sttModel: null, rc: DEFAULT_RC };

function cleanBotList(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const seen = new Set<string>();
  for (const item of v) {
    if (typeof item === "string" && !botNameProblem(item)) seen.add(item);
    if (seen.size >= 200) break;
  }
  return [...seen].sort();
}

/** The stored remote-control policy, each bad or missing value its default. */
export function rcSettings(v: unknown): RcSettings {
  const r = v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  return {
    enabled: typeof r.enabled === "boolean" ? r.enabled : DEFAULT_RC.enabled,
    allowedBots: cleanBotList(r.allowedBots),
    mutedBots: cleanBotList(r.mutedBots),
    screenshotAllowedBots: cleanBotList(r.screenshotAllowedBots),
  };
}

/** The stored notification prefs, each bad or missing value its default. */
export function notificationPrefs(v: unknown): NotificationPrefs {
  const r = v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  const d = DEFAULT_NOTIFICATIONS;
  const bool = (k: keyof NotificationPrefs) => (typeof r[k] === "boolean" ? (r[k] as boolean) : (d[k] as boolean));
  return {
    sound: r.sound === "subtle" || r.sound === "silent" ? r.sound : d.sound,
    quietWhenViewing: bool("quietWhenViewing"),
    preview: bool("preview"),
    badge: bool("badge"),
    mutedUntil: typeof r.mutedUntil === "number" && Number.isSafeInteger(r.mutedUntil) && r.mutedUntil > 0 ? r.mutedUntil : null,
    offerDismissed: bool("offerDismissed"),
  };
}

export const DEFAULT_LISTEN = "127.0.0.1:8790";

export type ServerView =
  | { mode: "local"; dir: string; listen: string; auth: boolean; hasKey: boolean }
  | { mode: "remote"; url: string; hasKey: boolean };
/** A local node enrolled with its own Ed25519 key (decision D of store doc
 * harvis/docs/decisions/axe-multi-node-ux.md): the name the server gave it
 * (`requested` plus a `-2`… suffix when that name was taken), the name it
 * asked for, its public key and the server it joined. Kept after the node
 * is turned off (drained and kept enrolled) until it is removed on the
 * server. */
export type NodeEnrollment = { name: string; requested: string; pubkey: string; server: string };
export type NodeView =
  | { enabled: false; enrollment?: NodeEnrollment }
  | { enabled: true; dir: string; hasKey: boolean; enrollment?: NodeEnrollment };

export type ProfileView = {
  id: string;
  name: string;
  server: ServerView;
  node: NodeView;
  client: ClientSettings;
  /** The first run is on this profile: no bot's chat has opened yet. */
  setup?: true;
};

/** Where the keys are kept, as the setup text names it. */
export type KeyStore = "keychain" | "keyring" | "basic" | "unavailable";

/** The steps of one switch, in order (§3.6). */
export const SWITCH_STEPS = [
  "disconnect_client",
  "stop_node",
  "stop_server",
  "swap_pointers",
  "start_server",
  "start_node",
  "connect_client",
] as const;
export type SwitchStep = (typeof SWITCH_STEPS)[number];

/** A part's process, as Desktop knows it. `external`: a local server
 * Desktop did not start (attached, never stopped). `unmanaged`: Desktop
 * does not run that daemon itself (no bundled `axe`, or no supervisor on
 * this platform). */
export type PartStatus = "off" | "remote" | "external" | "running" | "stopped" | "unmanaged" | "failed";

export type Activation = {
  /** The one active profile (null: none, e.g. before the first run). */
  activeId: string | null;
  phase: "idle" | "switching" | "ready" | "failed";
  /** The profile a running switch is moving to. */
  target?: string;
  step?: SwitchStep;
  server: PartStatus;
  node: PartStatus;
  /** Plain-language detail for a failed part or switch. */
  error?: string;
  /** Why the local node failed: its exit status and the last error it
   * logged (Settings → Local Node shows it under the status). */
  nodeError?: string;
  /** Task and bot runs the local node has in flight (absent: none). */
  runs?: number;
  /** A Desktop upgrade left the local daemons on an older `axe`: they
   * restart once these runs finish (or when the user restarts now). */
  core?: { runs: number };
};

export type ProfilesState = {
  profiles: ProfileView[];
  activation: Activation;
  app: AppSettings;
  /** This app is Axe Edge. */
  edge: boolean;
  keyStore: KeyStore;
};

export type NewProfile = {
  name?: string;
  server: { mode: "local"; listen?: string } | { mode: "remote"; url: string; apiKey?: string };
  /** `joinCode`: a node join code to enroll with (an `axe-desktop://connect`
   * link's); without one Desktop mints its own with the API key. */
  node: { enabled: boolean; nodeKey?: string; joinCode?: string };
};

/** How a local node that is turned off (or whose profile is deleted)
 * leaves its server: always drained and stopped; kept enrolled unless
 * `removeNode` (then removed on the server, its key revoked, and its
 * identity on this Mac forgotten). */
export type NodeLeave = { removeNode?: boolean };

export type ProfilePatch = {
  name?: string;
  url?: string;
  apiKey?: string;
  listen?: string;
  nodeEnabled?: boolean;
  nodeKey?: string;
  /** With `nodeEnabled: false`: also remove the node on its server. */
  removeNode?: boolean;
  companionSide?: CompanionSide;
  sideWidth?: number;
  railWidth?: number;
};

/** An `axe-desktop://connect?server=…&pair=…` link (`axe token pair`, the
 * Portal's Connect Axe Desktop): the server to add as a remote profile and
 * a one-time pairing code that Main trades for this Mac's own API key. An
 * older link carries `code=…`, a one-time node join code to enroll this
 * Mac with (the API key is then typed). */
export type PairingRequest = { server: string; host: string; code?: string; pair?: string };

export type ProbeStatus = "connected" | "offline" | "unauthorized" | "client_too_old" | "server_too_old" | "use_stable";
export type ProbeResult = {
  status: ProbeStatus;
  host: string;
  serverVersion: string;
  serverProtocol: number;
  capabilities: string[];
  /** Features this Desktop would use that the server lacks: degraded, not blocked. */
  missing: string[];
  detail?: string;
};

// ---- validators ------------------------------------------------------

const record = (v: unknown, what: string): Record<string, unknown> => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new InvalidPayload(`${what}: an object`);
  return v as Record<string, unknown>;
};

const only = (r: Record<string, unknown>, what: string, keys: string[]) => {
  for (const k of Object.keys(r)) if (!keys.includes(k)) throw new InvalidPayload(`${what}: unknown field ${k}`);
};

export const PROFILE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

function profileId(v: unknown): string {
  if (typeof v !== "string" || !PROFILE_ID.test(v)) throw new InvalidPayload("profile: a profile id");
  return v;
}

function name(v: unknown): string {
  if (typeof v !== "string") throw new InvalidPayload("name: a string");
  const n = v.trim();
  if (!n || n.length > 80 || /[\u0000-\u001f]/.test(n)) throw new InvalidPayload("name: 1 to 80 characters");
  return n;
}

/** An API or node key: printable, no spaces. */
function key(v: unknown, what: string): string {
  if (typeof v !== "string") throw new InvalidPayload(`${what}: a string`);
  const k = v.trim();
  if (!k || k.length > 512 || !/^[\x21-\x7e]+$/.test(k)) throw new InvalidPayload(`${what}: 1 to 512 printable characters, no spaces`);
  return k;
}

const LOOPBACK = /^(127\.\d+\.\d+\.\d+|localhost|\[::1\])$/;
const PRIVATE = /^(10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)$/;

/** Whether a host keeps plain `http:` on this Mac or a LAN: loopback, a
 * private address, or a LAN name (`mac.local`, `axe.lan`, a single
 * label). */
export function lanHost(hostname: string): boolean {
  return LOOPBACK.test(hostname) || PRIVATE.test(hostname) || !hostname.includes(".") || /\.(local|lan|internal|home\.arpa)$/.test(hostname);
}

/** A server URL: `https:` or `http:` on any host (a server may answer
 * plain http on a private network under a public-looking name, such as a
 * wildcard-DNS domain; `plainHttpRisk` flags it for a warning); no
 * credentials, query or fragment. Returned as its origin plus path,
 * without a trailing slash. */
export function serverUrl(v: unknown): string {
  if (typeof v !== "string" || v.length > 2048) throw new InvalidPayload("url: a server URL");
  let u: URL;
  try {
    u = new URL(v.trim());
  } catch {
    throw new InvalidPayload("url: a server URL such as https://axe.example.com");
  }
  if (u.username || u.password) throw new InvalidPayload("url: no credentials in the URL; use the API key field");
  if (u.search || u.hash) throw new InvalidPayload("url: no query or fragment");
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new InvalidPayload("url: http:// or https://");
  return (u.origin + u.pathname).replace(/\/+$/, "");
}

/** Whether a server URL is plain `http:` to a host that is not loopback or
 * a LAN: allowed, but the API key travels unencrypted, so the setup form
 * warns. False for anything that does not parse. */
export function plainHttpRisk(url: string): boolean {
  try {
    const u = new URL(url.trim());
    return u.protocol === "http:" && !lanHost(u.hostname);
  } catch {
    return false;
  }
}

/** A node join code (`POST /api/nodes/join-codes`: four groups of four,
 * dashes optional) or a pairing link's code. */
export function joinCode(v: unknown): string {
  if (typeof v !== "string") throw new InvalidPayload("joinCode: a join code");
  const c = v.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{3,63}$/.test(c)) throw new InvalidPayload("joinCode: 4 to 64 letters, digits, - or _");
  return c;
}

/** A pairing code (`POST /api/tokens/pairing`): `axe_p_` and 43
 * base64url characters. */
export function pairCode(v: unknown): string {
  if (typeof v !== "string" || !/^axe_p_[A-Za-z0-9_-]{43}$/.test(v.trim())) throw new InvalidPayload("pair: a pairing code");
  return v.trim();
}

/** A node's public key as Settings shows it: `ed25519:7c4e…a91b` (the
 * first and last two bytes of the base64url key, in hex). */
export function shortKey(pubkey: string): string {
  let bin = "";
  try {
    bin = atob(pubkey.replace(/-/g, "+").replace(/_/g, "/"));
  } catch {
    return "ed25519:?";
  }
  const hex = [...bin].map((c) => c.charCodeAt(0).toString(16).padStart(2, "0")).join("");
  return `ed25519:${hex.slice(0, 4)}…${hex.slice(-4)}`;
}

/** Axe's and Axe Edge's pairing link schemes (src/main/app-identity.ts). */
export const PAIRING_SCHEMES = ["axe-desktop", "axe-desktop-edge"];

/** An `axe-desktop://connect?server=<url or host>&pair=<pairing code>`
 * link (Axe Edge's: `axe-desktop-edge://connect?…`) (or `&code=<join
 * code>`, or both), checked like anything typed: a
 * bare host means `https://`; the URL passes `serverUrl`; nothing else in
 * the link is used. Null: not one. */
export function pairingLink(link: string): PairingRequest | null {
  let u: URL;
  try {
    u = new URL(link);
  } catch {
    return null;
  }
  if (!PAIRING_SCHEMES.some((s) => u.protocol === `${s}:`) || u.hostname !== "connect" || link.length > 4096) return null;
  const raw = u.searchParams.get("server")?.trim();
  const code = u.searchParams.get("code");
  const pair = u.searchParams.get("pair");
  if (!raw || (!code && !pair)) return null;
  try {
    const server = serverUrl(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
    return { server, host: new URL(server).host, ...(code ? { code: joinCode(code) } : {}), ...(pair ? { pair: pairCode(pair) } : {}) };
  } catch {
    return null;
  }
}

/** A loopback `host:port` for a local server. */
export function listen(v: unknown): string {
  if (typeof v !== "string") throw new InvalidPayload("listen: host:port");
  const m = /^(127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})$/.exec(v.trim());
  if (!m || Number(m[2]) < 1 || Number(m[2]) > 65535) throw new InvalidPayload("listen: a loopback host:port such as 127.0.0.1:8790");
  return `${m[1]}:${Number(m[2])}`;
}

export const validateProfile = {
  id(v: unknown) {
    return [profileId(v)] as const;
  },
  create(v: unknown) {
    const r = record(v, "profile");
    only(r, "profile", ["name", "server", "node"]);
    const s = record(r.server, "server");
    let server: NewProfile["server"];
    if (s.mode === "local") {
      only(s, "server", ["mode", "listen"]);
      server = { mode: "local", listen: s.listen === undefined ? undefined : listen(s.listen) };
    } else if (s.mode === "remote") {
      only(s, "server", ["mode", "url", "apiKey"]);
      // A key is optional: a loopback or LAN server may not ask for one.
      server = { mode: "remote", url: serverUrl(s.url), apiKey: s.apiKey === undefined || s.apiKey === "" ? undefined : key(s.apiKey, "apiKey") };
    } else throw new InvalidPayload("server.mode: local or remote");
    const n = r.node === undefined ? { enabled: false } : record(r.node, "node");
    only(n, "node", ["enabled", "nodeKey", "joinCode"]);
    if (typeof n.enabled !== "boolean") throw new InvalidPayload("node.enabled: a boolean");
    const node: NewProfile["node"] = { enabled: n.enabled };
    if (n.enabled && n.nodeKey !== undefined && n.nodeKey !== "") node.nodeKey = key(n.nodeKey, "nodeKey");
    if (n.enabled && n.joinCode !== undefined && n.joinCode !== "") {
      if (server.mode !== "remote") throw new InvalidPayload("node.joinCode: only for a remote server");
      node.joinCode = joinCode(n.joinCode);
    }
    const out: NewProfile = { server, node };
    if (r.name !== undefined && r.name !== "") out.name = name(r.name);
    return [out] as const;
  },
  update(id: unknown, v: unknown) {
    const r = record(v, "patch");
    only(r, "patch", ["name", "url", "apiKey", "listen", "nodeEnabled", "nodeKey", "removeNode", "companionSide", "sideWidth", "railWidth"]);
    const p: ProfilePatch = {};
    if (r.name !== undefined) p.name = name(r.name);
    if (r.url !== undefined) p.url = serverUrl(r.url);
    if (r.apiKey !== undefined) p.apiKey = key(r.apiKey, "apiKey");
    if (r.listen !== undefined) p.listen = listen(r.listen);
    if (r.nodeEnabled !== undefined) {
      if (typeof r.nodeEnabled !== "boolean") throw new InvalidPayload("nodeEnabled: a boolean");
      p.nodeEnabled = r.nodeEnabled;
    }
    if (r.nodeKey !== undefined) p.nodeKey = key(r.nodeKey, "nodeKey");
    if (r.removeNode !== undefined) {
      if (typeof r.removeNode !== "boolean") throw new InvalidPayload("removeNode: a boolean");
      if (r.removeNode && p.nodeEnabled !== false) throw new InvalidPayload("removeNode: only with nodeEnabled false");
      p.removeNode = r.removeNode;
    }
    if (r.companionSide !== undefined) {
      if (r.companionSide !== "left" && r.companionSide !== "right") throw new InvalidPayload("companionSide: left or right");
      p.companionSide = r.companionSide;
    }
    if (r.sideWidth !== undefined) {
      const w = r.sideWidth;
      if (typeof w !== "number" || !Number.isInteger(w) || w < SIDE_WIDTH.min || w > SIDE_WIDTH.max)
        throw new InvalidPayload(`sideWidth: an integer from ${SIDE_WIDTH.min} to ${SIDE_WIDTH.max}`);
      p.sideWidth = w;
    }
    if (r.railWidth !== undefined) {
      const w = r.railWidth;
      if (typeof w !== "number" || !Number.isInteger(w) || w < RAIL_WIDTH.min || w > RAIL_WIDTH.max)
        throw new InvalidPayload(`railWidth: an integer from ${RAIL_WIDTH.min} to ${RAIL_WIDTH.max}`);
      p.railWidth = w;
    }
    return [profileId(id), p] as const;
  },
  /** A connection test: a URL and key the user typed, or a saved profile
   * (its stored key stays in Main) with an optional new URL or key. */
  probe(v: unknown) {
    const r = record(v, "test");
    only(r, "test", ["url", "apiKey", "profileId"]);
    return [
      {
        url: r.url === undefined ? undefined : serverUrl(r.url),
        apiKey: r.apiKey === undefined || r.apiKey === "" ? undefined : key(r.apiKey, "apiKey"),
        profileId: r.profileId === undefined ? undefined : profileId(r.profileId),
      },
    ] as const;
  },
  /** Undefined: the app's own default (Axe 127.0.0.1:8790, Axe Edge 127.0.0.1:8791). */
  listenOpt(v: unknown) {
    return [v === undefined ? undefined : listen(v)] as const;
  },
  app(v: unknown) {
    const r = record(v, "settings");
    only(r, "settings", ["webLinks", "theme", "appIcon", "notifications", "sttModel", "rc"]);
    const p: AppSettingsPatch = {};
    if (r.sttModel !== undefined) {
      if (r.sttModel !== null && (typeof r.sttModel !== "string" || !MODEL_ID.test(r.sttModel))) throw new InvalidPayload("sttModel: a speech model id or null");
      p.sttModel = r.sttModel;
    }
    if (r.webLinks !== undefined) {
      if (r.webLinks !== "axe" && r.webLinks !== "browser") throw new InvalidPayload("webLinks: axe or browser");
      p.webLinks = r.webLinks;
    }
    if (r.theme !== undefined) {
      if (r.theme !== "system" && r.theme !== "dark" && r.theme !== "light") throw new InvalidPayload("theme: system, dark or light");
      p.theme = r.theme;
    }
    if (r.appIcon !== undefined) {
      if (r.appIcon !== "light" && r.appIcon !== "dark" && r.appIcon !== "auto") throw new InvalidPayload("appIcon: light, dark or auto");
      p.appIcon = r.appIcon;
    }
    if (r.notifications !== undefined) {
      const n = record(r.notifications, "notifications");
      only(n, "notifications", ["sound", "quietWhenViewing", "preview", "badge", "mutedUntil", "offerDismissed"]);
      const out: Partial<NotificationPrefs> = {};
      if (n.sound !== undefined) {
        if (n.sound !== "silent" && n.sound !== "subtle") throw new InvalidPayload("notifications.sound: silent or subtle");
        out.sound = n.sound;
      }
      for (const k of ["quietWhenViewing", "preview", "badge", "offerDismissed"] as const) {
        if (n[k] === undefined) continue;
        if (typeof n[k] !== "boolean") throw new InvalidPayload(`notifications.${k}: a boolean`);
        out[k] = n[k] as boolean;
      }
      if (n.mutedUntil !== undefined) {
        if (n.mutedUntil !== null && (typeof n.mutedUntil !== "number" || !Number.isSafeInteger(n.mutedUntil) || n.mutedUntil <= 0))
          throw new InvalidPayload("notifications.mutedUntil: epoch milliseconds or null");
        out.mutedUntil = n.mutedUntil as number | null;
      }
      p.notifications = out;
    }
    if (r.rc !== undefined) {
      const rc = record(r.rc, "rc");
      only(rc, "rc", ["enabled", "allowedBots", "mutedBots", "screenshotAllowedBots"]);
      const out: Partial<RcSettings> = {};
      if (rc.enabled !== undefined) {
        if (typeof rc.enabled !== "boolean") throw new InvalidPayload("rc.enabled: a boolean");
        out.enabled = rc.enabled;
      }
      for (const k of ["allowedBots", "mutedBots", "screenshotAllowedBots"] as const) {
        if (rc[k] === undefined) continue;
        if (!Array.isArray(rc[k]) || rc[k].length > 200) throw new InvalidPayload(`rc.${k}: at most 200 bot names`);
        const seen = new Set<string>();
        for (const item of rc[k]) {
          if (typeof item !== "string" || botNameProblem(item)) throw new InvalidPayload(`rc.${k}: valid bot names`);
          seen.add(item);
        }
        out[k] = [...seen].sort();
      }
      p.rc = out;
    }
    return [p] as const;
  },
  leave(v: unknown) {
    if (v === undefined) return [{} as NodeLeave] as const;
    const r = record(v, "options");
    only(r, "options", ["removeNode"]);
    if (r.removeNode !== undefined && typeof r.removeNode !== "boolean") throw new InvalidPayload("removeNode: a boolean");
    return [{ removeNode: r.removeNode === true } as NodeLeave] as const;
  },
  part(id: unknown, part: unknown, what?: unknown) {
    if (part !== "server" && part !== "node") throw new InvalidPayload("part: server or node");
    if (what !== undefined && what !== "log") throw new InvalidPayload("what: log");
    return [profileId(id), part, what] as const;
  },
};
