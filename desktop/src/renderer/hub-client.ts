/**
 * Thin renderer client for the Main-hosted `AxeDataHub` (`useSyncExternalStore`).
 *
 * - Deduplicates identical `ViewSpec`s across mounted components (one IPC
 *   `subId` per unique view key).
 * - Applies `snapshot` and incremental `diff` patches from `hub:patch`.
 * - Detects sequence gaps (`patch.prevRev !== localRev`) and recovers via
 *   `hub:resync(subId)`.
 * - Exposes `useChats`, `useMessages`, `useRefs`, `useChatSearch`, and typed
 *   hub action helpers without putting server data in React Query or Zustand.
 */
import {
  applyViewPatch,
  DEFAULT_COALESCE_MS,
  DEFAULT_FRESH_MS,
  DEFAULT_HISTORY_LIMIT,
  DEFAULT_SEARCH_LIMIT,
  viewKey,
  type BlobMetaSnapshot,
  type BotsListSnapshot,
  type ChatMessagesSnapshot,
  type ChatsSearchSnapshot,
  type ChatsSummarySnapshot,
  type ChatThreadsSnapshot,
  type DocCommentsSnapshot,
  type DocDetailSnapshot,
  type DocLogSnapshot,
  type FormDetailSnapshot,
  type HubAction,
  type HubActionResult,
  type NodesListSnapshot,
  type NodeSttSnapshot,
  type RefsBatchSnapshot,
  type RuntimesListSnapshot,
  type SearchResourcesSnapshot,
  type TaskDetailSnapshot,
  type TaskEventsSnapshot,
  type TasksListSnapshot,
  type TouchScope,
  type TunnelsDetailSnapshot,
  type TunnelsListSnapshot,
  type DocsListSnapshot,
  type ViewPatch,
  type ViewSnapshot,
  type ViewSnapshotFor,
  type ViewSpec,
} from "@axe-os/data-hub";
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { BotSummary, Chat, ChatEditBody, ChatMessage, ChatSearchKind, FormState, NodeSummary, ResolvedRef, RuntimesView, SearchFacet, SearchItem, SearchKind, SttView } from "../shared/api-types";
import type { AxeApi } from "../shared/ipc";
import { CAP } from "../shared/protocol";
import { unwrap, useAxe } from "./api";

/** A bot list read within this long is not read again (task 3729). */
export const BOTS_FRESH_MS = DEFAULT_FRESH_MS.bots;
/** Coalescing window for burst refresh triggers (⌘K, focus, reconnect). */
export const BOTS_REFRESH_DEBOUNCE_MS = DEFAULT_COALESCE_MS;
/** How often onboarding rereads nodes and runtimes. */
export const ONBOARDING_POLL_MS = 3000;
/** Messages per page: the latest on open, then older history. */
export const HISTORY_PAGE = DEFAULT_HISTORY_LIMIT;
/** How long a resolved ref is shown before a chip that mounts reads it again. */
export const REF_STALE_MS = DEFAULT_FRESH_MS.refs;
/** Whether message `m` has a thread with messages in it. */
export const hasReplies = (m: Pick<ChatMessage, "thread">) => (m.thread?.reply_count ?? 0) > 0;

