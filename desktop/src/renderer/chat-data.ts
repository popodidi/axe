/**
 * Server data in TanStack Query: the chat list and each open chat's
 * messages, loaded over HTTP once and then kept current by the chat
 * socket's events (`applyEvent`). A message is never listed twice (ids
 * are global); a `resync` refetches everything shown. Our own sends are
 * also applied from the send reply (`putSent`).
 */
import { QueryClient, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef } from "react";
import { RESOLVE_CAP, type Chat, type ChatMessage, type ResolvedRef } from "../shared/api-types";
import type { BridgeEvent } from "../shared/frames";
import type { AxeApi } from "../shared/ipc";
import { unwrap, useAxe } from "./api";

export const keys = {
  chats: ["chats"] as const,
  bots: ["bots"] as const,
  nodes: ["nodes"] as const,
  runtimes: ["runtimes"] as const,
  messages: (chat: number) => ["messages", chat] as const,
  ref: (ref: string) => ["ref", ref] as const,
};

export const newQueryClient = () =>
  new QueryClient({ defaultOptions: { queries: { retry: 1, staleTime: Infinity, refetchOnWindowFocus: false } } });

export function useChats() {
  const api = useAxe();
  return useQuery({ queryKey: keys.chats, queryFn: () => unwrap(api.listChats()) });
}

const botsQuery = (api: AxeApi) => ({ queryKey: keys.bots, queryFn: () => unwrap(api.listBots()) });

/** The server's bots, read once connected and kept as a cached list that
 * `useBotsRefresh` rereads on demand; `poll` rereads them every 5 s (an
 * empty server waits for its first bot). */
export function useBots(enabled: boolean, poll = false) {
  const api = useAxe();
  return useQuery({ ...botsQuery(api), enabled, refetchInterval: poll ? 5000 : false });
}

/** A bot list read within this long is not read again: bots are created
 * by hand (a person at the CLI, the Portal or another client), so a list
 * 30 s old is current for anyone opening ⌘K, and ⌘K toggled or the window
 * refocused many times a minute costs at most two reads. */
export const BOTS_FRESH_MS = 30_000;
/** Triggers this close together (⌘K opened as the window takes focus, a
 * reconnect) make one read. */
export const BOTS_REFRESH_DEBOUNCE_MS = 250;

/**
 * The bot list's background refresh: each call (⌘K opening, the window
 * taking focus, a reconnect) waits out a short debounce, then rereads
 * `GET /api/bots` unless the cached list is under `BOTS_FRESH_MS` old.
 * The cached list shows meanwhile; no timer runs between triggers.
 */
export function useBotsRefresh(enabled: boolean): () => void {
  const api = useAxe();
  const qc = useQueryClient();
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const live = useRef(enabled);
  // Set before the caller's effects in the same commit (a reconnect's).
  useEffect(() => {
    live.current = enabled;
  }, [enabled]);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  return useCallback(() => {
    if (!live.current) return;
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      // A failed read keeps the cached list; the next trigger tries again.
      if (live.current) void qc.prefetchQuery({ ...botsQuery(api), staleTime: BOTS_FRESH_MS });
    }, BOTS_REFRESH_DEBOUNCE_MS);
  }, [api, qc]);
}

/** How often onboarding rereads the server: a node connecting, a CLI install
 * or a login finishing on the node shows up within this. */
export const ONBOARDING_POLL_MS = 3000;

/** The enrolled nodes, reread every 3 s while onboarding shows. */
export function useNodes(enabled: boolean) {
  const api = useAxe();
  return useQuery({ queryKey: keys.nodes, queryFn: () => unwrap(api.listNodes()), enabled, refetchInterval: enabled ? ONBOARDING_POLL_MS : false });
}

/** The node's runtimes, reread every 3 s while onboarding shows (`pollMs`:
 * another pace, e.g. the HUD's runtime banner). */
export function useRuntimes(enabled: boolean, pollMs = ONBOARDING_POLL_MS) {
  const api = useAxe();
  return useQuery({ queryKey: keys.runtimes, queryFn: () => unwrap(api.getRuntimes()), enabled, refetchInterval: enabled ? pollMs : false });
}

/** Messages per page: the latest on open, then older history. */
export const HISTORY_PAGE = 100;

