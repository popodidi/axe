/**
 * Shared Inbox presentation, ordering, wording, icons, and target resolution.
 * Used by Desktop now (I-3/I-4) and mobile later (I-9/I-10), with zero platform deps.
 */
import type { InboxArchived, InboxGroup, InboxNotification } from "@axe-os/api-types";
import { parseRef } from "./refs";

export type InboxKind = "task" | "service" | "routine" | "chat" | "thread" | "node" | "runtime" | "server";
export type InboxTone = "danger" | "warning" | "neutral";

export type InboxOpenTarget =
  | { kind: "chat"; chatId: number; threadId: null; readOnly: boolean; messageId: number | null }
  | { kind: "thread"; chatId: number; parentChatId: number | null; messageId: number | null }
  | { kind: "ref"; ref: string }
  | { kind: "server"; notices: InboxNotification[] };

export type InboxRowModel = {
  group: string;
  kind: InboxKind;
  title: string;
  /** Short colored or muted lead-in before ` · `, e.g. "Escalated", "Failed 3 times", "harbor". */
  prefix: string | null;
  prefixTone: InboxTone;
  /** Main body snippet shown after the prefix. */
  summary: string;
  /** Overall row severity tone (used for the icon badge). */
  tone: InboxTone;
  /** True when the group has at least one unread event. */
  isUnread: boolean;
  /** True when the group still waits for the owner (escalated task or runtime needing login). */
  isWaiting: boolean;
  /** True when the row belongs to the "New" section (unread, waiting, or pinned just-read). */
  inNewSection: boolean;
  /** 3 lines for a question waiting on the owner; 2 lines for all other rows. */
  maxLines: 2 | 3;
  /** Compact relative time string ("4m", "1h", "2d"). */
  time: string;
  createdAt: string | null;
  /** Two-letter monogram for chat/thread rows, null for icon-based kinds. */
  monogram: string | null;
  /** Newest event id in this group, passed as `upto` to `POST /api/inbox/read`. */
  latestEventId: number;
  /** Unread event count for this group. */
  newCount: number;
  /** Where clicking this row navigates. */
  openTarget: InboxOpenTarget;
  /** One-sentence screen-reader / VoiceOver label. */
  accessibleLabel: string;
};

export type InboxSections = {
  newGroups: InboxGroup[];
  earlierGroups: InboxGroup[];
};

const KNOWN_KINDS = new Set<string>(["task", "service", "routine", "chat", "thread", "node", "runtime", "server"]);

function normalizeKind(kind: string): InboxKind {
  return KNOWN_KINDS.has(kind) ? (kind as InboxKind) : "server";
}

function posInt(v: unknown): number | null {
  return typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null;
}

function nonEmptyStr(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t.length > 0 ? t : null;
}

function stripBotPrefix(actor: string | null): string | null {
  if (!actor) return null;
  const clean = actor.replace(/^bot:/, "").trim();
  return clean.length > 0 ? clean : null;
}

function monogramOf(name: string): string {
  const clean = name.replace(/^bot:/, "").trim();
  const parts = clean.split(/[\s._-]+/).filter(Boolean);
  if (parts.length >= 2) return `${parts[0]![0] ?? ""}${parts[1]![0] ?? ""}`.toUpperCase();
  return clean.slice(0, 2).toUpperCase() || "?";
}

function cleanText(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

/** Compact relative timestamp matching Desktop's rail style ("4m", "1h", "2d"). */
export function formatInboxRelativeTime(iso: string | null | undefined, nowMs = Date.now()): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - ms) / 1000));
  if (diffSec < 60) return "now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 14) return `${days}d`;
  const weeks = Math.floor(days / 7);
  return `${weeks}w`;
}

/**
 * Extracts the escalation question from an event's `data.question`, `body`,
 * or a task's event list. Shared by Inbox rows and TaskPreset.
 */
export function escalationQuestionFromEvent(ev: Pick<InboxNotification, "data" | "body" | "title"> | null | undefined): string | null {
  if (!ev) return null;
  const fromData = nonEmptyStr(ev.data?.question);
  if (fromData) return fromData;
  const body = cleanText(ev.body ?? "");
  return body.length > 0 ? body : null;
}

