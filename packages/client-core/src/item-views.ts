/**
 * Shared read-only view models for Service, Routine, and Server notice previews.
 * Pure TypeScript with zero platform dependencies — used by Desktop (I-6) and
 * reusable directly by mobile (I-9).
 */
import type { InboxNotification, NodeSummary, RoutineRun, RoutineSummary, ServiceSummary } from "@axe-os/api-types";
import { serviceFailing, serviceState } from "@axe-os/data-hub";
import { withoutHints } from "./node-manage";
import { normalizeRef, REF_KINDS } from "./refs";
import { botName } from "./widget";
import { serviceDetail, serviceNodeLabel, serviceTime, serviceTone, stateWord } from "./widget-services";

export type ItemBadgeTone = "neutral" | "info" | "warning" | "danger";

export type ItemBadge = {
  text: string;
  tone: ItemBadgeTone;
};

export type ServiceWhatHappened = {
  tone: "danger" | "warning" | "neutral";
  heading: string;
  detail: string;
};

export type ServiceEventRow = {
  id: number;
  kind: string;
  title: string;
  body: string;
  createdAt: string;
};

export type ServiceViewModel = {
  found: boolean;
  name: string;
  title: string;
  badge: ItemBadge;
  /** Owning bot name (without `bot:` prefix) for linking to its chat, or null. */
  botName: string | null;
  kindLabel: string | null;
  schedule: string | null;
  nodeLabel: string | null;
  timeText: string;
  restarts: number;
  failures: number;
  lastExit: string | null;
  labels: readonly string[];
  whatHappened: ServiceWhatHappened | null;
  recentEvents: readonly ServiceEventRow[];
};

export type RoutineRunRow = {
  id: number;
  taskId: number;
  title: string;
  state: string;
  createdAt: string;
  scheduledAt: number | null;
};

export type RoutineViewModel = {
  found: boolean;
  routineId: number;
  title: string;
  /** Task template title when distinct from the routine's name. */
  templateTitle: string | null;
  badge: ItemBadge;
  /** Owning bot name (without `bot:` prefix) for linking to its chat, or null. */
  botName: string | null;
  schedule: string;
  nextRunText: string | null;
  labels: readonly string[];
  repos: readonly string[];
  agent: string | null;
  model: string | null;
  /** The task this routine view is about (from its latest firing or inbox event). */
  aboutTaskId: number | null;
  aboutTask: RoutineRunRow | null;
  runs: readonly RoutineRunRow[];
  runsError: string | null;
};

export type NoticeInput = {
  id: number;
  kind?: string;
  source_ref?: string;
  title?: string;
  body?: string;
  severity?: string;
  data?: Record<string, unknown> | null;
  created_at?: string;
};

export type ServerNoticeItem = {
  id: number;
  title: string;
  /** Full notice body text (untruncated). */
  body: string;
  /** Markdown-ready body with bare Axe refs turned into clickable links. */
  markdownBody: string;
  severity: "high" | "normal";
  createdAt: string;
  botName: string | null;
};

export type ServerNoticeViewModel = {
  title: string;
  badge?: ItemBadge;
  /** Bot name associated with the primary notice (for linking to its chat), or null. */
  botName: string | null;
  items: readonly ServerNoticeItem[];
};

