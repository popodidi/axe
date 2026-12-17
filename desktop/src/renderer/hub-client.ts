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
  DEFAULT_HISTORY_LIMIT,
  DEFAULT_SEARCH_LIMIT,
  viewKey,
  type ChatMessagesSnapshot,
  type ChatsSearchSnapshot,
  type ChatsSummarySnapshot,
  type HubAction,
  type HubActionResult,
  type RefsBatchSnapshot,
  type TouchScope,
  type ViewPatch,
  type ViewSnapshot,
  type ViewSnapshotFor,
  type ViewSpec,
} from "@axe-os/data-hub";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { Chat, ChatMessage, ResolvedRef } from "../shared/api-types";
import type { AxeApi } from "../shared/ipc";
import { unwrap, useAxe } from "./api";

function emptySnapshot(spec: ViewSpec): ViewSnapshot {
  switch (spec.kind) {
    case "chats.summary":
      return { kind: "chats.summary", status: "loading", chats: [], error: null };
    case "chats.search":
      return { kind: "chats.search", q: spec.q.trim(), status: "loading", chats: [], next: null, loadingMore: false, error: null };
    case "chat.messages":
      return { kind: "chat.messages", chatId: spec.chatId, status: "loading", messages: [], hasMore: true, loadingOlder: false, error: null };
    case "refs.batch":
      return {
        kind: "refs.batch",
        status: spec.refs.length === 0 ? "ready" : "loading",
        refs: Object.fromEntries(spec.refs.map((r) => [r, undefined])),
        error: null,
      };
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

  /** Subscribes to a deduplicated view by `ViewSpec`. */
  subscribe(spec: ViewSpec, listener: () => void): () => void {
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
        resyncing: false,
      };
      this.views.set(key, entry);
      this.startSubscription(entry);
    }
    entry.refCount++;
    entry.listeners.add(listener);

    return () => {
      const cur = this.views.get(key);
      if (!cur) return;
      cur.listeners.delete(listener);
      cur.refCount--;
      if (cur.refCount <= 0) {
        this.views.delete(key);
        if (cur.subId) {
          this.bySubId.delete(cur.subId);
          this.orphanPatches.delete(cur.subId);
          this.api.hubUnsubscribe(cur.subId);
        }
        this.maybeStopPatchListener();
      }
    };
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

/** Subscribes a React component to a bounded hub view via `useSyncExternalStore`. */
export function useHubView<S extends ViewSpec>(spec: S | null): ViewSnapshotFor<S> | null {
  const api = useAxe();
  const client = hubClientFor(api);

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!spec) return () => {};
      return client.subscribe(spec, onStoreChange);
    },
    [client, spec],
  );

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
export function useHubChatSearch(query: string, debounceMs = 200, limit = DEFAULT_SEARCH_LIMIT) {
  const api = useAxe();
  const trimmed = query.trim();
  const [debouncedQ, setDebouncedQ] = useState(trimmed);

  useEffect(() => {
    if (!trimmed) return;
    const t = setTimeout(() => setDebouncedQ(trimmed), debounceMs);
    return () => clearTimeout(t);
  }, [trimmed, debounceMs]);

  const activeQ = trimmed === "" ? "" : debouncedQ;
  const spec = useMemo<ViewSpec>(() => ({ kind: "chats.search", q: activeQ, limit }), [activeQ, limit]);
  const snap = useHubView(spec) as ChatsSearchSnapshot;

  // Keep the last settled snapshot visible while a new query is debouncing or loading.
  const [settled, setSettled] = useState<ChatsSearchSnapshot | null>(null);
  const currentReady = snap.status === "ready" || snap.status === "error";
  if (currentReady && settled !== snap) {
    setSettled(snap);
  }
  const shown = currentReady ? snap : (settled ?? snap);

  const more = useCallback(() => {
    if (trimmed !== activeQ) return;
    if (snap.status !== "ready" || !snap.next || snap.loadingMore) return;
    void api.hubAction({ type: "loadMoreChats", q: activeQ, limit });
  }, [api, trimmed, activeQ, snap.status, snap.next, snap.loadingMore, limit]);

  return {
    q: shown.q,
    chats: shown.chats,
    next: shown.next,
    loaded: shown.status === "ready" || shown.status === "error",
    error: shown.error,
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
