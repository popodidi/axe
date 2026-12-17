/**
 * View deduplication keys, incremental diff computation (with automatic
 * snapshot fallback past DIFF_THRESHOLD), and pure patch application for
 * renderer/consumer state.
 */
import type { Chat, ChatMessage, ResolvedRef } from "@axe-os/api-types";
import type {
  ChatMessagesSnapshot,
  ChatsSearchSnapshot,
  ChatsSummarySnapshot,
  RefsBatchSnapshot,
  ViewPatch,
  ViewSnapshot,
  ViewSpec,
} from "./types";

/** Past this many changed + removed entities, emit a full snapshot instead of a diff. */
export const DIFF_THRESHOLD = 32;

/** Canonical deduplication key for a ViewSpec. */
export function viewKey(spec: ViewSpec): string {
  switch (spec.kind) {
    case "chats.summary":
      return "chats.summary";
    case "chats.search":
      return `chats.search:${spec.limit}:${spec.q.trim()}`;
    case "chat.messages":
      return `chat.messages:${spec.chatId}:${spec.limit}`;
    case "refs.batch": {
      const sorted = [...new Set(spec.refs)].sort();
      return `refs.batch:${JSON.stringify(sorted)}`;
    }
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
          upsert,
          remove,
          order: next.chats.map((c) => c.id),
        },
      };
    }
    case "chats.search": {
      const p = prev as ChatsSearchSnapshot;
      if (p.q !== next.q) {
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
          status: next.status,
          next: next.next,
          loadingMore: next.loadingMore,
          error: next.error,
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
          upsert,
          remove,
        },
      };
    }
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
      return { kind: "chats.summary", status: d.status, chats, error: d.error };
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
        status: d.status,
        chats,
        next: d.next,
        loadingMore: d.loadingMore,
        error: d.error,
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
      };
    }
    case "refs.batch": {
      const cur = current as RefsBatchSnapshot;
      const refs: Record<string, ResolvedRef | null | undefined> = { ...cur.refs };
      for (const k of d.remove) delete refs[k];
      for (const [k, v] of Object.entries(d.upsert)) refs[k] = v;
      return { kind: "refs.batch", status: d.status, refs, error: d.error };
    }
  }
}
