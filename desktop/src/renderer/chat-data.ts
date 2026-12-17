/**
 * Server data hooks for Desktop.
 *
 * Chats, messages, threads, and refs are hosted in Electron Main's
 * `AxeDataHub` and accessed via `hub-client.ts` (`useSyncExternalStore`).
 * Bots, nodes, and runtimes remain on TanStack Query until PR 2 (#3851).
 */
import { QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef } from "react";
import type { ChatMessage } from "../shared/api-types";
import type { AxeApi } from "../shared/ipc";
import { unwrap, useAxe } from "./api";
export {
  useHubChats as useChats,
  useHubMessages as useMessages,
  useHubRefs as useRefs,
} from "./hub-client";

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

/** How long a resolved ref is shown before a chip that mounts reads it again. */
export const REF_STALE_MS = 60_000;

/** Whether message `m` has a thread with messages in it: a thread opened
 * and never written in (before task 3826 opening one created it) is none. */
export const hasReplies = (m: Pick<ChatMessage, "thread">) => (m.thread?.reply_count ?? 0) > 0;
