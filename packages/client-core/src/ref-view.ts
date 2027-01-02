/**
 * What a typed ref (`task:42`, `routine:9`; crates/axe-core/src/refs.rs)
 * shows in a chat: a [`RefView`] built from one `GET /api/refs` entry, or a
 * loading view before it arrives. Pure, so Desktop and the portal render the
 * same words for the same server answer.
 */
import { relTime } from "./text";

/** One `GET /api/refs?ids=` entry: `ref`, `found`, and the kind's fields. */
export type ResolvedRef = {
  ref: string;
  kind?: string;
  id?: string;
  found: boolean;
  error?: string;
  [field: string]: unknown;
};

/** The state dot's colour: Quiet status tones. */
export type RefTone = "info" | "success" | "warning" | "danger" | "muted";

export type RefView = {
  /** `kind:id` as stored. */
  ref: string;
  kind: string;
  id: string;
  status: "loading" | "found" | "missing";
  /** The human name: a task's title, a doc's title, a bot's name. */
  title: string;
  /** The short id beside it (`#42`, `chat:3`); empty when the title is the id. */
  idText: string;
  /** A short state or size after the title (`escalated`, `2 running`, `18 KB`). */
  note: string;
  /** The note's tone, and the dot's when there is one. */
  tone: RefTone | null;
  /** The card's second line and the preview's header. */
  meta: string[];
  /** A one-line description (a doc's, a goal's objective, a chat's last message). */
  description: string;
  /** Labels. */
  tags: string[];
};