/**
 * Extracts the latest escalation's question from a task's event log (`GET /api/tasks/:id/events`).
 * Parses `blocked: ...` / `resolver: ...` escalation notes cleanly for TaskPreset and mobile task views.
 */
export function escalationQuestionFromTaskEvents(
  events: readonly { kind?: string; body?: string | null }[],
): string | null {
  if (!events || events.length === 0) return null;
  // Find the last escalation note (server logs `blocked: ...\nresolver: ...` as a `note` event).
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    const raw = (ev?.body ?? "").trim();
    if (!raw) continue;
    if (ev?.kind === "escalated" || (ev?.kind === "note" && (raw.startsWith("blocked:") || raw.includes("\nresolver:")))) {
      const blockedLine = raw.split("\nresolver:")[0]!.replace(/^blocked:\s*/i, "").trim();
      const resolverMatch = /(?:^|\n)resolver:\s*([^\n]+)/i.exec(raw);
      const resolverLine = resolverMatch ? resolverMatch[1]!.replace(/^[a-z0-9_-]+:\s*/i, "").trim() : "";
      if (blockedLine && resolverLine && blockedLine.toLowerCase() !== resolverLine.toLowerCase()) {
        return cleanText(`${blockedLine} — ${resolverLine}`);
      }
      const best = cleanText(blockedLine || resolverLine || raw);
      if (best) return best;
    }
  }
  return null;
}

/**
 * Splits groups into New (unread, waiting, or just-read pinned during this visit)
 * and Earlier, preserving server order (newest first) in each section.
 */
export function splitInboxGroups(groups: readonly InboxGroup[], pinnedReadGroups?: ReadonlySet<string>): InboxSections {
  const newGroups: InboxGroup[] = [];
  const earlierGroups: InboxGroup[] = [];
  for (const g of groups) {
    if (g.new > 0 || g.waiting || pinnedReadGroups?.has(g.group)) {
      newGroups.push(g);
    } else {
      earlierGroups.push(g);
    }
  }
  return { newGroups, earlierGroups };
}

/** Resolves what clicking an Inbox group opens (exact parity with today's notifications). */
export function inboxOpenTarget(group: InboxGroup): InboxOpenTarget {
  const kind = normalizeKind(group.kind);
  const latest = group.events[0];
  // For chat/thread, jump to the first new message (oldest unread in the group's events).
  const firstUnread = [...group.events].reverse().find((e) => !e.read_at) ?? latest;
  const messageId = posInt(firstUnread?.data?.message_id) ?? posInt(latest?.data?.message_id);

  if (kind === "thread") {
    const idFromGroup = posInt(Number(group.group.replace(/^chat:/, "")));
    const chatId = posInt(latest?.data?.chat_id) ?? idFromGroup ?? 0;
    const parentChatId = posInt(latest?.data?.parent_chat_id);
    return { kind: "thread", chatId, parentChatId, messageId };
  }
  if (kind === "chat") {
    const idFromGroup = posInt(Number(group.group.replace(/^chat:/, "")));
    const chatId = posInt(latest?.data?.chat_id) ?? idFromGroup ?? 0;
    const readOnly = latest?.kind === "chat.observed";
    return { kind: "chat", chatId, threadId: null, readOnly, messageId };
  }
  if (kind === "node") return { kind: "ref", ref: "page:nodes" };
  if (kind === "runtime") return { kind: "ref", ref: "page:runtimes" };
  if (kind === "task" || kind === "service" || kind === "routine") {
    if (parseRef(group.group)) return { kind: "ref", ref: group.group };
    if (latest?.source_ref && parseRef(latest.source_ref)) return { kind: "ref", ref: latest.source_ref };
  }
  return { kind: "server", notices: [...group.events] };
}

