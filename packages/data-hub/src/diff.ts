/**
 * View deduplication keys, incremental diff computation (with automatic
 * snapshot fallback past DIFF_THRESHOLD), and pure patch application for
 * renderer/consumer state.
 */
import type { BotSummary, Chat, ChatMessage, NodeSummary, ResolvedRef } from "@axe-os/api-types";
import type {
  BotsListSnapshot,
  ChatMessagesSnapshot,
  ChatsSearchSnapshot,
  ChatsSummarySnapshot,
  ChatThreadsSnapshot,
  NodesListSnapshot,
  RefsBatchSnapshot,
  RunLogSnapshot,
  ViewPatch,
  ViewSnapshot,
  ViewSpec,
} from "./types";
import { goalsListKey, nodeMetricsKey, routinesListKey, routineTasksKey, serviceLogsKey, servicesListKey } from "./ops-lists";
import { asksListKey, runsListKey } from "./runs-list";
import { tasksListFetchKey } from "./tasks-list";

/** Past this many changed + removed entities, emit a full snapshot instead of a diff. */
export const DIFF_THRESHOLD = 32;

const fresh = (s: { updatedAt?: number | null; stale?: boolean }) => ({
  ...(s.updatedAt !== undefined ? { updatedAt: s.updatedAt } : {}),
  ...(s.stale !== undefined ? { stale: s.stale } : {}),
});

/** Canonical deduplication key for a ViewSpec. */
export function viewKey(spec: ViewSpec): string {
  switch (spec.kind) {
    case "chats.summary":
      return "chats.summary";
    case "chats.search":
      return `chats.search:${spec.limit}:${spec.chatKind ?? ""}:${spec.q.trim()}`;
    case "chat.threads":
      return `chat.threads:${spec.parentChatId}:${spec.archived ? "1" : "0"}:${spec.limit}:${(spec.q ?? "").trim()}`;
    case "search.resources": {
      const kinds = spec.kinds && spec.kinds.length > 0 ? [...new Set(spec.kinds)].sort().join(",") : "all";
      return `search.resources:${kinds}:${spec.scope ?? ""}:${spec.limit ?? ""}:${spec.q.trim()}`;
    }
    case "chat.messages":
      return `chat.messages:${spec.chatId}:${spec.limit}`;
    case "refs.batch": {
      const sorted = [...new Set(spec.refs)].sort();
      return `refs.batch:${JSON.stringify(sorted)}`;
    }
    case "bots.list":
      return "bots.list";
    case "nodes.list":
      return "nodes.list";
    case "runtimes.list":
      return spec.node === undefined ? "runtimes.list" : `runtimes.list:${spec.node}`;
    case "form.detail":
      return `form.detail:${spec.formId}`;
    case "bot.detail":
      return `bot.detail:${spec.bot}`;
    case "node.detail":
      return `node.detail:${spec.node}`;
    case "node.logs":
      return `node.logs:${spec.node}:${spec.lines ?? ""}`;
    case "rules.list":
      return "rules.list";
    case "node.stt":
      return `node.stt:${spec.node}`;
    case "doc.detail":
      return `doc.detail:${spec.path}:${spec.version ?? ""}`;
    case "doc.log":
      return `doc.log:${spec.path}`;
    case "docs.list":
      return `docs.list:${spec.prefix}`;
    case "doc.comments":
      return `doc.comments:${spec.path}:${spec.version ?? ""}`;
    case "blob.meta":
      return `blob.meta:${spec.sha256.toLowerCase()}`;
    case "task.detail":
      return `task.detail:${spec.taskId}`;
    case "task.events":
      return `task.events:${spec.taskId}`;
    case "task.runs":
      return `task.runs:${spec.taskId}`;
    case "run.log":
      return `run.log:${spec.source}:${spec.runId}`;
    case "run.meta":
      return `run.meta:${spec.source}:${spec.runId}`;
    case "tasks.list":
      return `${tasksListFetchKey(spec)}:${spec.q?.trim().toLowerCase() ?? ""}:${spec.sort ?? ""}:${spec.limit ?? ""}`;
    case "runs.list":
      return runsListKey(spec);
    case "asks.list":
      return asksListKey(spec);
    case "services.list":
      return servicesListKey(spec);
    case "service.logs":
      return serviceLogsKey(spec);
    case "node.metrics":
      return nodeMetricsKey(spec);
    case "goals.list":
      return goalsListKey(spec);
    case "routines.list":
      return routinesListKey(spec);
    case "routine.tasks":
      return routineTasksKey(spec);
    case "tunnels.list":
      return "tunnels.list";
    case "tunnels.detail":
      return `tunnels.detail:${spec.tunnelId}`;
    case "pins.list":
      return "pins.list";
    case "inbox.list":
      return spec.archived ? "inbox.list:archived" : "inbox.list";
    case "stats.cost":
      return `stats.cost:${spec.since ?? ""}:${spec.until ?? ""}:${spec.breakdown ?? ""}:${spec.stepDays ?? ""}`;
    case "stats.history":
      return `stats.history:${spec.since ?? ""}:${spec.until ?? ""}`;
    case "stats.attention":
      return `stats.attention:${spec.since ?? ""}:${spec.until ?? ""}:${spec.bot ?? ""}:${spec.stepDays ?? ""}:${spec.tz ?? ""}:${spec.heatmapDays ?? ""}`;
    case "stats.flow":
      return `stats.flow:${spec.since ?? ""}:${spec.until ?? ""}`;
  }
}