export function useMessages(chat: number | null) {
  const api = useAxe();
  return useQuery({
    queryKey: keys.messages(chat ?? 0),
    queryFn: () => unwrap(api.listMessages(chat!, { limit: HISTORY_PAGE })),
    enabled: chat !== null,
  });
}

/**
 * Loads chat `chat`'s older history page by page (before the oldest
 * message shown) until message `id` is in its list or the history ends;
 * whether it is there now. Each page lands in the list as it arrives.
 */
export async function loadUntil(api: AxeApi, qc: QueryClient, chat: number, id: number): Promise<boolean> {
  const has = () => qc.getQueryData<ChatMessage[]>(keys.messages(chat))?.some((m) => m.id === id) ?? false;
  for (;;) {
    if (has()) return true;
    const list = qc.getQueryData<ChatMessage[]>(keys.messages(chat));
    if (!list) return false;
    const before = list[0]?.id;
    if (before === undefined || before < id) return false;
    const older = await unwrap(api.listMessages(chat, { before, limit: HISTORY_PAGE }));
    if (!older.length) return false;
    qc.setQueryData<ChatMessage[]>(keys.messages(chat), (cur) => {
      if (!cur) return cur;
      const seen = new Set(cur.map((m) => m.id));
      return [...older.filter((m) => !seen.has(m.id)), ...cur].sort((a, b) => a.id - b.id);
    });
  }
}

/** How long a resolved ref is shown before a chip that mounts reads it again. */
export const REF_STALE_MS = 60_000;

/**
 * Collects the refs every chip asks for in one tick into one
 * `GET /api/refs` (at most [`RESOLVE_CAP`] per call), so a chat of many
 * messages resolves in one or two requests, each ref cached on its own.
 */
class RefLoader {
  private wanted = new Map<string, { resolve: (r: ResolvedRef) => void; reject: (e: unknown) => void }[]>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  constructor(private api: AxeApi) {}
  load(ref: string): Promise<ResolvedRef> {
    return new Promise((resolve, reject) => {
      const waiting = this.wanted.get(ref) ?? [];
      waiting.push({ resolve, reject });
      this.wanted.set(ref, waiting);
      this.timer ??= setTimeout(() => void this.flush(), 0);
    });
  }
  private async flush() {
    this.timer = null;
    const batch = this.wanted;
    this.wanted = new Map();
    const refs = [...batch.keys()];
    for (let i = 0; i < refs.length; i += RESOLVE_CAP) {
      const part = refs.slice(i, i + RESOLVE_CAP);
      try {
        const got = new Map((await unwrap(this.api.resolveRefs(part))).map((r) => [r.ref, r]));
        // A ref the server named differently (`task:#7`) or skipped: not found.
        for (const ref of part) for (const w of batch.get(ref) ?? []) w.resolve(got.get(ref) ?? { ref, found: false, error: "not resolved" });
      } catch (e) {
        for (const ref of part) for (const w of batch.get(ref) ?? []) w.reject(e);
      }
    }
  }
}
const loaders = new WeakMap<AxeApi, RefLoader>();
const loaderFor = (api: AxeApi) => {
  let l = loaders.get(api);
  if (!l) loaders.set(api, (l = new RefLoader(api)));
  return l;
};

/** Each ref's `/api/refs` entry: undefined while it loads, null when the
 * request failed (an older server, offline). */
export function useRefs(refs: string[]): Map<string, ResolvedRef | null | undefined> {
  const api = useAxe();
  const results = useQueries({
    queries: refs.map((ref) => ({
      queryKey: keys.ref(ref),
      queryFn: () => loaderFor(api).load(ref),
      staleTime: REF_STALE_MS,
    })),
  });
  return new Map(refs.map((ref, i) => [ref, results[i]?.isError ? null : results[i]?.data]));
}

const upsert = <T extends { id: number }>(list: T[] | undefined, item: T): T[] | undefined => {
  if (!list) return list;
  const i = list.findIndex((x) => x.id === item.id);
  if (i < 0) return [...list, item];
  const next = list.slice();
  next[i] = item;
  return next;
};

/** Adds or replaces a message in its chat's list, in id order. */
export function putMessage(qc: QueryClient, m: ChatMessage) {
  qc.setQueryData<ChatMessage[]>(keys.messages(m.chat_id), (list) => {
    if (!list) return list;
    const i = list.findIndex((x) => x.id === m.id);
    if (i >= 0) {
      const next = list.slice();
      // Keep a thread summary the event's copy may not carry.
      next[i] = { ...m, thread: m.thread ?? list[i].thread };
      return next;
    }
    return [...list, m].sort((a, b) => a.id - b.id);
  });
}