const str = (v: unknown) => (typeof v === "string" ? v : "");
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** `1.2 KB`, `3.4 MB`. */
export function byteSize(n: number | null): string {
  if (n === null) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1 << 20) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1 << 20)).toFixed(1)} MB`;
}

const TASK_TONE: Record<string, RefTone> = {
  in_progress: "info",
  escalated: "danger",
  blocked: "warning",
  waiting: "warning",
  done: "success",
  pending: "muted",
};

/** The tone of a task's state, the one its dot has everywhere. */
export const taskTone = (state: string): RefTone => TASK_TONE[state] ?? "muted";

const STATEFUL_REF_KINDS = new Set(["task", "bot", "service", "tunnel", "goal", "routine"]);

/** Kinds whose chip shows a colored state dot instead of a kind glyph when resolved. */
export const isStatefulRefKind = (kind: string): boolean => STATEFUL_REF_KINDS.has(kind);

/** Whether a resolved ref view shows a colored status dot. */
export const hasRefDot = (v: RefView): boolean => v.status === "found" && v.tone !== null && isStatefulRefKind(v.kind);

/** The icon key from `@axe-os/tokens` `refIcons` for a ref view. */
export const refGlyphName = (v: RefView): string =>
  v.status === "missing" ? (v.kind === "chat" ? "lock" : "missing") : v.kind === "doc" && v.meta[0] === "Folder" ? "folder" : v.kind;

/** A few common schedules in words; any other cron stays as written. */
export function schedule(cron: string): string {
  const c = cron.trim().split(/\s+/).join(" ");
  const named: Record<string, string> = {
    "* * * * *": "every minute",
    "0 * * * *": "hourly",
    "0 0 * * *": "daily",
  };
  if (named[c]) return named[c];
  const m = /^(\d{1,2}) (\d{1,2}) \* \* \*$/.exec(c);
  if (m) return `daily ${m[2]!.padStart(2, "0")}:${m[1]!.padStart(2, "0")}`;
  const h = /^(\d{1,2}) \* \* \* \*$/.exec(c);
  if (h) return `hourly :${h[1]!.padStart(2, "0")}`;
  return c;
}

const split = (ref: string) => {
  const i = ref.indexOf(":");
  return i > 0 ? { kind: ref.slice(0, i), id: ref.slice(i + 1) } : { kind: "", id: ref };
};

const short = (sha: string) => (sha.length > 12 ? `${sha.slice(0, 8)}…${sha.slice(-4)}` : sha);
const base = (path: string) => path.split("/").filter(Boolean).pop() ?? path;
const lastMessage = (v: unknown) => {
  if (typeof v === "string") return v;
  if (v && typeof v === "object" && "text" in v) return str((v as { text: unknown }).text);
  return "";
};

/**
 * The view of `ref`: `r` is its `/api/refs` entry (undefined while loading).
 * `now` (epoch ms) words times such as a routine's next run.
 */
export function refView(ref: string, r: ResolvedRef | undefined, now: number = Date.now()): RefView {
  const { kind, id } = split(ref);
  const v: RefView = { ref, kind, id, status: "loading", title: ref, idText: "", note: "", tone: null, meta: [], description: "", tags: [] };
  if (!r) return v;
  if (!r.found) {
    return {
      ...v,
      status: "missing",
      note: kind === "chat" ? "No access" : "Not found",
      tone: "muted",
      description: kind === "chat" ? "Not found, or you don’t have access to this chat" : "Deleted or not found on this server",
    };
  }
  v.status = "found";
  const owner = str(r.owner);
  const labels = Array.isArray(r.labels) ? r.labels.filter((l): l is string => typeof l === "string") : [];
  switch (kind) {
    case "task": {
      const state = str(r.state);
      return {
        ...v,
        title: str(r.title) || ref,
        idText: `#${id}`,
        note: state === "escalated" || state === "blocked" ? state : "",
        tone: taskTone(state),
        meta: [ref, owner].filter(Boolean),
        description: state.replace(/_/g, " "),
        tags: labels,
      };
    }
    case "run": {
      // `task/12` or `bot/34`: task runs and bot runs are numbered separately.
      const [source, n] = id.split("/");
      const live = r.live === true;
      const code = num(r.exit_code);
      const failed = !live && code !== null && code !== 0;
      const task = num(r.task);
      return {
        ...v,
        title: str(r.title) || (source === "bot" ? str(r.bot) : "") || `Run #${n}`,
        idText: `run #${n}`,
        note: live ? "running" : failed ? "failed" : "",
        tone: live ? "info" : failed ? "danger" : "muted",
        meta: [source === "bot" ? str(r.bot) : task !== null ? `#${task}` : "", str(r.agent)].filter(Boolean),
        description: str(r.started_at) ? `Started ${relTime(str(r.started_at), now)}` : "",
      };
    }
    case "doc": {
      if (r.folder === true) {
        const files = num(r.files) ?? 0;
        return { ...v, title: id, note: `${files} ${files === 1 ? "file" : "files"}`, meta: ["Folder", id] };
      }
      const version = str(r.version);
      const vText = version ? `v${version.slice(0, 7)}` : "";
      return {
        ...v,
        title: str(r.title) || base(id),
        note: vText,
        meta: [id, byteSize(num(r.size))].filter(Boolean),
        description: str(r.description),
      };
    }
    case "blob": {
      const size = byteSize(num(r.size));
      return {
        ...v,
        title: str(r.name) || short(id),
        note: size,
        meta: [str(r.content_type), size, short(id)].filter(Boolean),
      };
    }
    case "bot": {
      const runs = num(r.live_runs) ?? 0;
      const state = str(r.state);
      const contexts = num(r.contexts) ?? 0;
      const active = Array.isArray(r.active_contexts) ? r.active_contexts.length : 0;
      const [note, tone]: [string, RefTone] =
        r.archived === true ? ["archived", "muted"] : runs > 0 ? [`${runs} running`, "success"] : state && state !== "active" ? [state, "warning"] : ["idle", "muted"];
      return {
        ...v,
        title: id,
        note,
        tone,
        meta: [ref, state, contexts ? `${contexts} contexts${active ? ` (${active} working)` : ""}` : ""].filter(Boolean),
      };
    }
    case "chat": {
      const members = Array.isArray(r.members) ? r.members.filter((m): m is string => typeof m === "string") : [];
      const names = members.map((m) => (m.startsWith("bot:") ? m.slice(4) : m));
      return {
        ...v,
        title: str(r.title) || names.join(" & ") || ref,
        idText: ref,
        note: r.archived === true ? "archived" : "",
        tone: null,
        meta: [str(r.chat_kind), names.join(", ")].filter(Boolean),
        description: lastMessage(r.last_message),
      };
    }
    case "goal": {
      const state = str(r.state);
      const deadline = str(r.deadline);
      return {
        ...v,
        title: str(r.name) || id,
        note: state,
        tone: state === "active" ? "success" : state === "proposed" ? "info" : "muted",
        meta: [`goal:${num(r.goal_id) ?? id}`, deadline ? `due ${deadline.slice(0, 10)}` : ""].filter(Boolean),
        description: str(r.objective),
      };
    }
    case "routine": {
      const enabled = r.enabled === true && r.archived !== true;
      const next = str(r.next_at);
      return {
        ...v,
        title: str(r.name) || ref,
        idText: `#${id}`,
        note: enabled ? schedule(str(r.schedule)) : r.archived === true ? "archived" : "paused",
        tone: enabled ? "success" : "muted",
        meta: [ref, owner, enabled && next ? `next ${relTime(next, now)}` : ""].filter(Boolean),
        description: str(r.title),
        tags: labels,
      };
    }
    case "service": {
      const state = str(r.state);
      const failed = /fail|crash/.test(state);
      return {
        ...v,
        title: id,
        note: failed ? state : str(r.kind) || state,
        tone: failed ? "danger" : state === "running" ? "success" : "muted",
        meta: [state, str(r.kind), owner].filter(Boolean),
        description: str(r.summary),
      };
    }
    case "widget": {
      const version = str(r.version);
      return {
        ...v,
        title: str(r.title) || id,
        idText: str(r.title) ? ref : "",
        note: version ? `v${version}` : "",
        meta: [ref, version ? `v${version}` : ""].filter(Boolean),
        description: str(r.description),
      };
    }
    case "tunnel": {
      const state = str(r.state);
      const exp = r.expires_at;
      return {
        ...v,
        title: str(r.name) || id,
        idText: `t-${id}`,
        note: state === "open" ? "" : state,
        tone: state === "open" ? "success" : "muted",
        meta: [str(r.address), typeof exp === "string" || typeof exp === "number" ? `expires ${relTime(exp, now)}` : ""].filter(Boolean),
      };
    }
    default:
      return v;
  }
}