function formatNextRun(epochSec: number, nowMs: number): string {
  const diffSec = Math.round(epochSec - nowMs / 1000);
  if (diffSec <= 0) return "now";
  if (diffSec < 60) return `in ${diffSec}s`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `in ${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) {
    const remM = mins % 60;
    return remM > 0 ? `in ${hours}h ${remM}m` : `in ${hours}h`;
  }
  const days = Math.floor(hours / 24);
  return `in ${days}d`;
}

function str(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t.length > 0 ? t : null;
}

function posInt(v: unknown): number | null {
  return typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null;
}

function botFromRecord(data: Record<string, unknown> | null | undefined): string | null {
  if (!data) return null;
  const direct = str(data.bot);
  if (direct) return direct.replace(/^bot:/, "").trim() || null;
  const owner = str(data.owner);
  if (owner) return botName(owner) || null;
  const sender = str(data.sender);
  if (sender && sender.startsWith("bot:")) return sender.slice(4).trim() || null;
  return null;
}

function botFromText(text: string): string | null {
  const m = /(?<![\w/:.-])bot:([a-z0-9][a-z0-9-]{0,39})\b/i.exec(text);
  return m ? m[1]! : null;
}

function serviceBadgeTone(s: ServiceSummary): ItemBadgeTone {
  const tone = serviceTone(s);
  if (tone === "failed") return "danger";
  if (tone === "warn") return "warning";
  return "neutral";
}

function eventHeading(ev: Pick<InboxNotification, "kind" | "title">): string {
  switch (ev.kind) {
    case "service.crash_loop":
      return "Crash looping";
    case "service.failed":
      return "Failed";
    case "service.started":
      return "Started";
    case "service.stopped":
      return "Stopped";
    case "service.run_finished":
      return "Run finished";
    default:
      return str(ev.title) ?? "Recent event";
  }
}

/** Builds the shared view model for one service (`service:<name>`). */
export function describeServiceView(input: {
  name: string;
  service: ServiceSummary | null;
  nodes?: readonly NodeSummary[];
  nodesReady?: boolean;
  events?: readonly InboxNotification[];
  nowMs?: number;
}): ServiceViewModel {
  const { name, service, nodes = [], nodesReady = false, events = [], nowMs = Date.now() } = input;
  const recentEvents: ServiceEventRow[] = events.map((ev) => ({
    id: ev.id,
    kind: ev.kind ?? "",
    title: str(ev.title) ?? eventHeading(ev),
    body: (ev.body ?? "").trim(),
    createdAt: typeof ev.created_at === "string" ? ev.created_at : "",
  }));

  if (!service) {
    const fallbackBot =
      events.map((ev) => botFromRecord(ev.data)).find((b): b is string => b !== null) ?? null;
    return {
      found: false,
      name,
      title: name,
      badge: { text: "Removed", tone: "neutral" },
      botName: fallbackBot,
      kindLabel: null,
      schedule: null,
      nodeLabel: null,
      timeText: "",
      restarts: 0,
      failures: 0,
      lastExit: null,
      labels: [],
      whatHappened: {
        tone: "neutral",
        heading: "Service removed",
        detail: "This service is no longer registered on the server.",
      },
      recentEvents,
    };
  }

  // Defensive against older servers that omit optional fields on ServiceSummary.
  const status = service.status ?? { state: "", restarts: 0, failures: 0 };
  const safeService: ServiceSummary = {
    ...service,
    labels: Array.isArray(service.labels) ? service.labels : [],
    status: {
      ...status,
      state: typeof status.state === "string" ? status.state : "",
      restarts: typeof status.restarts === "number" && Number.isFinite(status.restarts) ? status.restarts : 0,
      failures: typeof status.failures === "number" && Number.isFinite(status.failures) ? status.failures : 0,
    },
  };

  const state = serviceState(safeService);
  const failing = serviceFailing(safeService);
  const detail = serviceDetail(safeService);
  const timeText = serviceTime(safeService, nowMs);
  const latestEvent = recentEvents[0] ?? null;

  let whatHappened: ServiceWhatHappened | null = null;
  if (state === "crash-looping") {
    const parts = [
      detail || latestEvent?.body || "Repeatedly crashing.",
      timeText ? timeText : null,
    ].filter(Boolean);
    whatHappened = {
      tone: "danger",
      heading: "Crash looping",
      detail: parts.join(" · "),
    };
  } else if (failing) {
    const parts = [
      detail || latestEvent?.body || "The service failed to stay up.",
      timeText ? timeText : null,
    ].filter(Boolean);
    whatHappened = {
      tone: "danger",
      heading: state === "backoff" ? "Restarting after failure" : "Failed",
      detail: parts.join(" · "),
    };
  } else if (safeService.waiting) {
    whatHappened = {
      tone: "warning",
      heading: "Waiting",
      detail: withoutHints(safeService.waiting),
    };
  } else if (latestEvent && latestEvent.body) {
    whatHappened = {
      tone: "neutral",
      heading: latestEvent.title,
      detail: latestEvent.body,
    };
  }

  const ownerBot =
    str(safeService.bot)?.replace(/^bot:/, "") ||
    botName(safeService.owner) ||
    events.map((ev) => botFromRecord(ev.data)).find((b): b is string => b !== null) ||
    null;

  return {
    found: true,
    name: safeService.name,
    title: safeService.name,
    badge: { text: stateWord(safeService), tone: serviceBadgeTone(safeService) },
    botName: ownerBot,
    kindLabel: safeService.kind === "cron" ? "Scheduled" : "Long-running",
    schedule: str(safeService.schedule),
    nodeLabel: safeService.node ? serviceNodeLabel(safeService.node, nodes, nodesReady) : null,
    timeText,
    restarts: safeService.status.restarts,
    failures: safeService.status.failures,
    lastExit: str(safeService.status.last_exit),
    labels: safeService.labels,
    whatHappened,
    recentEvents,
  };
}

/** Builds the shared view model for one routine (`routine:<id>`). */
export function describeRoutineView(input: {
  routineId: number;
  routine: RoutineSummary | null;
  runs?: readonly RoutineRun[];
  runsError?: string | null;
  events?: readonly InboxNotification[];
  nowMs?: number;
}): RoutineViewModel {
  const { routineId, routine, runs = [], runsError = null, events = [], nowMs = Date.now() } = input;

  const safeRuns: RoutineRunRow[] = runs
    .filter((r): r is RoutineRun => Boolean(r) && typeof r.task_id === "number" && r.task_id > 0)
    .map((r) => ({
      id: typeof r.id === "number" ? r.id : r.task_id,
      taskId: r.task_id,
      title: str(r.title) ?? `Task #${r.task_id}`,
      state: str(r.state) ?? "",
      createdAt: typeof r.created_at === "string" ? r.created_at : "",
      scheduledAt: typeof r.scheduled_at === "number" && Number.isFinite(r.scheduled_at) ? r.scheduled_at : null,
    }));

  const eventTaskId = events.map((ev) => posInt(ev.data?.task_id)).find((id): id is number => id !== null) ?? null;

  if (!routine) {
    const aboutTaskId = eventTaskId ?? safeRuns[0]?.taskId ?? null;
    const aboutTask = aboutTaskId !== null ? safeRuns.find((r) => r.taskId === aboutTaskId) ?? null : null;
    const fallbackBot =
      events.map((ev) => botFromRecord(ev.data)).find((b): b is string => b !== null) ?? null;
    return {
      found: false,
      routineId,
      title: `Routine #${routineId}`,
      templateTitle: null,
      badge: { text: "Not found", tone: "neutral" },
      botName: fallbackBot,
      schedule: "",
      nextRunText: null,
      labels: [],
      repos: [],
      agent: null,
      model: null,
      aboutTaskId,
      aboutTask,
      runs: safeRuns,
      runsError,
    };
  }

  const name = str(routine.name) ?? str(routine.title) ?? `Routine #${routineId}`;
  const templateTitle = str(routine.title) && str(routine.title) !== name ? str(routine.title) : null;
  const schedule = [str(routine.cron), str(routine.timezone)].filter(Boolean).join(" ");
  const hasNext = routine.enabled && !routine.archived && typeof routine.next_at === "number" && routine.next_at > 0;
  const nextRunText = hasNext ? formatNextRun(routine.next_at, nowMs) : null;

  const badge: ItemBadge = routine.archived
    ? { text: "Archived", tone: "neutral" }
    : routine.enabled
      ? { text: "On", tone: "neutral" }
      : { text: "Paused", tone: "neutral" };

  const ownerBot =
    botName(routine.owner) ||
    events.map((ev) => botFromRecord(ev.data)).find((b): b is string => b !== null) ||
    null;

  const aboutTaskId = eventTaskId ?? posInt(routine.latest_task) ?? safeRuns[0]?.taskId ?? null;
  const aboutTask = aboutTaskId !== null ? safeRuns.find((r) => r.taskId === aboutTaskId) ?? null : null;

  return {
    found: true,
    routineId: routine.id,
    title: name,
    templateTitle,
    badge,
    botName: ownerBot,
    schedule,
    nextRunText,
    labels: Array.isArray(routine.labels) ? routine.labels : [],
    repos: Array.isArray(routine.repos) ? routine.repos : [],
    agent: str(routine.agent),
    model: str(routine.model),
    aboutTaskId,
    aboutTask,
    runs: safeRuns,
    runsError,
  };
}