/** Shallow structural equality for entities (cheap JSON comparison for small wire records). */
function sameEntity(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a == null || b == null) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

function diffById<T extends { id: number }>(prev: T[], next: T[]): { upsert: T[]; remove: number[] } {
  const prevMap = new Map<number, T>();
  for (const item of prev) prevMap.set(item.id, item);
  const nextIds = new Set<number>();
  const upsert: T[] = [];
  for (const item of next) {
    nextIds.add(item.id);
    const old = prevMap.get(item.id);
    if (!old || !sameEntity(old, item)) upsert.push(item);
  }
  const remove: number[] = [];
  for (const id of prevMap.keys()) {
    if (!nextIds.has(id)) remove.push(id);
  }
  return { upsert, remove };
}

function diffByName<T extends { name: string }>(prev: T[], next: T[]): { upsert: T[]; remove: string[] } {
  const prevMap = new Map<string, T>();
  for (const item of prev) prevMap.set(item.name, item);
  const nextNames = new Set<string>();
  const upsert: T[] = [];
  for (const item of next) {
    nextNames.add(item.name);
    const old = prevMap.get(item.name);
    if (!old || !sameEntity(old, item)) upsert.push(item);
  }
  const remove: string[] = [];
  for (const name of prevMap.keys()) {
    if (!nextNames.has(name)) remove.push(name);
  }
  return { upsert, remove };
}