function emptySnapshot(spec: ViewSpec): ViewSnapshot {
  switch (spec.kind) {
    case "chats.summary":
      return { kind: "chats.summary", status: "loading", chats: [], error: null };
    case "chats.search":
      return { kind: "chats.search", q: spec.q.trim(), chatKind: spec.chatKind ?? null, status: "loading", chats: [], next: null, loadingMore: false, error: null };
    case "chat.threads":
      return {
        kind: "chat.threads",
        parentChatId: spec.parentChatId,
        q: (spec.q ?? "").trim(),
        archived: spec.archived ?? false,
        status: "loading",
        chats: [],
        next: null,
        loadingMore: false,
        error: null,
      };
    case "search.resources":
      return { kind: "search.resources", q: spec.q.trim(), status: "loading", items: [], facets: {}, nextCursor: null, loadingMore: false, unsupported: false, error: null };
    case "chat.messages":
      return { kind: "chat.messages", chatId: spec.chatId, status: "loading", messages: [], hasMore: true, loadingOlder: false, error: null };
    case "refs.batch":
      return {
        kind: "refs.batch",
        status: spec.refs.length === 0 ? "ready" : "loading",
        refs: Object.fromEntries(spec.refs.map((r) => [r, undefined])),
        error: null,
      };
    case "bots.list":
      return { kind: "bots.list", status: "loading", bots: [], error: null };
    case "nodes.list":
      return { kind: "nodes.list", status: "loading", nodes: [], error: null };
    case "runtimes.list":
      return { kind: "runtimes.list", status: "loading", view: null, error: null };
    case "form.detail":
      return { kind: "form.detail", formId: spec.formId, status: "loading", form: undefined, error: null };
    case "node.stt":
      return { kind: "node.stt", node: spec.node, status: "loading", stt: null, error: null };
    case "doc.detail":
      return { kind: "doc.detail", path: spec.path, ...(spec.version ? { version: spec.version } : {}), status: "loading", doc: null, error: null };
    case "doc.log":
      return { kind: "doc.log", path: spec.path, status: "loading", versions: [], error: null };
    case "doc.comments":
      return { kind: "doc.comments", path: spec.path, ...(spec.version ? { version: spec.version } : {}), status: "loading", comments: null, error: null };
    case "blob.meta":
      return { kind: "blob.meta", sha256: spec.sha256, status: "loading", meta: null, error: null };
    case "task.detail":
      return { kind: "task.detail", taskId: spec.taskId, status: "loading", task: null, error: null };
    case "task.events":
      return { kind: "task.events", taskId: spec.taskId, status: "loading", events: [], error: null };
    case "task.runs":
      return { kind: "task.runs", taskId: spec.taskId, status: "loading", runs: [], error: null };
    case "run.meta":
      return { kind: "run.meta", runId: spec.runId, status: "loading", meta: null, error: null };
    case "run.log":
      return {
        kind: "run.log",
        runId: spec.runId,
        status: "loading",
        run: null,
        lines: [],
        pageStart: null,
        pageEnd: null,
        pageSize: 0,
        generation: null,
        beginning: false,
        full: false,
        finished: false,
        loadingMore: false,
        pruned: false,
        unavailable: null,
        retryable: false,
        error: null,
      };
    case "docs.list":
      return { kind: "docs.list", prefix: spec.prefix, status: "loading", docs: [], error: null };
    case "tasks.list":
      return { ...spec, status: "loading", tasks: [], total: 0, error: null };
    case "runs.list":
      return { ...spec, status: "loading", runs: [], error: null };
    case "asks.list":
      return { ...spec, status: "loading", asks: [], error: null };
    case "services.list":
      return { ...spec, status: "loading", services: [], error: null };
    case "service.logs":
      return { ...spec, status: "loading", log: null, error: null };
    case "node.metrics":
      return { ...spec, status: "loading", series: null, error: null };
    case "goals.list":
      return { ...spec, status: "loading", goals: [], error: null };
    case "routines.list":
      return { ...spec, status: "loading", routines: [], error: null };
    case "tunnels.list":
      return { kind: "tunnels.list", status: "loading", tunnels: [], error: null };
    case "tunnels.detail":
      return { kind: "tunnels.detail", tunnelId: spec.tunnelId, status: "loading", tunnel: null, error: null };
    case "stats.cost":
      return { ...spec, status: "loading", data: null, error: null };
    case "stats.history":
      return { kind: "stats.history", ...(spec.since ? { since: spec.since } : {}), ...(spec.until ? { until: spec.until } : {}), status: "loading", data: null, error: null };
    case "stats.attention":
      return { ...spec, status: "loading", data: null, error: null };
    case "stats.flow":
      return { kind: "stats.flow", ...(spec.since ? { since: spec.since } : {}), ...(spec.until ? { until: spec.until } : {}), status: "loading", data: null, error: null };
  }
}

type ViewEntry = {
  key: string;
  spec: ViewSpec;
  refCount: number;
  subId: string | null;
  rev: number;
  snapshot: ViewSnapshot;
  listeners: Set<() => void>;
  pausedListeners: Set<() => void>;
  pausedInMain: boolean;
  resyncing: boolean;
};

export class HubClient {
  private readonly api: AxeApi;
  private views = new Map<string, ViewEntry>();
  private bySubId = new Map<string, ViewEntry>();
  private orphanPatches = new Map<string, ViewPatch[]>();
  private emptyCache = new Map<string, ViewSnapshot>();
  private offPatch: (() => void) | null = null;

  constructor(api: AxeApi) {
    this.api = api;
  }

  private ensurePatchListener(): void {
    if (this.offPatch) return;
    this.offPatch = this.api.onHubPatch((patch) => this.handlePatch(patch));
  }

  private maybeStopPatchListener(): void {
    if (this.views.size === 0 && this.offPatch) {
      this.offPatch();
      this.offPatch = null;
      this.orphanPatches.clear();
    }
  }

  /** Subscribes to a deduplicated view by `ViewSpec`; `paused` when the listener starts out of sight. */
  subscribe(spec: ViewSpec, listener: () => void, paused = false): () => void {
    const key = viewKey(spec);
    let entry = this.views.get(key);
    if (!entry) {
      this.ensurePatchListener();
      entry = {
        key,
        spec,
        refCount: 0,
        subId: null,
        rev: 0,
        snapshot: emptySnapshot(spec),
        listeners: new Set(),
        pausedListeners: new Set(),
        pausedInMain: false,
        resyncing: false,
      };
      this.views.set(key, entry);
      this.startSubscription(entry);
    }
    entry.refCount++;
    entry.listeners.add(listener);
    if (paused) entry.pausedListeners.add(listener);
    this.syncPaused(entry);

    return () => {
      const cur = this.views.get(key);
      if (!cur) return;
      cur.listeners.delete(listener);
      cur.pausedListeners.delete(listener);
      cur.refCount--;
      if (cur.refCount <= 0) {
        this.views.delete(key);
        if (cur.subId) {
          this.bySubId.delete(cur.subId);
          this.orphanPatches.delete(cur.subId);
          this.api.hubUnsubscribe(cur.subId);
        }
        this.maybeStopPatchListener();
      } else {
        this.syncPaused(cur);
      }
    };
  }

