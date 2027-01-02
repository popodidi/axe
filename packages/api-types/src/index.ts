/**
 * Shared wire types and defensive decoders for the axe server API (protocol 2).
 * Type-only imports from the generated Rust bindings (`web/lib/api.ts`) keep
 * Desktop, data-hub, and the web portal in step without pulling in portal code.
 * Fields a server at protocol 2 adds are declared optional so older bindings
 * still type-check.
 */
import type {
  BotChannel,
  BotDetail,
  BotRun as WireBotRun,
  Chat as WireChat,
  ChatMessage as WireMessage,
  DepRef as WireDepRef,
  Deps as WireDeps,
  Event as WireEvent,
  FacetStatus as WireFacetStatus,
  Goal as WireGoal,
  Member as WireMember,
  NodeSample as WireNodeSample,
  NodeSeries as WireNodeSeries,
  Pin as WirePin,
  PinList as WirePinList,
  PinSize as WirePinSize,
  Run as WireRun,
  SearchFacet as WireSearchFacet,
  SearchItem as WireSearchItem,
  SearchKind as WireSearchKind,
  SearchResponse as WireSearchResponse,
  ServerVersion as WireVersion,
  Service as WireService,
  Task as WireTask,
  TaskSummary as WireTaskSummary,
  Tunnel as WireTunnel,
  TunnelRequest as WireTunnelRequest,
} from "../../../web/lib/api";

// The management views and writes, as the server's Rust types say them.
export type {
  BotArchiveChange,
  BotChannel,
  BotDetail,
  BotEdit,
  ChatFound,
  GoalEvent,
  NewRule,
  NodeDetail,
  NodeJoinCode,
  NodeKey,
  NodeLogs,
  NodeMigration,
  NodeRemoval,
  PairingCode,
  Rule,
  RuleMatch,
  RuleUse,
  WakeHold,
} from "../../../web/lib/api";

/** One bot with its channels (`GET /api/bots/<name>` and `/channels`). */
export type BotView = { bot: BotDetail; channels: BotChannel[] };

/** Result envelope used across transport and IPC boundaries (keeps HTTP status). */
export type Result<T> = { ok: true; value: T } | { ok: false; status: number; error: string };

/** Patch body for `PATCH /api/chats/<chat>/messages/<msg>`. */
export type MessageEditBody = { text: string } | { react: string } | { delete: true };

/** Patch body for `PATCH /api/chats/<chat>`. */
export type ChatEditBody = { title?: string; bot_wake?: string; archived?: boolean };

export type Member = WireMember;

export type ChatThreadSummary = {
  total: number;
  unread: number;
  working: number;
};

export type Chat = Omit<WireChat, "kind" | "parent_chat_id" | "root_message_id" | "thread_summary"> & {
  /** `direct` or `thread`; `group` only on legacy rows. */
  kind: string;
  parent_chat_id?: number | null;
  root_message_id?: number | null;
  /** Derived for `direct` chats: non-archived, non-empty child thread rollup. */
  thread_summary?: ChatThreadSummary | null;
};

/** Optional server-side chat kind filter for `GET /api/chats?kind=`. */
export type ChatSearchKind = "direct" | "thread";

/** One page of `GET /api/chats?q=&kind=&parent_chat_id=&archived=&cursor=&limit=`:
 * by last activity, newest first; `next` is the following page's cursor (null on the last). */
export type ChatPage = { chats: Chat[]; next: string | null };
export type ChatQuery = {
  q?: string;
  kind?: ChatSearchKind;
  parent_chat_id?: number;
  archived?: boolean;
  cursor?: string;
  limit?: number;
};
/** The largest page the server serves. */
export const CHAT_PAGE_MAX = 200;

export type ThreadSummary = {
  chat_id: number;
  reply_count: number;
  last_at: string | null;
  unread: number;
};

export type ChatMessage = Omit<WireMessage, "thread"> & {
  thread?: ThreadSummary | null;
};

/** Atomic result of `POST /api/chats/{id}/threads`: root message + created thread. */
export type ThreadStartResult = {
  message: ChatMessage;
  thread: Chat;
};

export type ServerVersion = Omit<WireVersion, "capabilities" | "max_blob_bytes"> & {
  capabilities?: string[];
  max_blob_bytes?: number;
};

/**
 * A bot as `GET /api/bots` lists it (`bot::summary`): metadata only, read
 * defensively (`botsFrom`). `state` is `active` or `paused`.
 */
export type BotSummary = {
  name: string;
  agent: string;
  state: string;
  archived: boolean;
  live_run: number | null;
  /** Its owner-approved nodes in order (`node:<id>`, v60); absent from older servers. */
  allowed_nodes?: string[];
  /** Paused by the server after failed runs. */
  attention?: true;
  /** Wakes not yet delivered; `next_wake`: when the first is due. */
  queued?: number;
  next_wake?: string;
  /** Its wakes wait for a runtime: `until` null is no known end. */
  wake_hold?: { until: string | null; why: string };
  archived_at?: string;
};