/** Computes a bounded ViewPatch from `prev` to `next`, falling back to a full snapshot past `threshold`. */
export function computePatch(
  subId: string,
  prevRev: number,
  rev: number,
  prev: ViewSnapshot | null,
  next: ViewSnapshot,
  threshold = DIFF_THRESHOLD,
): ViewPatch {
  if (!prev || prev.kind !== next.kind) {
    return { subId, prevRev, rev, kind: "snapshot", data: next };
  }
  switch (next.kind) {
    case "chats.summary": {
      const p = prev as ChatsSummarySnapshot;
      const { upsert, remove } = diffById(p.chats, next.chats);
      if (upsert.length + remove.length > threshold) {
        return { subId, prevRev, rev, kind: "snapshot", data: next };
      }
      return {
        subId,
        prevRev,
        rev,
        kind: "diff",
        data: {
          kind: "chats.summary",
          status: next.status,
          error: next.error,
          ...fresh(next),
          upsert,
          remove,
          order: next.chats.map((c) => c.id),
        },
      };
    }
    case "chats.search": {
      const p = prev as ChatsSearchSnapshot;
      if (p.q !== next.q || p.chatKind !== next.chatKind) {
        return { subId, prevRev, rev, kind: "snapshot", data: next };
      }
      const { upsert, remove } = diffById(p.chats, next.chats);
      if (upsert.length + remove.length > threshold) {
        return { subId, prevRev, rev, kind: "snapshot", data: next };
      }
      return {
        subId,
        prevRev,
        rev,
        kind: "diff",
        data: {
          kind: "chats.search",
          q: next.q,
          chatKind: next.chatKind,
          status: next.status,
          next: next.next,
          loadingMore: next.loadingMore,
          error: next.error,
          ...fresh(next),
          upsert,
          remove,
          order: next.chats.map((c) => c.id),
        },
      };
    }
    case "chat.threads": {
      const p = prev as ChatThreadsSnapshot;
      if (p.parentChatId !== next.parentChatId || p.q !== next.q || p.archived !== next.archived) {
        return { subId, prevRev, rev, kind: "snapshot", data: next };
      }
      const { upsert, remove } = diffById(p.chats, next.chats);
      if (upsert.length + remove.length > threshold) {
        return { subId, prevRev, rev, kind: "snapshot", data: next };
      }
      return {
        subId,
        prevRev,
        rev,
        kind: "diff",
        data: {
          kind: "chat.threads",
          parentChatId: next.parentChatId,
          q: next.q,
          archived: next.archived,
          status: next.status,
          next: next.next,
          loadingMore: next.loadingMore,
          error: next.error,
          ...fresh(next),
          upsert,
          remove,
          order: next.chats.map((c) => c.id),
        },
      };
    }
    case "chat.messages": {
      const p = prev as ChatMessagesSnapshot;
      if (p.chatId !== next.chatId) {
        return { subId, prevRev, rev, kind: "snapshot", data: next };
      }
      const { upsert, remove } = diffById(p.messages, next.messages);
      if (upsert.length + remove.length > threshold) {
        return { subId, prevRev, rev, kind: "snapshot", data: next };
      }
      return {
        subId,
        prevRev,
        rev,
        kind: "diff",
        data: {
          kind: "chat.messages",
          chatId: next.chatId,
          status: next.status,
          hasMore: next.hasMore,
          loadingOlder: next.loadingOlder,
          error: next.error,
          ...fresh(next),
          upsert,
          remove,
        },
      };
    }
    case "refs.batch": {
      const p = prev as RefsBatchSnapshot;
      const upsert: Record<string, ResolvedRef | null | undefined> = {};
      const remove: string[] = [];
      let changes = 0;
      for (const [k, v] of Object.entries(next.refs)) {
        if (!(k in p.refs) || !sameEntity(p.refs[k], v)) {
          upsert[k] = v;
          changes++;
        }
      }
      for (const k of Object.keys(p.refs)) {
        if (!(k in next.refs)) {
          remove.push(k);
          changes++;
        }
      }
      if (changes > threshold) {
        return { subId, prevRev, rev, kind: "snapshot", data: next };
      }
      return {
        subId,
        prevRev,
        rev,
        kind: "diff",
        data: {
          kind: "refs.batch",
          status: next.status,
          error: next.error,
          ...fresh(next),
          upsert,
          remove,
        },
      };
    }
    case "bots.list": {
      const p = prev as BotsListSnapshot;
      const { upsert, remove } = diffByName(p.bots, next.bots);
      if (upsert.length + remove.length > threshold) {
        return { subId, prevRev, rev, kind: "snapshot", data: next };
      }
      return {
        subId,
        prevRev,
        rev,
        kind: "diff",
        data: {
          kind: "bots.list",
          status: next.status,
          error: next.error,
          ...fresh(next),
          ...(next.refused ? { refused: true } : {}),
          upsert,
          remove,
          order: next.bots.map((b) => b.name),
        },
      };
    }
    case "nodes.list": {
      const p = prev as NodesListSnapshot;
      const { upsert, remove } = diffByName(p.nodes, next.nodes);
      if (upsert.length + remove.length > threshold) {
        return { subId, prevRev, rev, kind: "snapshot", data: next };
      }
      return {
        subId,
        prevRev,
        rev,
        kind: "diff",
        data: {
          kind: "nodes.list",
          status: next.status,
          error: next.error,
          ...fresh(next),
          upsert,
          remove,
          order: next.nodes.map((n) => n.name),
        },
      };
    }
    case "run.log": {
      const p = prev as RunLogSnapshot;
      const { lines, ...rest } = next;
      // Following a log keeps the line objects it has, drops some from the
      // front and adds some at the end; anything else is sent whole.
      const drop = lines.length ? p.lines.indexOf(lines[0]!) : -1;
      const kept = drop < 0 ? 0 : p.lines.length - drop;
      if (p.source !== next.source || p.runId !== next.runId || drop < 0 || kept > lines.length || p.lines[p.lines.length - 1] !== lines[kept - 1]) {
        return { subId, prevRev, rev, kind: "snapshot", data: next };
      }
      return { subId, prevRev, rev, kind: "diff", data: { ...rest, drop, append: lines.slice(kept) } };
    }
    case "bot.detail":
    case "node.detail":
    case "node.logs":
    case "rules.list":
    case "search.resources":
    case "runtimes.list":
    case "form.detail":
    case "node.stt":
    case "doc.detail":
    case "doc.log":
    case "doc.comments":
    case "docs.list":
    case "blob.meta":
    case "task.detail":
    case "task.events":
    case "task.runs":
    case "run.meta":
    case "tasks.list":
    case "runs.list":
    case "asks.list":
    case "services.list":
    case "service.logs":
    case "node.metrics":
    case "goals.list":
    case "routines.list":
    case "routine.tasks":
    case "tunnels.list":
    case "tunnels.detail":
    case "pins.list":
    case "inbox.list":
    case "stats.cost":
    case "stats.history":
    case "stats.attention":
    case "stats.flow":
      return { subId, prevRev, rev, kind: "snapshot", data: next };
  }
}