export function putChat(qc: QueryClient, c: Chat) {
  qc.setQueryData<Chat[]>(keys.chats, (list) => upsert(list, c));
}

function bumpThread(qc: QueryClient, parent: number, root: number, thread: number, m: ChatMessage | null) {
  qc.setQueryData<ChatMessage[]>(keys.messages(parent), (list) =>
    list?.map((x) =>
      x.id !== root
        ? x
        : {
            ...x,
            thread: {
              chat_id: thread,
              reply_count: (x.thread?.reply_count ?? 0) + (m ? 1 : 0),
              last_at: m?.at ?? x.thread?.last_at ?? null,
              unread: x.thread?.unread ?? 0,
            },
          },
    ),
  );
}

export function applyEvent(qc: QueryClient, e: BridgeEvent, me: string, viewing: number[]) {
  switch (e.type) {
    case "resync":
      void qc.invalidateQueries();
      return;
    case "message": {
      const had = qc.getQueryData<ChatMessage[]>(keys.messages(e.chat_id))?.some((x) => x.id === e.message.id);
      putMessage(qc, e.message);
      if (had) return;
      if (e.parent_chat_id !== undefined && e.root_message_id !== undefined)
        bumpThread(qc, e.parent_chat_id, e.root_message_id, e.chat_id, e.message);
      qc.setQueryData<Chat[]>(keys.chats, (list) =>
        list?.map((c) =>
          c.id !== e.chat_id
            ? c
            : {
                ...c,
                last_message: e.message.id,
                unread: c.unread + (e.message.sender !== me && !viewing.includes(c.id) ? 1 : 0),
              },
        ),
      );
      return;
    }
    case "message_updated":
    case "message_deleted":
      putMessage(qc, e.message);
      return;
    case "chat_changed":
      putChat(qc, e.chat);
      return;
    case "chat_removed":
      qc.setQueryData<Chat[]>(keys.chats, (list) => list?.filter((c) => c.id !== e.chat_id));
      qc.removeQueries({ queryKey: keys.messages(e.chat_id) });
      return;
    case "thread_created":
      putChat(qc, e.thread);
      bumpThread(qc, e.chat_id, e.root_message_id, e.thread.id, null);
      return;
    case "read_cursor_updated":
      if (e.principal === me)
        qc.setQueryData<Chat[]>(keys.chats, (list) => list?.map((c) => (c.id === e.chat_id ? { ...c, unread: 0 } : c)));
      return;
    case "context_state_changed":
      void qc.invalidateQueries({ queryKey: keys.chats });
      return;
  }
}

/** The server's reply to our own send, applied as its socket event would
 * be: the lane shows it even when the socket is down (half-open after a
 * sleep), and the socket's copy, when it comes, changes nothing. */
export function putSent(qc: QueryClient, m: ChatMessage) {
  const c = qc.getQueryData<Chat[]>(keys.chats)?.find((x) => x.id === m.chat_id);
  const tag = c?.parent_chat_id != null && c.root_message_id != null ? { parent_chat_id: c.parent_chat_id, root_message_id: c.root_message_id } : {};
  applyEvent(qc, { type: "message", chat_id: m.chat_id, message: m, ...tag }, m.sender, [m.chat_id]);
}

/** Whether message `m` has a thread with messages in it: a thread opened
 * and never written in (before task 3826 opening one created it) is none. */
export const hasReplies = (m: Pick<ChatMessage, "thread">) => (m.thread?.reply_count ?? 0) > 0;

/** Opens (or finds) the thread of message `m`: its chat. */
export async function threadOf(api: AxeApi, qc: QueryClient, chat: number, m: Pick<ChatMessage, "id" | "thread">): Promise<Chat> {
  const known = m.thread ? qc.getQueryData<Chat[]>(keys.chats)?.find((c) => c.id === m.thread!.chat_id) : undefined;
  if (known) return known;
  const t = await unwrap(api.openThread(chat, m.id));
  putChat(qc, t);
  bumpThread(qc, chat, m.id, t.id, null);
  return t;
}