const REF_RE = new RegExp(`(?<![\\w/:.-])(?:${REF_KINDS.join("|")}):[^\\s<>()\\[\\]{}"'\`—–]+`, "gi");
// Splits text into protected markdown segments (fenced code, inline code, markdown links, autolinks) and plain prose.
const PROTECTED_SEGMENT_RE = /(```[\s\S]*?(?:```|$)|`[^`\n]*`|\[[^\]\n]*\]\([^)\n]*\)|https?:\/\/[^\s<>()]+)/g;

/**
 * Turns bare Axe refs (`task:12`, `service:payments`, `bot:harbor`, ...) in a
 * server notice's prose into Markdown links `[ref](ref)` so Markdown renderers
 * make every link and Axe ref clickable, while preserving code spans and URLs.
 */
export function linkifyNoticeBody(body: string): string {
  if (!body) return "";
  const parts = body.split(PROTECTED_SEGMENT_RE);
  return parts
    .map((part, idx) => {
      // Odd indices are matched protected segments; leave untouched.
      if (idx % 2 === 1) return part;
      return part.replace(REF_RE, (match) => {
        const stripped = match.replace(/[.,;:!?'"’”]+$/, "");
        const trailing = match.slice(stripped.length);
        const ref = normalizeRef(stripped);
        if (!ref) return match;
        return `[${stripped}](${ref})${trailing}`;
      });
    })
    .join("");
}

/** Builds the shared view model for one or more server notices. */
export function describeServerNoticeView(input: {
  notices: readonly NoticeInput[];
  fallbackTitle?: string;
}): ServerNoticeViewModel {
  const { notices, fallbackTitle = "Server notice" } = input;
  const items: ServerNoticeItem[] = notices.map((n) => {
    const title = str(n.title) ?? fallbackTitle;
    const body = typeof n.body === "string" ? n.body.trim() : "";
    const severity: "high" | "normal" = n.severity === "high" ? "high" : "normal";
    const bot =
      botFromRecord(n.data) ??
      (n.source_ref ? botFromText(n.source_ref) : null) ??
      botFromText(`${title} ${body}`);
    return {
      id: n.id,
      title,
      body,
      markdownBody: linkifyNoticeBody(body),
      severity,
      createdAt: typeof n.created_at === "string" ? n.created_at : "",
      botName: bot,
    };
  });

  const primary = items[0] ?? null;
  const title = items.length === 1 && primary ? primary.title : fallbackTitle;
  const hasHigh = items.some((i) => i.severity === "high");
  const badge: ItemBadge | undefined = hasHigh ? { text: "Alert", tone: "danger" } : undefined;
  const bot = primary?.botName ?? items.find((i) => i.botName)?.botName ?? null;

  return {
    title,
    badge,
    botName: bot,
    items,
  };
}