/** The well-formed bots of a `GET /api/bots` reply. */
export function botsFrom(v: unknown): BotSummary[] {
  if (!Array.isArray(v)) return [];
  const out: BotSummary[] = [];
  for (const b of v) {
    if (typeof b !== "object" || b === null || typeof (b as { name?: unknown }).name !== "string") continue;
    const r = b as Record<string, unknown>;
    out.push({
      name: r.name as string,
      agent: typeof r.agent === "string" ? r.agent : "",
      state: typeof r.state === "string" ? r.state : "",
      archived: r.archived === true,
      live_run: typeof r.live_run === "number" ? r.live_run : null,
      ...(Array.isArray(r.allowed_nodes)
        ? { allowed_nodes: r.allowed_nodes.filter((x): x is string => typeof x === "string") }
        : {}),
      ...(r.attention === true ? { attention: true as const } : {}),
      ...(typeof r.queued === "number" && r.queued > 0 ? { queued: r.queued } : {}),
      ...(typeof r.next_wake === "string" ? { next_wake: r.next_wake } : {}),
      ...(isObject(r.wake_hold) && typeof r.wake_hold.why === "string"
        ? { wake_hold: { until: typeof r.wake_hold.until === "string" ? r.wake_hold.until : null, why: r.wake_hold.why } }
        : {}),
      ...(typeof r.archived_at === "string" ? { archived_at: r.archived_at } : {}),
    });
  }
  return out;
}

/** Bot names the server takes (`bot::check_name`): 1–40 of a-z, 0-9 and `-`, not starting with `-`. */
export function botNameProblem(name: string): string | null {
  if (!name) return "Give the bot a name.";
  if (name.length > 40) return "At most 40 characters.";
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) return "Lowercase letters, digits and -, not starting with -.";
  return null;
}

/** Thread title validation matching core `messaging::check_title`: one line, 1–200 chars after trim. */
export function threadTitleProblem(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return "Title cannot be empty.";
  if (/[\r\n]/.test(trimmed)) return "Title must be a single line.";
  if ([...trimmed].length > 200) return "Title must be at most 200 characters.";
  return null;
}

/** A new bot as `POST /api/bots` takes it (`bot::NewBot`): its name, the
 * runtime it runs on (`agent`), an optional role (`identity`) and the node
 * it lives on (`node`); without one the server places it, which it refuses
 * with several nodes. */
export type NewBot = { name: string; agent: string; identity: string; node?: string };

/** The longest role a form for a new bot takes: one calm line, with room to spare. */
export const ROLE_CAP = 2000;

/** A blob already uploaded, as a message carries it. */
export type Attachment = {
  sha256: string;
  name: string;
  mime?: string | null;
  size?: number | null;
};

/** A message's flags, read defensively (every field optional). */
export type MessageFlags = {
  buttons?: [string, string][];
  reactions?: Record<string, string>;
  edited_at?: string;
  deleted?: boolean;
  transcript?: { text?: string; error?: string; lang?: string };
  hop_capped?: boolean;
  throttled?: string;
  /** A button press (`kind: "button"`, messaging.rs `press`): the message and button it pressed. */
  press?: { message: number; data: string; label?: string };
  /** A sealed form's card (`axe form ask --channel chat`): the server keeps `state` current. */
  form?: FormCard;
  retro?: RetroCard;
  /** The bot run that posted it (`BotRun.id`): absent from older servers, on messages from people, and for a reader who may not read runs. */
  run?: number;
  /** The key its sender's client gave it, so a retry is not a second message. */
  idempotency_key?: string;
};

export type RetroItem = { ask: string; line: string; detail?: string; rec?: string; why?: string };
export type RetroCard = {
  items: RetroItem[];
  every: number;
  page: number;
  page_size: number;
  more: number;
  ratings: Record<string, string>;
  dismissed?: boolean;
};