/** Builds the display model for one Inbox row. */
export function describeInboxGroup(
  group: InboxGroup,
  opts: { nowMs?: number; pinnedRead?: boolean; archived?: boolean } = {},
): InboxRowModel {
  const kind = normalizeKind(group.kind);
  const latest = group.events[0] ?? null;
  const isUnread = opts.archived ? false : group.new > 0;
  const isWaiting = opts.archived ? false : group.waiting;
  const inNewSection = opts.archived ? false : isUnread || isWaiting || Boolean(opts.pinnedRead);
  const state = group.state ?? null;

  let prefix: string | null = null;
  let prefixTone: InboxTone = "neutral";
  let tone: InboxTone = "neutral";
  let summary = cleanText(latest?.body ?? "");
  let monogram: string | null = null;

  if (kind === "task") {
    if (isWaiting || state === "escalated") {
      prefix = "Escalated";
      prefixTone = "danger";
      tone = "danger";
      summary = escalationQuestionFromEvent(latest) ?? summary;
    } else if (state === "in_progress" && latest?.kind === "task.escalated") {
      prefix = "Resumed";
    } else if (state === "done" || latest?.kind === "task.done") {
      prefix = "Done";
    } else if (state === "blocked" || latest?.kind === "task.blocked") {
      prefix = "Blocked";
    } else if (state === "pending" || latest?.kind === "task.pending") {
      prefix = "Pending";
    } else if (state === "in_progress") {
      prefix = "In progress";
    }
  } else if (kind === "service") {
    const runningAgain = state === "running";
    const stillDown = !runningAgain && (state === "failed" || state === "crash_loop" || latest?.kind === "service.failed" || latest?.kind === "service.crash_loop");
    const fails = typeof group.failures === "number" && group.failures > 1 ? group.failures : null;
    if (fails !== null) {
      prefix = runningAgain ? `Failed ${fails} times · running again` : `Failed ${fails} times`;
      prefixTone = stillDown ? "danger" : "neutral";
      tone = stillDown ? "danger" : "neutral";
    } else if (latest?.kind === "service.crash_loop" || state === "crash_loop") {
      prefix = runningAgain ? "Keeps crashing · running again" : "Keeps crashing";
      prefixTone = stillDown ? "danger" : "neutral";
      tone = stillDown ? "danger" : "neutral";
    } else if (latest?.kind === "service.failed" || state === "failed") {
      prefix = runningAgain ? "Failed · running again" : "Failed";
      prefixTone = stillDown ? "danger" : "neutral";
      tone = stillDown ? "danger" : "neutral";
    } else if (latest?.kind === "service.started" || runningAgain) {
      prefix = "Started";
    } else if (latest?.kind === "service.stopped" || state === "stopped") {
      prefix = "Stopped";
    } else if (latest?.kind === "service.run_finished") {
      prefix = "Run finished";
    }
  } else if (kind === "routine") {
    if (latest?.kind === "routine.failed") {
      prefix = "Failed";
      if (isUnread) {
        prefixTone = "danger";
        tone = "danger";
      }
    } else if (latest?.kind === "routine.escalated") {
      prefix = "Escalated";
      if (isUnread) {
        prefixTone = "danger";
        tone = "danger";
      }
    } else {
      prefix = "Fired";
    }
  } else if (kind === "thread") {
    const sender = stripBotPrefix(nonEmptyStr(latest?.data?.sender));
    prefix = sender;
    monogram = monogramOf(sender ?? group.name);
  } else if (kind === "chat") {
    const sender = stripBotPrefix(nonEmptyStr(latest?.data?.sender));
    if (latest?.kind === "chat.observed" && sender) {
      prefix = sender;
    }
    monogram = monogramOf(group.name);
  } else if (kind === "runtime") {
    if (isWaiting || state === "needs_login") {
      prefix = "Needs a login";
      prefixTone = "warning";
      tone = "warning";
    } else if (state === "limited" || latest?.kind === "server.nearly_out") {
      prefix = "Nearly out";
      if (isUnread || isWaiting) {
        prefixTone = "warning";
        tone = "warning";
      }
    } else if (state === "degraded") {
      prefix = "Failing";
      if (isUnread || isWaiting) {
        prefixTone = "warning";
        tone = "warning";
      }
    } else if (state === "ok") {
      prefix = "Working again";
    }
  } else if (kind === "node") {
    const lowTitle = (latest?.title ?? "").toLowerCase();
    if (lowTitle.includes("back") || lowTitle.includes("online")) {
      prefix = "Back online";
    } else if (lowTitle.includes("offline")) {
      prefix = "Offline";
      if (isUnread) {
        prefixTone = "danger";
        tone = "danger";
      }
    } else if (lowTitle.includes("upgrade")) {
      prefix = "Upgrade failed";
      if (isUnread) {
        prefixTone = "danger";
        tone = "danger";
      }
    } else if (lowTitle.includes("old")) {
      prefix = "Too old";
      if (isUnread) {
        prefixTone = "warning";
        tone = "warning";
      }
    }
  } else if (kind === "server") {
    if (latest?.severity === "high" && isUnread) {
      tone = "danger";
    }
  }

  // Fallback to event title when body is empty.
  if (!summary && latest?.title && cleanText(latest.title) !== cleanText(group.name)) {
    summary = cleanText(latest.title);
  }
  // Avoid repeating the prefix verbatim at the start of summary.
  if (prefix && summary.toLowerCase().startsWith(`${prefix.toLowerCase()}: `)) {
    summary = summary.slice(prefix.length + 2).trim();
  }

  const maxLines: 2 | 3 = kind === "task" && (isWaiting || state === "escalated") ? 3 : 2;
  const createdAt = latest?.created_at ?? null;
  const time = formatInboxRelativeTime(createdAt, opts.nowMs);
  const openTarget = inboxOpenTarget(group);

  const voiceParts = [
    group.name,
    opts.archived ? "archived" : isWaiting ? "waiting for you" : isUnread ? "new" : "earlier",
    prefix,
    summary,
    time ? (time === "now" ? "just now" : `${time} ago`) : null,
  ].filter(Boolean);

  return {
    group: group.group,
    kind,
    title: group.name,
    prefix,
    prefixTone,
    summary,
    tone,
    isUnread,
    isWaiting,
    inNewSection,
    maxLines,
    time,
    createdAt,
    monogram,
    latestEventId: latest?.id ?? 0,
    newCount: group.new,
    openTarget,
    accessibleLabel: voiceParts.join(", "),
  };
}