  /** Marks one listener as paused/resumed; Main pauses the IPC sub when all listeners are paused. */
  setListenerPaused(spec: ViewSpec, listener: () => void, paused: boolean): void {
    const entry = this.views.get(viewKey(spec));
    if (!entry || !entry.listeners.has(listener)) return;
    if (paused) entry.pausedListeners.add(listener);
    else entry.pausedListeners.delete(listener);
    this.syncPaused(entry);
  }

  private syncPaused(entry: ViewEntry): void {
    const shouldPause = entry.listeners.size > 0 && entry.pausedListeners.size >= entry.listeners.size;
    if (shouldPause === entry.pausedInMain) return;
    entry.pausedInMain = shouldPause;
    if (entry.subId) this.api.hubSetPaused?.(entry.subId, shouldPause);
  }

  /** Returns the current revision number for a view spec. */
  getRev(spec: ViewSpec): number {
    return this.views.get(viewKey(spec))?.rev ?? 0;
  }

  /** Returns the current cached snapshot for `spec` (referentially stable for `useSyncExternalStore`). */
  getSnapshot<S extends ViewSpec>(spec: S): ViewSnapshotFor<S> {
    const key = viewKey(spec);
    const entry = this.views.get(key);
    if (entry) return entry.snapshot as ViewSnapshotFor<S>;
    let empty = this.emptyCache.get(key);
    if (!empty) {
      empty = emptySnapshot(spec);
      this.emptyCache.set(key, empty);
    }
    return empty as ViewSnapshotFor<S>;
  }

  /** Active deduplicated view count (for tests). */
  get activeViewCount(): number {
    return this.views.size;
  }

  private startSubscription(entry: ViewEntry): void {
    void this.api
      .hubSubscribe(entry.spec)
      .then((res) => {
        // Unmounted before subscribe resolved: release in Main immediately.
        if (this.views.get(entry.key) !== entry || entry.refCount <= 0) {
          if (res.ok) this.api.hubUnsubscribe(res.value.subId);
          return;
        }
        if (!res.ok) {
          entry.snapshot = { ...entry.snapshot, status: "error", error: res.error } as ViewSnapshot;
          this.notify(entry);
          return;
        }
        const { subId, rev, snapshot } = res.value;
        entry.subId = subId;
        entry.rev = rev;
        entry.snapshot = snapshot;
        this.bySubId.set(subId, entry);
        if (entry.pausedInMain) this.api.hubSetPaused?.(subId, true);
        this.notify(entry);

        // Drain any patches that raced ahead of the subscribe invoke reply.
        const queued = this.orphanPatches.get(subId);
        if (queued) {
          this.orphanPatches.delete(subId);
          for (const p of queued) this.applyToEntry(entry, p);
        }
      })
      .catch((e: unknown) => {
        if (this.views.get(entry.key) !== entry || entry.refCount <= 0) return;
        entry.snapshot = {
          ...entry.snapshot,
          status: "error",
          error: e instanceof Error ? e.message : String(e),
        } as ViewSnapshot;
        this.notify(entry);
      });
  }

  private handlePatch(patch: ViewPatch): void {
    const entry = this.bySubId.get(patch.subId);
    if (!entry) {
      if (this.views.size > 0) {
        const list = this.orphanPatches.get(patch.subId) ?? [];
        if (list.length < 16) {
          list.push(patch);
          this.orphanPatches.set(patch.subId, list);
        }
      }
      return;
    }
    this.applyToEntry(entry, patch);
  }

  private applyToEntry(entry: ViewEntry, patch: ViewPatch): void {
    if (patch.rev <= entry.rev) return;
    if (patch.kind === "snapshot") {
      entry.rev = patch.rev;
      entry.snapshot = patch.data;
      this.notify(entry);
      return;
    }
    if (patch.prevRev !== entry.rev) {
      this.triggerResync(entry);
      return;
    }
    try {
      entry.snapshot = applyViewPatch(entry.snapshot, patch);
      entry.rev = patch.rev;
      this.notify(entry);
    } catch {
      this.triggerResync(entry);
    }
  }

  private triggerResync(entry: ViewEntry): void {
    if (entry.resyncing || !entry.subId) return;
    entry.resyncing = true;
    const subId = entry.subId;
    void this.api
      .hubResync(subId)
      .then((res) => {
        entry.resyncing = false;
        if (this.bySubId.get(subId) !== entry) return;
        if (res.ok && res.value.rev >= entry.rev) {
          entry.rev = res.value.rev;
          entry.snapshot = res.value.snapshot;
          this.notify(entry);
        }
      })
      .catch(() => {
        entry.resyncing = false;
      });
  }

  private notify(entry: ViewEntry): void {
    for (const cb of entry.listeners) cb();
  }
}