/** The sealed form a chat message carries (`flags.form`, `form::Form::card`). */
export type FormCard = { id: string; link: string; purpose: string; expires: string; state: string };

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export function flagsOf(m: Pick<ChatMessage, "flags">): MessageFlags {
  const f = isObject(m.flags) ? m.flags : {};
  const out: MessageFlags = {};
  if (Array.isArray(f.buttons))
    out.buttons = f.buttons.filter(
      (b): b is [string, string] =>
        Array.isArray(b) && typeof b[0] === "string" && typeof b[1] === "string",
    );
  if (isObject(f.reactions))
    out.reactions = Object.fromEntries(
      Object.entries(f.reactions).filter((e): e is [string, string] => typeof e[1] === "string"),
    );
  if (typeof f.edited_at === "string") out.edited_at = f.edited_at;
  if (f.deleted === true) out.deleted = true;
  if (isObject(f.transcript)) {
    const t = f.transcript;
    out.transcript = {
      text: typeof t.text === "string" ? t.text : undefined,
      error: typeof t.error === "string" ? t.error : undefined,
      lang: typeof t.lang === "string" ? t.lang : undefined,
    };
  }
  if (f.hop_capped === true) out.hop_capped = true;
  if (typeof f.throttled === "string") out.throttled = f.throttled;
  if (typeof f.run === "number" && Number.isSafeInteger(f.run) && f.run > 0) out.run = f.run;
  if (typeof f.idempotency_key === "string") out.idempotency_key = f.idempotency_key;
  if (isObject(f.press) && typeof f.press.message === "number" && typeof f.press.data === "string")
    out.press = {
      message: f.press.message,
      data: f.press.data,
      ...(typeof f.press.label === "string" ? { label: f.press.label } : {}),
    };
  // Leave incomplete or unknown cards as their readable message text.
  const r = f.retro;
  if (isObject(r) && Array.isArray(r.items) && r.items.length &&
      r.items.every((i) => isObject(i) && typeof i.ask === "string" && typeof i.line === "string" &&
        [i.detail, i.rec, i.why].every((v) => v === undefined || typeof v === "string")) &&
      typeof r.page === "number" && Number.isInteger(r.page) && r.page >= 0 &&
      typeof r.page_size === "number" && Number.isInteger(r.page_size) && r.page_size > 0 &&
      r.page * r.page_size < r.items.length && typeof r.every === "number" && typeof r.more === "number" &&
      isObject(r.ratings) && Object.values(r.ratings).every((v) => typeof v === "string")) {
    out.retro = r as RetroCard;
  }
  if (isObject(f.form)) {
    const c = f.form;
    if (typeof c.id === "string" && /^[0-9a-f]{32}$/.test(c.id) && typeof c.link === "string")
      out.form = {
        id: c.id,
        link: c.link,
        purpose: typeof c.purpose === "string" ? c.purpose : "",
        expires: typeof c.expires === "string" ? c.expires : "",
        state: typeof c.state === "string" ? c.state : "open",
      };
  }
  return out;
}

export function attachmentsOf(m: Pick<ChatMessage, "attachments">): Attachment[] {
  if (!Array.isArray(m.attachments)) return [];
  return m.attachments.filter(
    (a): a is Attachment =>
      isObject(a) && typeof a.sha256 === "string" && /^[0-9a-f]{64}$/.test(a.sha256) && typeof a.name === "string",
  );
}

/** A message's typed refs (`task:42`): stored as `{kind, id}` or as strings. */
export function refsOf(m: Pick<ChatMessage, "refs">): string[] {
  if (!Array.isArray(m.refs)) return [];
  const out: string[] = [];
  for (const r of m.refs) {
    if (typeof r === "string") out.push(r);
    else if (isObject(r) && typeof r.kind === "string" && (typeof r.id === "string" || typeof r.id === "number"))
      out.push(`${r.kind}:${r.id}`);
  }
  return out;
}

/** One `GET /api/refs?ids=` entry (crates/axe-core/src/refs.rs `resolve`):
 * `ref`, `found`, and its kind's fields. Main drops the server's `url`: a
 * ref opens through `openPortal` (a blob only by a fresh signed link). */
export type ResolvedRef = { ref: string; kind?: string; id?: string; found: boolean; error?: string; [field: string]: unknown };

/** Refs one `resolveRefs` call takes at most (the server's RESOLVE_CAP). */
export const RESOLVE_CAP = 100;

/** Well-formed `/api/refs` entries, without their links. */
export function resolvedFrom(v: unknown): ResolvedRef[] {
  const list = isObject(v) && Array.isArray(v.refs) ? v.refs : [];
  return list
    .filter((r): r is Record<string, unknown> => isObject(r) && typeof r.ref === "string" && typeof r.found === "boolean")
    .map(({ url: _url, ...r }) => r as ResolvedRef);
}

export const OWNER = "owner";

/** A bot-to-bot chat: a `direct` chat the owner reads but is not in. */
export function isReadOnly(chat: Pick<Chat, "kind" | "members">, principal = OWNER): boolean {
  return !chat.members.some((m) => m.principal === principal);
}

export const isThread = (chat: Pick<Chat, "kind">) => chat.kind === "thread";

/** The bot members of a chat, by name. */
export const botsOf = (chat: Pick<Chat, "members">) =>
  chat.members.map((m) => m.principal).filter((p) => p.startsWith("bot:")).map((p) => p.slice(4));

/** The bot a chat is renamed by: a chat with one bot has its name, and only a member renames it. */
export const renameableBot = (chat: Pick<Chat, "kind" | "members">, principal = OWNER): string | null => {
  const [bot, ...more] = botsOf(chat);
  return bot !== undefined && !more.length && !isReadOnly(chat, principal) ? bot : null;
};

/** The owner's primary chat with `bot`, if one is listed. */
export const chatWith = (chats: Chat[], bot: string, principal = OWNER) =>
  chats.find((c) => c.kind === "direct" && !c.archived_at && !isReadOnly(c, principal) && botsOf(c).includes(bot)) ?? null;

/** Unarchived bots the owner has no primary chat with yet (State d, ⌘K). */
export const unchatted = (bots: BotSummary[], chats: Chat[], principal = OWNER) =>
  bots.filter((b) => !b.archived && !chatWith(chats, b.name, principal));

/** A voice note: Opus in WebM or Ogg (what push-to-talk records). */
export function isVoice(a: Attachment): boolean {
  const mime = (a.mime ?? "").toLowerCase();
  return (mime.startsWith("audio/webm") || mime.startsWith("audio/ogg")) && (mime.includes("opus") || /^voice/i.test(a.name));
}