/** Applies a ViewPatch (snapshot or diff) onto a local ViewSnapshot. */
export function applyViewPatch(current: ViewSnapshot | null, patch: ViewPatch): ViewSnapshot {
  if (patch.kind === "snapshot") return patch.data;
  const d = patch.data;
  if (!current || current.kind !== d.kind) {
    throw new Error(`Cannot apply ${d.kind} diff to ${current ? current.kind : "null"} snapshot`);
  }
  switch (d.kind) {
    case "chats.summary": {
      const cur = current as ChatsSummarySnapshot;
      const byId = new Map<number, Chat>();
      for (const c of cur.chats) byId.set(c.id, c);
      for (const id of d.remove) byId.delete(id);
      for (const c of d.upsert) byId.set(c.id, c);
      const chats: Chat[] = [];
      for (const id of d.order) {
        const c = byId.get(id);
        if (c) chats.push(c);
      }
      return { kind: "chats.summary", status: d.status, chats, error: d.error, ...fresh(d) };
    }
    case "chats.search": {
      const cur = current as ChatsSearchSnapshot;
      const byId = new Map<number, Chat>();
      for (const c of cur.chats) byId.set(c.id, c);
      for (const id of d.remove) byId.delete(id);
      for (const c of d.upsert) byId.set(c.id, c);
      const chats: Chat[] = [];
      for (const id of d.order) {
        const c = byId.get(id);
        if (c) chats.push(c);
      }
      return {
        kind: "chats.search",
        q: d.q,
        chatKind: d.chatKind,
        status: d.status,
        chats,
        next: d.next,
        loadingMore: d.loadingMore,
        error: d.error,
        ...fresh(d),
      };
    }
    case "chat.threads": {
      const cur = current as ChatThreadsSnapshot;
      const byId = new Map<number, Chat>();
      for (const c of cur.chats) byId.set(c.id, c);
      for (const id of d.remove) byId.delete(id);
      for (const c of d.upsert) byId.set(c.id, c);
      const chats: Chat[] = [];
      for (const id of d.order) {
        const c = byId.get(id);
        if (c) chats.push(c);
      }
      return {
        kind: "chat.threads",
        parentChatId: d.parentChatId,
        q: d.q,
        archived: d.archived,
        status: d.status,
        chats,
        next: d.next,
        loadingMore: d.loadingMore,
        error: d.error,
        ...fresh(d),
      };
    }
    case "chat.messages": {
      const cur = current as ChatMessagesSnapshot;
      const byId = new Map<number, ChatMessage>();
      for (const m of cur.messages) byId.set(m.id, m);
      for (const id of d.remove) byId.delete(id);
      for (const m of d.upsert) byId.set(m.id, m);
      const messages = [...byId.values()].sort((a, b) => a.id - b.id);
      return {
        kind: "chat.messages",
        chatId: d.chatId,
        status: d.status,
        messages,
        hasMore: d.hasMore,
        loadingOlder: d.loadingOlder,
        error: d.error,
        ...fresh(d),
      };
    }
    case "refs.batch": {
      const cur = current as RefsBatchSnapshot;
      const refs: Record<string, ResolvedRef | null | undefined> = { ...cur.refs };
      for (const k of d.remove) delete refs[k];
      for (const [k, v] of Object.entries(d.upsert)) refs[k] = v;
      return { kind: "refs.batch", status: d.status, refs, error: d.error, ...fresh(d) };
    }
    case "bots.list": {
      const cur = current as BotsListSnapshot;
      const byName = new Map<string, BotSummary>();
      for (const b of cur.bots) byName.set(b.name, b);
      for (const name of d.remove) byName.delete(name);
      for (const b of d.upsert) byName.set(b.name, b);
      const bots: BotSummary[] = [];
      for (const name of d.order) {
        const b = byName.get(name);
        if (b) bots.push(b);
      }
      return { kind: "bots.list", status: d.status, bots, error: d.error, ...fresh(d), ...(d.refused ? { refused: true } : {}) };
    }
    case "nodes.list": {
      const cur = current as NodesListSnapshot;
      const byName = new Map<string, NodeSummary>();
      for (const n of cur.nodes) byName.set(n.name, n);
      for (const name of d.remove) byName.delete(name);
      for (const n of d.upsert) byName.set(n.name, n);
      const nodes: NodeSummary[] = [];
      for (const name of d.order) {
        const n = byName.get(name);
        if (n) nodes.push(n);
      }
      return { kind: "nodes.list", status: d.status, nodes, error: d.error, ...fresh(d) };
    }
    case "run.log": {
      const cur = current as RunLogSnapshot;
      const { drop, append, ...rest } = d;
      const lines = drop || append.length ? [...cur.lines.slice(drop), ...append] : cur.lines;
      return { ...rest, lines };
    }
  }
}