const clients = new WeakMap<AxeApi, HubClient>();

export function hubClientFor(api: AxeApi): HubClient {
  let c = clients.get(api);
  if (!c) {
    c = new HubClient(api);
    clients.set(api, c);
  }
  return c;
}

/** Whether the tree below is on screen. False inside a canvas pane out of sight
 * (it stays mounted): its hub views pause and catch up once when shown. */
export const HubActiveContext = createContext(true);
export const useHubActive = () => useContext(HubActiveContext);

/** Subscribes a React component to a bounded hub view via `useSyncExternalStore`. */
export function useHubView<S extends ViewSpec>(spec: S | null): ViewSnapshotFor<S> | null {
  const api = useAxe();
  const client = hubClientFor(api);
  const active = useHubActive();
  const activeRef = useRef(active);
  const listenerRef = useRef<(() => void) | null>(null);

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!spec) return () => {};
      listenerRef.current = onStoreChange;
      return client.subscribe(spec, onStoreChange, !activeRef.current);
    },
    [client, spec],
  );

  useLayoutEffect(() => {
    activeRef.current = active;
    if (spec && listenerRef.current) client.setListenerPaused(spec, listenerRef.current, !active);
  }, [active, client, spec]);

  const getSnapshot = useCallback((): ViewSnapshotFor<S> | null => {
    if (!spec) return null;
    return client.getSnapshot(spec);
  }, [client, spec]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** Subscribes to `chats.summary` in the Main-hosted hub. */
export function useHubChats() {
  const api = useAxe();
  const spec = useMemo<ViewSpec>(() => ({ kind: "chats.summary" }), []);
  const snap = useHubView(spec) as ChatsSummarySnapshot;
  const refetch = useCallback(() => {
    api.hubTouch("chats", { force: true });
  }, [api]);
  const data = snap.status === "ready" || snap.chats.length > 0 ? snap.chats : undefined;
  return {
    data,
    /** The whole list has loaded (not a stale list while reloading). */
    isReady: snap.status === "ready",
    isPending: snap.status === "idle" || (snap.status === "loading" && snap.chats.length === 0),
    isError: snap.status === "error",
    error: snap.error ? new Error(snap.error) : null,
    refetch,
  };
}

/** Subscribes to `chat.messages` in the Main-hosted hub. */
export function useHubMessages(chatId: number | null, limit = DEFAULT_HISTORY_LIMIT) {
  const api = useAxe();
  const spec = useMemo<ViewSpec | null>(
    () => (chatId !== null ? { kind: "chat.messages", chatId, limit } : null),
    [chatId, limit],
  );
  const snap = useHubView(spec) as ChatMessagesSnapshot | null;
  const refetch = useCallback(() => {
    if (chatId !== null) api.hubTouch({ kind: "chat.messages", chatId }, { force: true });
  }, [api, chatId]);
  if (!snap) {
    return {
      data: undefined as ChatMessage[] | undefined,
      isPending: false,
      isError: false,
      error: null as Error | null,
      hasMore: false,
      loadingOlder: false,
      refetch,
    };
  }
  const data = snap.status === "ready" || snap.messages.length > 0 ? snap.messages : undefined;
  return {
    data,
    isPending: snap.status === "idle" || (snap.status === "loading" && snap.messages.length === 0),
    isError: snap.status === "error",
    error: snap.error ? new Error(snap.error) : null,
    hasMore: snap.hasMore,
    loadingOlder: snap.loadingOlder,
    refetch,
  };
}

/** Subscribes to `refs.batch` in the Main-hosted hub. */
export function useHubRefs(refs: string[]): Map<string, ResolvedRef | null | undefined> {
  const sortedKey = useMemo(() => JSON.stringify([...new Set(refs)].sort()), [refs]);
  const spec = useMemo<ViewSpec | null>(() => {
    const list = JSON.parse(sortedKey) as string[];
    return list.length > 0 ? { kind: "refs.batch", refs: list } : null;
  }, [sortedKey]);
  const snap = useHubView(spec) as RefsBatchSnapshot | null;
  return useMemo(() => {
    const map = new Map<string, ResolvedRef | null | undefined>();
    for (const r of refs) {
      map.set(r, snap ? snap.refs[r] : undefined);
    }
    return map;
  }, [refs, snap]);
}

/**
 * Subscribes to `chats.search` in the Main-hosted hub with 200 ms typing
 * debounce, keeping the previous query's list visible until the new query's
 * first page arrives, and paginating via `loadMoreChats`.
 */
export function useHubChatSearch(query: string, debounceMs = 200, limit = DEFAULT_SEARCH_LIMIT, chatKind?: ChatSearchKind, enabled = true) {
  const api = useAxe();
  const trimmed = query.trim();
  const requestedKind = chatKind ?? null;
  const [debounced, setDebounced] = useState<{ q: string; chatKind: ChatSearchKind | null }>({ q: trimmed, chatKind: requestedKind });

  useEffect(() => {
    if (!enabled || !trimmed) return;
    const t = setTimeout(() => setDebounced({ q: trimmed, chatKind: requestedKind }), debounceMs);
    return () => clearTimeout(t);
  }, [enabled, trimmed, requestedKind, debounceMs]);

  const activeQ = trimmed === "" ? "" : debounced.q;
  const activeKind = trimmed === "" ? requestedKind : debounced.chatKind;
  const spec = useMemo<ViewSpec | null>(
    () =>
      enabled
        ? activeKind
          ? { kind: "chats.search", q: activeQ, chatKind: activeKind, limit }
          : { kind: "chats.search", q: activeQ, limit }
        : null,
    [enabled, activeQ, activeKind, limit],
  );
  const snap = useHubView(spec) as ChatsSearchSnapshot | null;

  // Keep the last settled snapshot visible while a new query is debouncing or loading.
  const [settled, setSettled] = useState<ChatsSearchSnapshot | null>(null);
  if (!enabled && settled !== null) {
    setSettled(null);
  }
  const currentReady = snap !== null && (snap.status === "ready" || snap.status === "error");
  if (enabled && currentReady && settled !== snap) {
    setSettled(snap);
  }
  const shown = enabled ? (currentReady ? snap : (settled ?? snap)) : null;

  const more = useCallback(() => {
    if (!enabled || trimmed !== activeQ || requestedKind !== activeKind) return;
    if (!snap || snap.status !== "ready" || !snap.next || snap.loadingMore) return;
    void api.hubAction({ type: "loadMoreChats", q: activeQ, ...(activeKind ? { chatKind: activeKind } : {}), limit });
  }, [api, enabled, trimmed, activeQ, requestedKind, activeKind, snap, limit]);

  return {
    q: shown?.q ?? activeQ,
    chatKind: shown?.chatKind ?? activeKind,
    chats: shown?.chats ?? [],
    next: shown?.next ?? null,
    loaded: shown ? shown.status === "ready" || shown.status === "error" : false,
    loading: enabled && (!currentReady || trimmed !== activeQ || requestedKind !== activeKind),
    loadingMore: shown?.loadingMore ?? false,
    error: shown?.error ?? null,
    more,
  };
}

/**
 * Subscribes to `chat.threads` in the Main-hosted hub for a single parent chat
 * with optional search query debounce, `archived` toggle, and cursor pagination
 * via `loadMoreThreads`. Passing `parentChatId = null` or `enabled = false`
 * avoids subscribing or fetching.
 */
export function useHubChatThreads(
  parentChatId: number | null,
  opts: { q?: string; archived?: boolean; limit?: number; debounceMs?: number; enabled?: boolean } = {},
) {
  const api = useAxe();
  const { q = "", archived = false, limit = DEFAULT_SEARCH_LIMIT, debounceMs = 200, enabled = true } = opts;
  const trimmed = q.trim();
  const [debouncedQ, setDebouncedQ] = useState(trimmed);

  useEffect(() => {
    if (!trimmed) return;
    const t = setTimeout(() => setDebouncedQ(trimmed), debounceMs);
    return () => clearTimeout(t);
  }, [trimmed, debounceMs]);

  const activeQ = trimmed === "" ? "" : debouncedQ;
  const spec = useMemo<ViewSpec | null>(
    () =>
      enabled && parentChatId !== null
        ? {
            kind: "chat.threads",
            parentChatId,
            ...(activeQ ? { q: activeQ } : {}),
            ...(archived ? { archived: true } : {}),
            limit,
          }
        : null,
    [enabled, parentChatId, activeQ, archived, limit],
  );
  const snap = useHubView(spec) as ChatThreadsSnapshot | null;

  const [settled, setSettled] = useState<{ parentChatId: number; snap: ChatThreadsSnapshot } | null>(null);
  const currentReady = !!snap && (snap.status === "ready" || snap.status === "error");
  if (currentReady && parentChatId !== null && settled?.snap !== snap) {
    setSettled({ parentChatId, snap });
  }
  const shown = currentReady ? snap : settled?.parentChatId === parentChatId ? settled.snap : snap;

  const more = useCallback(() => {
    if (!enabled || parentChatId === null || trimmed !== activeQ) return;
    if (!snap || snap.status !== "ready" || !snap.next || snap.loadingMore) return;
    void api.hubAction({
      type: "loadMoreThreads",
      parentChatId,
      ...(activeQ ? { q: activeQ } : {}),
      ...(archived ? { archived: true } : {}),
      limit,
    });
  }, [api, enabled, parentChatId, trimmed, activeQ, archived, limit, snap]);

  return {
    chats: shown?.chats ?? [],
    next: shown?.next ?? null,
    loaded: !!shown && (shown.status === "ready" || shown.status === "error"),
    loading: enabled && parentChatId !== null && (!currentReady || trimmed !== activeQ),
    loadingMore: shown?.loadingMore ?? false,
    error: shown?.error ?? null,
    more,
  };
}

/**
 * Subscribes to `search.resources` in the Main-hosted hub for inline `@` mentions:
 * 0 ms debounce for bare `@` (contextual recents), 120 ms debounce for typed queries,
 * keeping the last settled snapshot visible while typing to avoid flicker.
 */
export function useHubResourceSearch(opts: {
  enabled: boolean;
  q: string;
  kinds?: SearchKind[];
  scope?: string;
  limit?: number;
  debounceMs?: number;
  allowEmpty?: boolean;
}) {
  const api = useAxe();
  const { enabled, q, kinds, scope, limit, debounceMs = 120, allowEmpty = true } = opts;
  const trimmed = q.trim();
  const kindsKey = kinds && kinds.length > 0 ? [...new Set(kinds)].join(",") : "";
  const [debounced, setDebounced] = useState<{ q: string; kindsKey: string }>({ q: trimmed, kindsKey });

  useEffect(() => {
    if (!enabled || trimmed === "") return;
    const t = setTimeout(() => setDebounced({ q: trimmed, kindsKey }), debounceMs);
    return () => clearTimeout(t);
  }, [enabled, trimmed, kindsKey, debounceMs]);

  const activeQ = trimmed === "" ? "" : debounced.q;
  const activeKindsKey = trimmed === "" ? kindsKey : debounced.kindsKey;
  const activeKinds = useMemo<SearchKind[] | undefined>(() => {
    return activeKindsKey ? (activeKindsKey.split(",") as SearchKind[]) : undefined;
  }, [activeKindsKey]);

  const spec = useMemo<ViewSpec | null>(() => {
    if (!enabled) return null;
    if (!allowEmpty && activeQ === "") return null;
    return {
      kind: "search.resources",
      q: activeQ,
      ...(activeKinds ? { kinds: activeKinds } : {}),
      ...(scope ? { scope } : {}),
      ...(limit !== undefined ? { limit } : {}),
    };
  }, [enabled, allowEmpty, activeQ, activeKinds, scope, limit]);

  const snap = useHubView(spec) as SearchResourcesSnapshot | null;
  const [settled, setSettled] = useState<{ kindsKey: string; snap: SearchResourcesSnapshot } | null>(null);

  if (!enabled && settled !== null) {
    setSettled(null);
  }
  const currentReady = snap !== null && (snap.status === "ready" || snap.status === "error");
  if (enabled && currentReady && (settled?.snap !== snap || settled?.kindsKey !== activeKindsKey)) {
    setSettled({ kindsKey: activeKindsKey, snap });
  }
  const shownEntry = enabled ? (currentReady ? { kindsKey: activeKindsKey, snap } : settled ?? (snap ? { kindsKey: activeKindsKey, snap } : null)) : null;
  const shown = shownEntry?.snap ?? null;
  const shownKindsKey = shownEntry?.kindsKey ?? activeKindsKey;

  const hasMore = useMemo(() => {
    if (!shown || shown.status !== "ready" || shown.unsupported) return false;
    if (shown.nextCursor) return true;
    return Object.values(shown.facets).some((f) => f.has_more && !!f.next_cursor);
  }, [shown]);

  const more = useCallback(() => {
    if (!enabled || trimmed !== activeQ || kindsKey !== activeKindsKey) return;
    if (!snap || snap.status !== "ready" || snap.unsupported || snap.loadingMore) return;
    const canMore = !!snap.nextCursor || Object.values(snap.facets).some((f) => f.has_more && !!f.next_cursor);
    if (!canMore) return;
    void api.hubAction({
      type: "loadMoreResources",
      q: activeQ,
      ...(activeKinds ? { kinds: activeKinds } : {}),
      ...(scope ? { scope } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
  }, [api, enabled, trimmed, activeQ, kindsKey, activeKindsKey, snap, activeKinds, scope, limit]);

  return {
    q: shown?.q ?? activeQ,
    kindsKey: shownKindsKey,
    items: (shown?.items ?? []) as SearchItem[],
    facets: (shown?.facets ?? {}) as Record<string, SearchFacet>,
    hasMore,
    loadingMore: shown?.loadingMore ?? false,
    unsupported: shown?.unsupported ?? false,
    loaded: shown ? shown.status === "ready" || shown.status === "error" : false,
    loading: enabled && (!currentReady || trimmed !== activeQ || kindsKey !== activeKindsKey),
    error: shown?.error ?? null,
    more,
  };
}

/** Sends a `hub:touch` trigger to Main. */
export function useHubTouch() {
  const api = useAxe();
  return useCallback(
    (scope: TouchScope, opts?: { force?: boolean }) => {
      api.hubTouch(scope, opts);
    },
    [api],
  );
}

/** Whether the connected server advertises live multiplexed topic frames (`CAP.topics`). */
function useTopicsLive(): boolean {
  const api = useAxe();
  const [live, setLive] = useState(false);
  useEffect(() => {
    let active = true;
    void api.getState().then((s) => {
      if (active) setLive(s.capabilities.includes(CAP.topics));
    });
    const off = api.onState((s) => setLive(s.capabilities.includes(CAP.topics)));
    return () => {
      active = false;
      off();
    };
  }, [api]);
  return live;
}

/** Subscribes to `bots.list` in the Main-hosted hub. When `poll` is true (empty server waiting for first bot) and the server lacks live topic frames, refreshes every 5 s. */
export function useHubBots(enabled = true, poll = false) {
  const api = useAxe();
  const active = useHubActive();
  const topicsLive = useTopicsLive();
  const spec = useMemo<ViewSpec | null>(() => (enabled ? { kind: "bots.list" } : null), [enabled]);
  const snap = useHubView(spec) as BotsListSnapshot | null;
  useEffect(() => {
    if (!active || !enabled || !poll || topicsLive) return;
    const t = setInterval(() => api.hubTouch("bots", { force: true }), 5000);
    return () => clearInterval(t);
  }, [api, active, enabled, poll, topicsLive]);
  const refetch = useCallback(() => {
    api.hubTouch("bots", { force: true });
  }, [api]);
  const data: BotSummary[] | undefined = snap && (snap.status === "ready" || snap.bots.length > 0) ? snap.bots : undefined;
  return {
    data,
    isPending: !snap ? false : snap.status === "idle" || (snap.status === "loading" && snap.bots.length === 0),
    isError: snap?.status === "error",
    error: snap?.error ? new Error(snap.error) : null,
    refetch,
  };
}

/** Subscribes to `nodes.list` in the Main-hosted hub; skips periodic polling when the server pushes live topic frames. */
export function useHubNodes(enabled = true, pollMs: number | false = ONBOARDING_POLL_MS) {
  const api = useAxe();
  const active = useHubActive();
  const topicsLive = useTopicsLive();
  const spec = useMemo<ViewSpec | null>(() => (enabled ? { kind: "nodes.list" } : null), [enabled]);
  const snap = useHubView(spec) as NodesListSnapshot | null;
  useEffect(() => {
    if (!active || !enabled || !pollMs || topicsLive) return;
    const t = setInterval(() => api.hubTouch("nodes", { force: true }), pollMs);
    return () => clearInterval(t);
  }, [api, active, enabled, pollMs, topicsLive]);
  const refetch = useCallback(() => {
    api.hubTouch("nodes", { force: true });
  }, [api]);
  const data: NodeSummary[] | undefined = snap && (snap.status === "ready" || snap.nodes.length > 0) ? snap.nodes : undefined;
  return {
    data,
    isPending: !snap ? false : snap.status === "idle" || (snap.status === "loading" && snap.nodes.length === 0),
    isError: snap?.status === "error",
    error: snap?.error ? new Error(snap.error) : null,
    refetch,
  };
}

/** Subscribes to `runtimes.list` in the Main-hosted hub; skips periodic polling when the server pushes live topic frames. */
export function useHubRuntimes(enabled = true, pollMs: number | false = ONBOARDING_POLL_MS) {
  const api = useAxe();
  const active = useHubActive();
  const topicsLive = useTopicsLive();
  const spec = useMemo<ViewSpec | null>(() => (enabled ? { kind: "runtimes.list" } : null), [enabled]);
  const snap = useHubView(spec) as RuntimesListSnapshot | null;
  useEffect(() => {
    if (!active || !enabled || !pollMs || topicsLive) return;
    const t = setInterval(() => api.hubTouch("runtimes", { force: true }), pollMs);
    return () => clearInterval(t);
  }, [api, active, enabled, pollMs, topicsLive]);
  const refetch = useCallback(() => {
    api.hubTouch("runtimes", { force: true });
  }, [api]);
  const data: RuntimesView | undefined = snap?.view ?? undefined;
  return {
    data,
    isPending: !snap ? false : snap.status === "idle" || (snap.status === "loading" && !snap.view),
    isError: snap?.status === "error",
    error: snap?.error ? new Error(snap.error) : null,
    refetch,
  };
}

/** Subscribes to `form.detail` in the Main-hosted hub (status metadata only; sealing stays in renderer). */
export function useHubForm(formId: string | null) {
  const api = useAxe();
  const spec = useMemo<ViewSpec | null>(() => (formId ? { kind: "form.detail", formId } : null), [formId]);
  const snap = useHubView(spec) as FormDetailSnapshot | null;
  const refetch = useCallback(() => {
    if (formId) api.hubTouch({ kind: "form.detail", formId }, { force: true });
  }, [api, formId]);
  const data: FormState | undefined = snap ? snap.form : undefined;
  return {
    data,
    isPending: !snap ? false : snap.status === "idle" || snap.status === "loading",
    isError: snap?.status === "error",
    error: snap?.error ? new Error(snap.error) : null,
    refetch,
  };
}

/** Subscribes to `node.stt` in the Main-hosted hub, polling while a model is downloading. */
export function useHubNodeStt(node: string | null, pollMs = 1000) {
  const api = useAxe();
  const active = useHubActive();
  const spec = useMemo<ViewSpec | null>(() => (node ? { kind: "node.stt", node } : null), [node]);
  const snap = useHubView(spec) as NodeSttSnapshot | null;
  const downloading = !!snap?.stt?.models.some((m) => m.status === "downloading");
  useEffect(() => {
    if (!active || !node || !downloading || !pollMs) return;
    const t = setInterval(() => api.hubTouch({ kind: "node.stt", node }, { force: true }), pollMs);
    return () => clearInterval(t);
  }, [api, active, node, downloading, pollMs]);
  const refetch = useCallback(() => {
    if (node) api.hubTouch({ kind: "node.stt", node }, { force: true });
  }, [api, node]);
  const data: SttView | undefined = snap?.stt ?? undefined;
  return {
    data,
    isPending: !snap ? false : snap.status === "idle" || (snap.status === "loading" && !snap.stt),
    isError: snap?.status === "error",
    error: snap?.error ? new Error(snap.error) : null,
    refetch,
  };
}

/** Executes a typed `hub:action` in Main. */
export function hubAction<A extends HubAction>(api: AxeApi, action: A): Promise<HubActionResult<A>> {
  return api.hubAction(action);
}

/** Loads older messages in Main until `targetId` is present or history ends. */
export async function hubLoadUntil(api: AxeApi, chatId: number, targetId: number): Promise<boolean> {
  const res = await api.hubAction({ type: "loadMessagesUntil", chatId, targetId });
  return res.ok ? res.value.found : false;
}

/** Opens (or finds) the thread of message `m` via the Main hub. */
export async function hubThreadOf(api: AxeApi, chatId: number, msgId: number): Promise<Chat> {
  return unwrap(api.hubAction({ type: "openThread", chatId, msgId }));
}

/** Updates a chat/thread's title, wake policy, or archive state via the Main hub. */
export async function hubUpdateChat(api: AxeApi, chatId: number, body: ChatEditBody): Promise<Chat> {
  return unwrap(api.hubAction({ type: "updateChat", chatId, body }));
}

/** Subscribes to `doc.detail` via the Main-hosted data hub. */
export function useHubDoc(path: string | null, version?: string) {
  const spec = useMemo<ViewSpec | null>(() => (path ? { kind: "doc.detail", path, ...(version ? { version } : {}) } : null), [path, version]);
  return useHubView(spec) as DocDetailSnapshot | null;
}

/** Subscribes to `doc.log` via the Main-hosted data hub. */
export function useHubDocLog(path: string | null) {
  const spec = useMemo<ViewSpec | null>(() => (path ? { kind: "doc.log", path } : null), [path]);
  return useHubView(spec) as DocLogSnapshot | null;
}

/** Subscribes to `doc.comments` via the Main-hosted data hub. */
export function useHubDocComments(path: string | null, version?: string) {
  const spec = useMemo<ViewSpec | null>(() => (path ? { kind: "doc.comments", path, ...(version ? { version } : {}) } : null), [path, version]);
  return useHubView(spec) as DocCommentsSnapshot | null;
}

/** Subscribes to `blob.meta` via the Main-hosted data hub. */
export function useHubBlobMeta(sha256: string | null) {
  const spec = useMemo<ViewSpec | null>(() => (sha256 ? { kind: "blob.meta", sha256: sha256.toLowerCase() } : null), [sha256]);
  return useHubView(spec) as BlobMetaSnapshot | null;
}

/** Subscribes to `task.detail` via the Main-hosted data hub. */
export function useHubTask(taskId: number | null) {
  const spec = useMemo<ViewSpec | null>(() => (taskId && taskId > 0 ? { kind: "task.detail", taskId } : null), [taskId]);
  return useHubView(spec) as TaskDetailSnapshot | null;
}

/** Subscribes to `task.events` via the Main-hosted data hub. */
export function useHubTaskEvents(taskId: number | null) {
  const spec = useMemo<ViewSpec | null>(() => (taskId && taskId > 0 ? { kind: "task.events", taskId } : null), [taskId]);
  return useHubView(spec) as TaskEventsSnapshot | null;
}

/** Subscribes to `tasks.list` via the Main-hosted data hub. */
export function useHubTasksList(state?: string) {
  const spec = useMemo<ViewSpec>(() => ({ kind: "tasks.list", ...(state ? { state } : {}) }), [state]);
  return useHubView(spec) as TasksListSnapshot;
}

/** Subscribes to `docs.list` (docs under `prefix`) via the Main-hosted data hub. */
export function useHubDocsList(prefix: string | null) {
  const spec = useMemo<ViewSpec | null>(() => (prefix ? { kind: "docs.list", prefix } : null), [prefix]);
  return useHubView(spec) as DocsListSnapshot | null;
}

/** Subscribes to `tunnels.list` via the Main-hosted data hub. */
export function useHubTunnelsList() {
  const spec = useMemo<ViewSpec>(() => ({ kind: "tunnels.list" }), []);
  return useHubView(spec) as TunnelsListSnapshot;
}

/** Subscribes to `tunnels.detail` via the Main-hosted data hub. */
export function useHubTunnel(tunnelId: string | null) {
  const spec = useMemo<ViewSpec | null>(() => (tunnelId ? { kind: "tunnels.detail", tunnelId } : null), [tunnelId]);
  return useHubView(spec) as TunnelsDetailSnapshot | null;
}