// ---- onboarding: nodes, runtimes and their logins ------------------------

/** An enrolled node as `GET /api/nodes` lists it (the fields Desktop reads). */
/** `host`: its host name from its last register, when the server holds one. */
export type NodeSummary = {
  name: string;
  state: string;
  connected: boolean;
  host?: string;
  /** It is the computer that asked. */
  here?: true;
  /** Whether it takes a shell; null: it is too old to say. Absent from a server without node shells. */
  shell?: boolean | null;
};

/** The well-formed, not removed nodes of a `GET /api/nodes` reply. */
/** `machineId`: the asking computer's (`node_identity.rs` `machine_id`). */
export function nodesFrom(v: unknown, machineId: string | null = null): NodeSummary[] {
  if (!Array.isArray(v)) return [];
  const out: NodeSummary[] = [];
  for (const n of v) {
    if (!isObject(n) || typeof n.name !== "string") continue;
    const state = typeof n.state === "string" ? n.state : "";
    if (state === "removed") continue;
    const { sessions } = n;
    out.push({
      name: n.name,
      state,
      connected: n.connected === true,
      ...(typeof n.host === "string" && n.host ? { host: n.host } : {}),
      ...(machineId && n.machine_id === machineId ? { here: true as const } : {}),
      ...(sessions === undefined ? {} : { shell: isObject(sessions) ? sessions.shell === true : null }),
    });
  }
  return out;
}

/** A login method `POST /api/runtimes/<name>/login` takes (`{method, label}`). */
export type LoginMethod = { method: string; label: string };
/** A provider whose API key a runtime takes (`"method": "api_key", "provider": id`). */
export type LoginProvider = { id: string; label: string; custom: boolean; console?: string };

/** One runtime as the node reports it (`GET /api/runtimes` `runtimes[]`). */
export type RuntimeReport = {
  display_name?: string;
  name: string;
  harness: string;
  state: string;
  pending: boolean;
  healthy: boolean | null;
  never_logged_in: boolean;
  last_failure: { class: string; message: string; at: number } | null;
  logins: LoginMethod[];
  login_providers: LoginProvider[];
  /** Its latest quota report (`runtime::quota_from_log`, `codex_quota`, `quota_from_agy_usage`); `null` when none. */
  quota: RuntimeQuota | null;
  model_limits?: ModelLimit[];
  /** Runs it has live now. */
  in_use: number;
  /** While unhealthy: when it is expected back (Unix seconds); `null` when unknown or healthy. */
  until: number | null;
  /** `window`, `spend` or `none`; absent from nodes older than the meter. */
  meter?: string;
  out_of_credit?: boolean;
  /** What it cost in the last 7 days, in dollars. */
  spend_7d?: number;
  /** The providers it holds a key for. */
  providers?: { id: string; state: string }[];
  /** Why its CLI is not installed. */
  install?: string;
  /** Who runs on it: `primary of a, b`, `backup of c`, `fallback of d`, `tasks`; absent from a server that does not say. */
  uses?: string[];
  /** It uses the CLI's own login on the machine, which outlives it. */
  default_login?: boolean;
};

/**
 * One quota window, the one the node keeps per runtime (Claude Code: the last
 * reported; Codex and Antigravity: the most used of their 5-hour and weekly).
 */
export type RuntimeQuota = {
  /** `five_hour`, `seven_day`, else `<n>_day` or `<n>_minute`. */
  window: string | null;
  /** Share used, 0-1. */
  utilization: number | null;
  /** When the window resets (Unix seconds). */
  resets_at: number | null;
  /** `allowed`, `allowed_warning` or `rejected` (held until `resets_at`). */
  status: string | null;
  /** The model group whose window it is (Antigravity: `Gemini Models`). */
  group: string | null;
};

export type ModelLimit = {
  model: string;
  utilization: number | null;
  resets_at: number | null;
  held: boolean;
};

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const str = (v: unknown) => (typeof v === "string" ? v : null);

function quotaFrom(v: unknown): RuntimeQuota | null {
  if (!isObject(v)) return null;
  return { window: str(v.window), utilization: num(v.utilization), resets_at: num(v.resets_at), status: str(v.status), group: str(v.group) };
}

export type Harness = { harness: string; display: string };

/** `GET /api/runtimes`, read defensively (`runtimesFrom`). */
export type RuntimesView = {
  runtimes: RuntimeReport[];
  harnesses: Harness[];
  /** Harnesses whose CLI the node lacks: Add needs an install first. */
  not_installed: string[];
  /** CLI installs by harness: `state` is `ready`, `installing` or `missing`. */
  /** `percent`: how much of a running download is here, when its size is known. */
  clis: Record<string, { state: string; error: string | null; percent?: number; version?: string }>;
  /** Why the last sign-in of a runtime name failed its check, also of a
   * runtime that was removed with it (none from a node before v0.18). */
  failed_logins: Record<string, { message: string; at: number }>;
  /** False: the node takes no runtime changes. */
  managed?: boolean;
  /** The report is an old one (`report_age_seconds`): the node is not connected. */
  stale?: boolean;
  report_age_seconds?: number;
  can_set_display_name?: boolean;
  /** The node's form key: sealed forms are encrypted to it. */
  key?: { fingerprint: string };
};