/**
 * Picks the next Inbox group to highlight/open after `removedGroup` is archived.
 * Prefers the row immediately below; if `removedGroup` was last, falls back to the row above.
 */
export function nextInboxGroupAfterRemoval(
  rows: readonly Pick<InboxRowModel, "group">[],
  removedGroup: string,
): string | null {
  const idx = rows.findIndex((r) => r.group === removedGroup);
  if (idx < 0) return rows[0]?.group ?? null;
  if (idx + 1 < rows.length) return rows[idx + 1]!.group;
  if (idx - 1 >= 0) return rows[idx - 1]!.group;
  return null;
}

/** One step on the client's Inbox archive undo stack (for 5 s toast and Cmd+Z). */
export type InboxUndoEntry = {
  id: number;
  group: string;
  title: string;
  /** Server's `Archived` answer once the archive request resolves, or null while in flight. */
  receipt: InboxArchived | null;
  /** Resolves to the server's `Archived` answer, or null if the archive was refused. */
  pending: Promise<InboxArchived | null> | null;
};

export const INBOX_UNDO_MAX = 30;
export const INBOX_UNDO_TOAST_MS = 5000;

/** Pushes a new undo step onto the bounded stack (newest at the end). */
export function pushInboxUndo(stack: readonly InboxUndoEntry[], entry: InboxUndoEntry, max = INBOX_UNDO_MAX): InboxUndoEntry[] {
  const next = [...stack, entry];
  return next.length > max ? next.slice(next.length - max) : next;
}

/** Pops the newest undo step from the stack. */
export function popInboxUndo(stack: readonly InboxUndoEntry[]): { entry: InboxUndoEntry | null; rest: InboxUndoEntry[] } {
  if (stack.length === 0) return { entry: null, rest: [] };
  return { entry: stack[stack.length - 1]!, rest: stack.slice(0, -1) };
}

/** Removes a specific undo entry (e.g. when its archive call was refused by the server). */
export function dropInboxUndo(stack: readonly InboxUndoEntry[], id: number): InboxUndoEntry[] {
  return stack.filter((e) => e.id !== id);
}