const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

export function runtimesFrom(v: unknown): RuntimesView {
  const r = isObject(v) ? v : {};
  const runtimes: RuntimeReport[] = [];
  for (const x of Array.isArray(r.runtimes) ? r.runtimes : []) {
    if (!isObject(x) || typeof x.name !== "string") continue;
    const f = isObject(x.last_failure) ? x.last_failure : null;
    runtimes.push({
      name: x.name,
      ...(typeof x.display_name === "string" && x.display_name.trim() ? { display_name: x.display_name } : {}),
      harness: typeof x.harness === "string" ? x.harness : "",
      state: typeof x.state === "string" ? x.state : "",
      pending: x.pending === true,
      healthy: typeof x.healthy === "boolean" ? x.healthy : null,
      never_logged_in: x.never_logged_in === true,
      last_failure:
        f && typeof f.at === "number"
          ? { class: typeof f.class === "string" ? f.class : "", message: typeof f.message === "string" ? f.message : "", at: f.at }
          : null,
      logins: (Array.isArray(x.logins) ? x.logins : [])
        .filter((m): m is Record<string, unknown> => isObject(m) && typeof m.method === "string")
        .map((m) => ({ method: m.method as string, label: typeof m.label === "string" ? m.label : (m.method as string) })),
      login_providers: (Array.isArray(x.login_providers) ? x.login_providers : [])
        .filter((p): p is Record<string, unknown> => isObject(p) && typeof p.id === "string")
        .map((p) => ({ id: p.id as string, label: typeof p.label === "string" ? p.label : (p.id as string), custom: p.custom === true, ...(typeof p.console === "string" ? { console: p.console } : {}) })),
      quota: quotaFrom(x.quota),
      ...(Array.isArray(x.model_limits) && {
        model_limits: x.model_limits.flatMap((l): ModelLimit[] =>
          isObject(l) && typeof l.model === "string"
            ? [{ model: l.model, utilization: num(l.utilization), resets_at: num(l.resets_at), held: l.held === true }]
            : [],
        ),
      }),
      in_use: typeof x.in_use === "number" && Number.isSafeInteger(x.in_use) && x.in_use > 0 ? x.in_use : 0,
      until: num(x.until),
      ...(typeof x.meter === "string" ? { meter: x.meter } : {}),
      ...(typeof x.out_of_credit === "boolean" ? { out_of_credit: x.out_of_credit } : {}),
      ...(num(x.spend_7d) !== null ? { spend_7d: x.spend_7d as number } : {}),
      ...(Array.isArray(x.providers)
        ? { providers: x.providers.flatMap((p) => (isObject(p) && typeof p.id === "string" ? [{ id: p.id, state: typeof p.state === "string" ? p.state : "" }] : [])) }
        : {}),
      ...(typeof x.install === "string" ? { install: x.install } : {}),
      ...(Array.isArray(x.uses) ? { uses: strs(x.uses) } : {}),
      ...(x.default_login === true ? { default_login: true } : {}),
    });
  }
  const harnesses = (Array.isArray(r.harnesses) ? r.harnesses : [])
    .filter((h): h is Record<string, unknown> => isObject(h) && typeof h.harness === "string")
    .map((h) => ({ harness: h.harness as string, display: typeof h.display === "string" ? h.display : (h.harness as string) }));
  const clis: RuntimesView["clis"] = {};
  if (isObject(r.clis))
    for (const [k, c] of Object.entries(r.clis))
      if (isObject(c) && typeof c.state === "string") {
        const last = isObject(c.last) ? c.last : {};
        clis[k] = { state: c.state, error: typeof last.error === "string" ? last.error : null, ...(typeof c.percent === "number" ? { percent: c.percent } : {}), ...(typeof c.version === "string" && c.version ? { version: c.version } : {}) };
      }
  const failed_logins: RuntimesView["failed_logins"] = {};
  if (isObject(r.failed_logins))
    for (const [k, f] of Object.entries(r.failed_logins))
      if (isObject(f) && typeof f.at === "number") failed_logins[k] = { message: typeof f.message === "string" ? f.message : "", at: f.at };
  return {
    runtimes,
    harnesses,
    not_installed: strs(r.not_installed),
    clis,
    failed_logins,
    ...(typeof r.managed === "boolean" ? { managed: r.managed } : {}),
    ...(typeof r.stale === "boolean" ? { stale: r.stale } : {}),
    ...(num(r.report_age_seconds) !== null ? { report_age_seconds: r.report_age_seconds as number } : {}),
    ...(typeof r.can_set_display_name === "boolean" ? { can_set_display_name: r.can_set_display_name } : {}),
    ...(isObject(r.key) && typeof r.key.fingerprint === "string" ? { key: { fingerprint: r.key.fingerprint } } : {}),
  };
}

/** A runtime that can run work now (as the server's own check reads it). */
export const runtimeReady = (r: RuntimeReport) => !r.pending && (r.healthy ?? r.state === "ok");

/** A started web login (`POST /api/runtimes/<name>/login`, `"via": "web"`). */
export type WebLogin = {
  runtime: string;
  /** The sealed form the reply goes to: `link` carries the node-signed spec. */
  form: { form: string; link: string; expires?: string } | null;
  /** A device sign-in: the provider's page and, for a device code, the code. */
  device: { url: string | null; code: string | null; output: string } | null;
};

export function webLoginFrom(v: unknown): WebLogin | null {
  if (!isObject(v) || typeof v.runtime !== "string") return null;
  const f = isObject(v.form) && typeof v.form.form === "string" && typeof v.form.link === "string" ? v.form : null;
  const d = isObject(v.device) ? v.device : null;
  return {
    runtime: v.runtime,
    form: f ? { form: f.form as string, link: f.link as string, expires: typeof f.expires === "string" ? f.expires : undefined } : null,
    device: d
      ? {
          url: typeof d.url === "string" && d.url ? d.url : null,
          code: typeof d.code === "string" && d.code ? d.code : null,
          output: typeof d.output === "string" ? d.output : "",
        }
      : null,
  };
}

/** A submitted form (`POST /api/forms/<id>/submit`): its state and any delivery error. */
export type FormSubmitted = { state: string; error: string | null };

/** A form's state as `GET /api/forms/<id>` shows it; `null` when the server no longer holds it (404). */
export type FormState = FormSubmitted | null;

/**
 * Sealed form links pasted in a message's text (the page's `…#f=<token>`
 * links, before `--channel chat`): each whole URL, for a card in its place.
 */
export function formLinksIn(text: string): string[] {
  return [...text.matchAll(/https?:\/\/[^\s<>()]+#f=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g)].map((m) => m[0]);
}

/** One notification of the owner's log (`GET /api/notifications`, the
 * chat socket's `notification` frame). `data` holds what opens its source:
 * `chat_id`, `message_id`, `parent_chat_id` for a chat message, `task_id` for a task. */
export type AxeNotification = {
  id: number;
  principal?: string;
  /** `task.escalated`, `service.failed`, `routine.failed`, `chat.message`, `chat.mention`, ... */
  kind: string;
  origin_channel: string;
  /** `task:12`, `service:feed`, `routine:3`, `chat:<chat>:<message>`. */
  source_ref: string;
  title: string;
  body: string;
  severity: string;
  data: Record<string, unknown>;
  created_at: string;
  read_at?: string | null;
};

/** Where the owner's notification log stands. */
export type NotifCursor = { last: number; read_seq: number; unread: number };

/** One subscription of a principal (`GET /api/subscriptions`). The owner's
 * notify on `wake` (empty: muted). */
export type Subscription = {
  principal?: string;
  target_kind: string;
  target_id: string;
  wake: string[];
};

/** A delivery subscriber (`GET /api/notification-sinks`). */
export type NotificationSink = {
  sink: "desktop" | "telegram";
  enabled: boolean;
  config: { bot?: string; delay_seconds?: number; server_notices?: "desktop" | "telegram" | "both" };
};

/** Speech-to-text model status (shared between local Mac STT and node STT). */
export type SttStatus = "not_installed" | "downloading" | "installed" | "error";

export type SttModel = {
  id: string;
  label: string;
  /** One line on the tradeoff. */
  blurb: string;
  /** What it runs on (`metal`, `cpu`, `neural-engine`), when the machine says. */
  accelerator?: string;
  /** Download size in bytes (engine and weights not yet on disk count). */
  sizeBytes: number;
  /** The languages it takes (codes), when reported. */
  languages?: string[];
  status: SttStatus;
  /** While downloading. */
  downloaded?: number;
  total?: number;
  /** After a failed or cancelled download. */
  error?: string;
};

export type SttView = {
  /** The model set (`null`: the default). */
  configured: string | null;
  /** The model in use. */
  active: string;
  default: string;
  /** Whether the node told its models since the server started; absent for this computer's own. */
  reported?: boolean;
  models: SttModel[];
};

/** Shared metadata-only resource search (`GET /api/search`). */
export type SearchKind = WireSearchKind;
export type SearchItem = WireSearchItem;
export type FacetStatus = WireFacetStatus;
export type SearchFacet = WireSearchFacet;
export type SearchResponse = WireSearchResponse;
export type SearchQuery = {
  q?: string;
  kinds?: SearchKind[];
  scope?: string;
  limit?: number;
  cursor?: string;
};

/** Canvas primitive wire types (read-only views via @axe-os/data-hub). */
export type Task = WireTask;
export type TaskSummary = WireTaskSummary;
export type TaskEvent = WireEvent;
export type TaskRun = WireRun;
/** A bot run (`GET /api/bot-runs`). */
export type BotRun = WireBotRun;
/**
 * An ask (`GET /api/asks`): an escalation or a card that asked the owner
 * something, with its category and retro rating. Not in the generated
 * bindings; fields a newer server adds are optional.
 */
export type Ask = {
  id: string;
  /** `escalation` or `card`. */
  kind: string;
  /** `approval`, `decision`, `choice`, `confirm`, `digest`, `access`, `stuck` or `other`. */
  category: string;
  bot: string | null;
  labels: string[];
  task: number | null;
  at: string;
  summary: string;
  /** What the owner was asked: an escalation's `blocked:` line, a card's first line. */
  question: string;
  rating: string | null;
  rated_by: string | null;
  rated_at: string | null;
  accepted?: boolean;
  rec?: string;
  rec_why?: string;
  rec_by?: string;
  rec_at?: string;
};
/** A service as `GET /api/services` lists it (the full declaration, `env` included). */
export type Service = WireService;
/**
 * A service as canvas views show it (`services.list`): its declaration's
 * shape and state without `env`, `command`, `cwd`, its folder key or its log
 * path, so a read-only view never carries what may hold a secret.
 */
export type ServiceSummary = {
  name: string;
  /** The owning bot; empty when no bot owns it. */
  bot: string;
  /** The owner of a service no bot owns. */
  owner?: string;
  enabled: boolean;
  /** `cron` with a schedule, else `daemon`. */
  kind: "daemon" | "cron";
  /** `<cron> <timezone>` for a scheduled service. */
  schedule?: string;
  restart: string;
  /** The node it runs on. */
  node?: string;
  labels: string[];
  /** Whether it has a tunnel (the address is not carried). */
  tunnel: boolean;
  /** Why its node does not start it yet: another one may still run it. */
  waiting?: string;
  /** The node that is away and may still run it: a move to another one asks first. */
  may_still_run?: string;
  status: {
    state: string;
    started_at?: string;
    restarts: number;
    failures: number;
    last_exit?: string;
    next_start_at?: string;
    crash_loop_since?: string;
    error?: string;
    finished_at?: string;
    next_run_at?: string;
    /** The node that last reported it. */
    dispatcher?: string;
    reported_at?: string;
  };
  created_at: string;
  updated_at: string;
};
/** A service log tail (`GET /api/services/<name>/logs`): its text, or why the node could not give it. */
export type ServiceLog = { text: string | null; unavailable: string | null };
/** A goal (`GET /api/goals`): intent, state, bots and this week's budget. */
export type Goal = WireGoal;
/**
 * A routine (`GET /api/routines`) as canvas views show it: its schedule,
 * the title, owner and labels of the tasks it creates, and when it fires
 * next. The task spec (`detail`) and `pre_check` command are not carried.
 */
export type RoutineSummary = {
  id: number;
  name: string;
  cron: string;
  timezone: string;
  title: string;
  owner?: string;
  labels: string[];
  repos?: string[];
  agent?: string;
  model?: string;
  enabled: boolean;
  archived: boolean;
  /** Next firing, epoch seconds. */
  next_at: number;
  /** The task its latest firing created. */
  latest_task: number | null;
  created_at: string;
  updated_at: string;
};
/** One firing of a routine (`GET /api/routines/:id/tasks`), without the task snapshot. */
export type RoutineRun = {
  id: number;
  task_id: number;
  /** Scheduled epoch seconds, if any. */
  scheduled_at: number | null;
  created_at: string;
  /** State of the task created by this firing (`done`, `escalated`, `in_progress`, ...). */
  state: string;
  /** Title of the task created by this firing. */
  title: string;
};
/** A node's telemetry series (`GET /api/node/metrics`). */
export type NodeSeries = WireNodeSeries;
/** One node sample: CPU, memory, disk, load and the runs on it. */
export type NodeSample = WireNodeSample;
export type RunLogLine = {
  start: number;
  end: number;
  text: string;
  fragment: boolean;
  at?: number;
};
export type RunLogPage = {
  generation: string;
  start: number;
  end: number;
  size: number;
  lines: RunLogLine[];
};
export type RunLogQuery = {
  after?: number;
  before?: number;
  generation?: string;
};
export type RunLogReply = {
  /** A `BotRun` from `/api/bot-runs/<id>/log`. */
  run: TaskRun | BotRun;
  page?: RunLogPage;
  unavailable?: string;
  retryable?: boolean;
  pruned?: boolean;
  log_complete?: boolean;
};
export type RunFile = {
  text?: string;
  truncated?: boolean;
  bytes?: number;
  unavailable?: string;
};
export type RunModelUsage = {
  model: string;
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  cost: number;
};
export type RunMeta = {
  run?: Record<string, unknown>;
  task?: {
    id: number;
    title: string;
    state: string;
    status?: string;
    owner?: string | null;
    labels?: string[];
    repos?: string[] | null;
  };
  bot?: {
    name: string;
    state: string;
    agent: string;
    labels?: string[];
    repos?: string[] | null;
  };
  start?: Record<string, unknown> | null;
  end?: Record<string, unknown> | null;
  outcome?: { from?: string; to?: string; note?: string; at?: string } | null;
  task_state?: string | null;
  wakes?: Record<string, number>;
  usage?: {
    status: string;
    reason?: string | null;
    turns?: number | null;
    context_tokens?: number | null;
    models: RunModelUsage[];
  } | null;
  files?: {
    prompt?: RunFile;
    system_prompt?: RunFile;
    first_line?: string | null;
    times?: boolean;
    unavailable?: string;
  };
};
export type Deps = WireDeps;
export type DepRef = WireDepRef;
export type Tunnel = WireTunnel;
export type TunnelRequest = WireTunnelRequest;
export type TunnelDetail = Tunnel & { requests?: TunnelRequest[] };

/** A widget or doc pinned above the chats. */
export type Pin = WirePin;
export type PinSize = WirePinSize;
/** `GET /api/pins`, and what every change of it answers. */
export type PinList = WirePinList;
/** Body of `POST /api/pins`: small and last unless it says otherwise. */
export type PinAddBody = { item: string; size?: PinSize; before?: string | null };
/** Body of `PATCH /api/pins/<item>`: `before: null` moves the pin to the end. */
export type PinSetBody = { size?: PinSize; before?: string | null };

export type DocFileEntry = { path: string; content: string };
export type DocBody = {
  path: string;
  version: string;
  kind: string;
  content?: string;
  content_type?: string;
  files?: DocFileEntry[];
  size?: number;
  updated_at?: string;
};

/** One doc in a `GET /api/docs?prefix=` listing. */
export type DocEntry = {
  path: string;
  size: number;
  version: string;
  updated_at: string;
};

export type DocVersion = {
  version: string;
  at: string;
  author?: string;
  message?: string;
};

export type CommentSection = { id: string; text: string };
export type CommentAnchor = {
  quote?: string;
  prefix?: string;
  suffix?: string;
  block?: number;
  section?: CommentSection;
};
export type CommentKind = "line" | "section" | "general";
export type CommentState = "open" | "resolved" | "stale";
export type CommentReply = {
  id: number;
  kind: "reply" | "resolve" | "reopen" | "stale" | "unstale" | string;
  author: string;
  body: string;
  created_at: string;
};
export type CommentPlacement = {
  status: "anchored" | "changed" | "stale";
  version: string;
  section?: CommentSection;
};
export type DocComment = {
  id: number;
  path: string;
  version: string;
  kind: CommentKind;
  anchor: CommentAnchor;
  body: string;
  author: string;
  created_at: string;
  state: CommentState;
  updated_at: string;
  replies: CommentReply[];
  placement?: CommentPlacement;
  latest?: CommentPlacement;
};
export type DocCommentList = {
  path?: string;
  version?: string | null;
  latest?: string | null;
  comments: DocComment[];
};

export type DocCommentReply = CommentReply;

export type BlobMeta = {
  sha256: string;
  name?: string;
  content_type?: string;
  size?: number;
  created_at?: string;
  url?: string;
};

export type StatsQuery = {
  since?: string;
  until?: string;
  breakdown?: string;
  stepDays?: number;
  bot?: string;
  /** IANA zone the buckets (and the attention heatmap) are in. */
  tz?: string;
  /** Attention only: adds a day x hour `heatmap` of this many local days (1-90). */
  heatmapDays?: number;
};

export type StatsData = Record<string, unknown>;

/** One notification event inside an Inbox group (`GET /api/inbox` / `GET /api/inbox/events`). */
export type InboxNotification = {
  id: number;
  principal: string;
  kind: string;
  origin_channel: string;
  source_ref: string;
  title: string;
  body: string;
  severity: string;
  data: Record<string, unknown>;
  created_at: string;
  read_at?: string | null;
  read_seq?: number | null;
  archived_at?: string | null;
};

/** One thing with news for the owner (`GET /api/inbox`). */
export type InboxGroup = {
  group: string;
  kind: string;
  name: string;
  new: number;
  failures?: number | null;
  state?: string | null;
  waiting: boolean;
  events: InboxNotification[];
  more: boolean;
};

/** The owner's Inbox (`GET /api/inbox`). */
export type InboxList = {
  count: number;
  groups: InboxGroup[];
  next: number | null;
};

/** One page of events for an Inbox group (`GET /api/inbox/events`). */
export type InboxEvents = {
  group: string;
  events: InboxNotification[];
  next: number | null;
};

/** Body for `POST /api/inbox/read`. */
export type InboxReadBody = { group: string; upto: number } | { all: true; upto: number };

/** Answer from `POST /api/inbox/read`. */
export type InboxReadResult = {
  read: number | number[];
};

/** Body for `POST /api/inbox/archive`. */
export type InboxArchiveBody = { group: string; upto: number };

/** How far archiving a chat moved the owner's read mark (`inbox::Mark`). */
export type InboxMarkMove = { from: number; to: number };

/** Answer from `POST /api/inbox/archive`, and body for `POST /api/inbox/unarchive`. */
export type InboxArchived = {
  group: string;
  archived?: number[] | null;
  read?: number[];
  mark?: InboxMarkMove | null;
};

/** Answer from `POST /api/inbox/unarchive`. */
export type InboxUnarchiveResult = {
  unarchived: number[];
};

/** Body for `POST /api/inbox/unread`. */
export type InboxUnreadBody = { group: string };

/** Answer from `POST /api/inbox/unread`. */
export type InboxUnreadResult = {
  unread: number[];
};
