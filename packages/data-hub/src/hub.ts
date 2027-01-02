/**
 * `AxeDataHub`: plain TypeScript normalized client-side store for axe chats,
 * messages, threads, and refs. Zero React or Electron dependencies.
 *
 * - Normalized entity tables (`chats`, `messages`, `refs`) + collection indices.
 * - Monotonic `epoch` (bumped on profile/node reset and WS resync) + `liveSeq`
 *   guard so stale REST responses never overwrite newer WS deltas and late
 *   old-profile responses are dropped.
 * - Paused views (`setPaused`): a view nobody can see keeps its data but
 *   triggers no request, and catches up at most once when resumed.
 * - Stale-while-revalidate freshness + debounced `touch()` coalescing (`250 ms`).
 * - Observer-aware LRU eviction (`30 s` linger) for unbounded slices.
 * - Bounded view projections (`chats.summary`, `chats.search`, `chat.messages`,
 *   `refs.batch`) with monotonic per-subscription `rev`.
 */
import {
  flagsOf,
  isReadOnly,
  RESOLVE_CAP,
  type BotSummary,
  type Chat,
  type ChatMessage,
  type ChatQuery,
  type ChatSearchKind,
  type FormState,
  type FormSubmitted,
  type InboxArchiveBody,
  type InboxArchived,
  type InboxEvents,
  type InboxGroup,
  type InboxList,
  type InboxReadBody,
  type InboxReadResult,
  type InboxUnarchiveResult,
  type InboxUnreadBody,
  type InboxUnreadResult,
  type NodeSummary,
  type Pin,
  type PinList,
  type ResolvedRef,
  type Result,
  type RunLogLine,
  type RunLogPage,
  type RunLogQuery,
  type RunLogReply,
  type RuntimesView,
  type SearchFacet,
  type SearchItem,
  type SearchKind,
  type SttView,
  type BotRun,
  type TaskRun,
} from "@axe-os/api-types";
import { viewKey } from "./diff";
import { CHANGED, changedParts, MANAGE_SCOPES, SAVES, type ManageAction, type ManageScope } from "./manage";
import { routineRuns, routineSummaries, serviceLogFrom, serviceSummaries, sortGoals } from "./ops-lists";
import { DEFAULT_RUNS_LIMIT, mergeRuns, sortAsks } from "./runs-list";
import { selectTasks, tasksListFetchKey } from "./tasks-list";
import { TOPIC_PACE_MS, serverSeqForKind, viewsOf } from "./topics";
import { SyncTracker } from "./sync";
import {
  DEFAULT_PREFETCH_DELAY_MS,
  PREFETCH_CHAT_MESSAGES_LIMIT,
  PREFETCH_MAX_FILE_BYTES,
  extractPrefetchTargets,
  recentChatsForPrefetch,
} from "./prefetch";
import {
  isNeverStoredView,
  statsFallbackMatcher,
  STORE_MAX_TEXT_BYTES,
  STORE_VIEW_WRITE_COALESCE_MS,
  utf8Bytes,
  type HubStore,
  type StoredView,
} from "./store";
import type {
  AxeTransport,
  BlobMetaSnapshot,
  BotDetailSnapshot,
  BotsListSnapshot,
  ChatMessagesSnapshot,
  ChatsSearchSnapshot,
  ChatsSummarySnapshot,
  ChatThreadsSnapshot,
  DocCommentsSnapshot,
  DocDetailSnapshot,
  DocLogSnapshot,
  DocsListSnapshot,
  FormDetailSnapshot,
  HubAction,
  HubActionResult,
  HubClock,
  HubEvent,
  HubLink,
  HubOptions,
  LinkState,
  SyncState,
  NodeDetailSnapshot,
  NodeLogsSnapshot,
  NodesListSnapshot,
  PinsListSnapshot,
  InboxListSnapshot,
  NodeSttSnapshot,
  RefsBatchSnapshot,
  RulesListSnapshot,
  RunKey,
  RunLogSnapshot,
  RunMetaSnapshot,
  RunSource,
  RunsListItem,
  RunsListSnapshot,
  AsksListSnapshot,
  ServicesListSnapshot,
  ServiceLogsSnapshot,
  NodeMetricsSnapshot,
  GoalsListSnapshot,
  RoutinesListSnapshot,
  RoutineTasksSnapshot,
  RuntimesListSnapshot,
  SearchResourcesSnapshot,
  StatsAttentionSnapshot,
  StatsCostSnapshot,
  StatsFlowSnapshot,
  StatsHistorySnapshot,
  TaskDetailSnapshot,
  TaskEventsSnapshot,
  TaskRunsSnapshot,
  TasksListSnapshot,
  TouchScope,
  TunnelsDetailSnapshot,
  TunnelsListSnapshot,
  ViewSnapshot,
  ViewSnapshotFor,
  ViewSpec,
  ViewStatus,
} from "./types";

export const DEFAULT_FRESH_MS = {
  chats: Infinity,
  messages: Infinity,
  refs: 60_000,
  search: 0,
  resourceSearch: 15_000,
  bots: 30_000,
  nodes: 15_000,
  runtimes: 15_000,
  forms: 15_000,
  nodeStt: 15_000,
  docs: 15_000,
  blobs: 60_000,
  tasks: 15_000,
  tunnels: 15_000,
  pins: 60_000,
  inbox: 15_000,
  stats: 30_000,
} as const;

export const DEFAULT_COALESCE_MS = 250;
export const DEFAULT_LINGER_MS = 30_000;
export const DEFAULT_HISTORY_LIMIT = 100;
export const DEFAULT_SEARCH_LIMIT = 50;

const realClock: HubClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

const HUB_EVENTS = new Set<string>([
  "resync",
  "sync_hello",
  "topics_changed",
  "message",
  "message_updated",
  "message_deleted",
  "chat_changed",
  "chat_removed",
  "thread_created",
  "read_cursor_updated",
  "context_state_changed",
] satisfies HubEvent["type"][]);

type SliceFreshness = {
  /** Timestamp of the last successful load (never overwritten by `STALE`). */
  lastLoadedAt?: number;
  /** The last refresh failed while keeping previously loaded data. */
  failedRefresh?: boolean;
  /** Server topic change number from BEFORE this slice was requested (Rule 2). */
  seen?: number | null;
};

type ThreadCounts = NonNullable<Chat["thread_summary"]>;

type EntityRecord<T> = {
  data: T;
  rev: number;
  liveRev: number;
};

type RefRecord = SliceFreshness & {
  data: ResolvedRef | null | undefined;
  updatedAt: number;
  rev: number;
  status: ViewStatus;
  error: string | null;
  refCount: number;
  lastUnobservedAt: number | null;
};

type ResourceSearchSlice = SliceFreshness & {
  key: string;
  q: string;
  kinds?: SearchKind[];
  scope?: string;
  limit?: number;
  items: SearchItem[];
  facets: Record<string, SearchFacet>;
  nextCursor: string | null;
  loadingMore: boolean;
  status: ViewStatus;
  error: string | null;
  updatedAt: number;
  rev: number;
  inFlight: InFlight | null;
  refCount: number;
  lastUnobservedAt: number | null;
};

type InFlight = {
  /** A change arrived for an unobserved slice after this request left: its answer may predate it. */
  missed?: boolean;
  epoch: number;
  startSeq: number;
  controller: AbortController;
  promise: Promise<void>;
};

type ChatsListSlice = SliceFreshness & {
  /** The last complete answer included archived conversations. */
  archived?: boolean;
  ids: number[];
  status: ViewStatus;
  error: string | null;
  updatedAt: number;
  rev: number;
  inFlight: (InFlight & { archived: boolean }) | null;
  refCount: number;
};

type MessagesSlice = SliceFreshness & {
  chatId: number;
  limit: number;
  ids: number[];
  status: ViewStatus;
  error: string | null;
  hasMore: boolean;
  loadingOlder: boolean;
  /** That load. */
  older: Promise<Result<{ loaded: number; hasMore: boolean }>> | null;
  /** Those with maybe something missing after them: gone with the next page, unless it has them. */
  apart: Set<number>;
  /** Nothing is missing between those: with one of them on the next page they all stay. */
  joins: boolean;
  /** Messages it did not have that got a reply while a page was on its way. */
  replied: Set<number>;
  updatedAt: number;
  rev: number;
  inFlight: InFlight | null;
  refCount: number;
  lastUnobservedAt: number | null;
};

type SearchSlice = SliceFreshness & {
  key: string;
  q: string;
  chatKind: ChatSearchKind | null;
  limit: number;
  ids: number[];
  next: string | null;
  status: ViewStatus;
  loadingMore: boolean;
  error: string | null;
  updatedAt: number;
  rev: number;
  inFlight: InFlight | null;
  refCount: number;
  lastUnobservedAt: number | null;
};

type ThreadSlice = SliceFreshness & {
  key: string;
  parentChatId: number;
  q: string;
  archived: boolean;
  limit: number;
  ids: number[];
  next: string | null;
  status: ViewStatus;
  loadingMore: boolean;
  error: string | null;
  updatedAt: number;
  rev: number;
  inFlight: InFlight | null;
  refCount: number;
  lastUnobservedAt: number | null;
};

type NamedListSlice = SliceFreshness & {
  names: string[];
  status: ViewStatus;
  error: string | null;
  refused?: boolean;
  updatedAt: number;
  rev: number;
  inFlight: InFlight | null;
  refCount: number;
};

type SingleDocSlice<T> = SliceFreshness & {
  data: T | null;
  status: ViewStatus;
  error: string | null;
  updatedAt: number;
  rev: number;
  inFlight: InFlight | null;
  refCount: number;
};

type FormRecord = SliceFreshness & {
  formId: string;
  data: FormState | undefined;
  status: ViewStatus;
  error: string | null;
  updatedAt: number;
  rev: number;
  liveRev: number;
  inFlight: InFlight | null;
  refCount: number;
  lastUnobservedAt: number | null;
};

type NodeSttSlice = SliceFreshness & {
  node: string;
  data: SttView | null;
  status: ViewStatus;
  error: string | null;
  updatedAt: number;
  rev: number;
  inFlight: InFlight | null;
  refCount: number;
  lastUnobservedAt: number | null;
};

/** One message to read again. */
type OneMessage = { kind: "message"; chatId: number; id: number; failed?: number };

export type CanvasResourceSpec = Extract<
  ViewSpec,
  | { kind: "bot.detail" }
  | { kind: "node.detail" }
  | { kind: "node.logs" }
  | { kind: "rules.list" }
  | { kind: "doc.detail" }
  | { kind: "doc.log" }
  | { kind: "doc.comments" }
  | { kind: "docs.list" }
  | { kind: "blob.meta" }
  | { kind: "task.detail" }
  | { kind: "task.events" }
  | { kind: "task.runs" }
  | { kind: "run.meta" }
  | { kind: "tasks.list" }
  | { kind: "runs.list" }
  | { kind: "asks.list" }
  | { kind: "services.list" }
  | { kind: "service.logs" }
  | { kind: "node.metrics" }
  | { kind: "goals.list" }
  | { kind: "routines.list" }
  | { kind: "routine.tasks" }
  | { kind: "tunnels.list" }
  | { kind: "tunnels.detail" }
  | { kind: "pins.list" }
  | { kind: "inbox.list" }
  | { kind: "stats.cost" }
  | { kind: "stats.history" }
  | { kind: "stats.attention" }
  | { kind: "stats.flow" }
> | (Extract<ViewSpec, { kind: "runtimes.list" }> & { node: string });

type CanvasViewSlice = SliceFreshness & {
  key: string;
  spec: CanvasResourceSpec;
  data: unknown;
  status: ViewStatus;
  error: string | null;
  errorStatus?: number;
  /** The last answer was 403 or 404. */
  refused?: boolean;
  updatedAt: number;
  rev: number;
  inFlight: InFlight | null;
  refCount: number;
  lastUnobservedAt: number | null;
};

function isCanvasResourceSpec(spec: { kind: string }): spec is CanvasResourceSpec {
  switch (spec.kind) {
    case "bot.detail":
    case "node.detail":
    case "node.logs":
    case "rules.list":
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
      return true;
    // One named node's; the default node's list has its own slice (`runtimesSlice`).
    case "runtimes.list":
      return "node" in spec && spec.node !== undefined;
    default:
      return false;
  }
}

const MAX_UNOBSERVED_CANVAS_VIEWS = 60;
const MAX_UNOBSERVED_RUN_LOGS = 20;
const MAX_RUN_LOG_LINES = 4000;
const MAX_RUN_LOG_BYTES = 2 * 1024 * 1024;
const RUN_LOG_POLL_MS = 1000;

type RunLogSlice = {
  key: string;
  source: RunSource;
  runId: number;
  status: ViewStatus;
  run: TaskRun | BotRun | null;
  lines: RunLogLine[];
  page: RunLogPage | null;
  beginning: boolean;
  detached: boolean;
  finished: boolean;
  loadingMore: boolean;
  pruned: boolean;
  unavailable: string | null;
  retryable: boolean;
  error: string | null;
  errorStatus: number | null;
  failures: number;
  stopped: boolean;
  rev: number;
  inFlight: InFlight | null;
  pollTimer: unknown;
  refCount: number;
  lastUnobservedAt: number | null;
};

const keyOf = ({ source, runId }: RunKey): RunKey => ({ source, runId });
const runKey = ({ source, runId }: RunKey): string => `${source}:${runId}`;

const lineBytes = (l: RunLogLine): number => l.text.length * 2;

function overRunLogCap(lines: RunLogLine[]): boolean {
  let n = 0;
  for (const l of lines) n += lineBytes(l);
  return lines.length > MAX_RUN_LOG_LINES || n > MAX_RUN_LOG_BYTES;
}

/** `lines` within the cap: past it, only the newest three quarters stay, so a busy log is not cut on every read. */
function trimRunLog(lines: RunLogLine[]): RunLogLine[] {
  if (!overRunLogCap(lines)) return lines;
  let from = lines.length - 1;
  let n = lineBytes(lines[from]!);
  while (from > 0 && lines.length - from < MAX_RUN_LOG_LINES * 0.75) {
    n += lineBytes(lines[from - 1]!);
    if (n > MAX_RUN_LOG_BYTES * 0.75) break;
    from--;
  }
  return lines.slice(from);
}

/** How long a node may take to note when a log grew. */
const LOG_TIME_LAG_MS = 15_000;

/**
 * A node notes the times of a log every few seconds, later than an open view
 * reads it. A live run's new lines without a time get `now`, when they came;
 * those of a log that has no times at all stay without.
 */
function timeNewLines(lines: RunLogLine[], run: TaskRun | BotRun, following: boolean, now: number): RunLogLine[] {
  if (run.ended_at) return lines;
  if (!following && !(now - Date.parse(run.started_at) < LOG_TIME_LAG_MS) && !lines.some((l) => l.at !== undefined)) return lines;
  return lines.map((l) => (l.at === undefined ? { ...l, at: now } : l));
}

/** `updatedAt` of loaded data that missed a change (0 means never loaded). */
const STALE = -Infinity;

type SubscriptionRecord = {
  id: number;
  paused: boolean;
  spec: ViewSpec;
  rev: number;
  snapshot: ViewSnapshot;
  listener: (snapshot: ViewSnapshot, rev: number) => void;
};

function searchKey(q: string, limit: number, chatKind?: ChatSearchKind | null): string {
  return `${limit}:${chatKind ?? ""}:${q.trim()}`;
}

function threadsKey(parentChatId: number, q: string, archived: boolean, limit: number): string {
  return `${parentChatId}:${archived ? "1" : "0"}:${limit}:${q.trim()}`;
}

export class AxeDataHub {
  private readonly transport: AxeTransport;
  private readonly link: HubLink | null;
  private readonly pauseInBackground: boolean;
  private readonly clock: HubClock;
  private readonly sync: SyncTracker;
  private syncListeners = new Set<(state: SyncState) => void>();
  private offLinkState: (() => void) | null = null;
  private offLinkEvent: (() => void) | null = null;
  private inFront = true;
  private pausedByBackground = false;
  private pendingNetworkChange = false;
  private wasOffline = false;
  private activeFetches = 0;
  private store: HubStore | null = null;
  private pendingViewWrites = new Map<string, StoredView>();
  private lastViewWriteAt = new Map<string, number>();
  private storeFlushTimer: unknown = null;
  private readonly freshMs: {
    chats: number;
    messages: number;
    refs: number;
    search: number;
    resourceSearch: number;
    bots: number;
    nodes: number;
    runtimes: number;
    forms: number;
    nodeStt: number;
    docs: number;
    blobs: number;
    tasks: number;
    tunnels: number;
    pins: number;
    inbox: number;
    stats: number;
  };
  private readonly coalesceMs: number;
  private readonly topicPaceMs: number;
  private readonly lingerMs: number;
  private readonly maxUnobservedChats: number;
  private readonly maxUnobservedSearches: number;
  private readonly maxUnobservedRefs: number;
  private readonly maxUnobservedForms: number;
  private readonly maxUnobservedNodeStt: number;

  private epoch = 1;
  private liveSeq = 0;
  private lastTopicSeq = 0;
  private entityRev = 0;
  private nextSubId = 1;
  private connected: boolean;
  private principal: string;
  private viewing = new Set<number>();
  /** Those of them in which something was said that is not marked as read yet. */
  private seenChats = new Set<number>();
  /** Recently archived Inbox groups, kept briefly so optimistic Undo restores them instantly. */
  private archivedInboxCache = new Map<string, InboxGroup>();

  // Normalized entity tables
  private chats = new Map<number, EntityRecord<Chat>>();
  /** Replies counted in the thread of the message they are under, and not by a read. */
  private countedReplies = new Set<number>();
  /** Messages being read again, and whether they changed meanwhile. */
  private rereads = new Map<number, boolean>();
  /** `threadRev` is the `liveRev` of a message's thread, which moves on without the message. */
  private messages = new Map<number, EntityRecord<ChatMessage> & { threadRev: number }>();
  private refs = new Map<string, RefRecord>();
  private bots = new Map<string, EntityRecord<BotSummary>>();
  private nodes = new Map<string, EntityRecord<NodeSummary>>();
  private forms = new Map<string, FormRecord>();
  private nodeSttMap = new Map<string, NodeSttSlice>();
  private removedChats = new Map<number, number>(); // chatId -> liveSeq when removed
  /** Those of them that did not come back. */
  private goneChats = new Set<number>();

  // Collection indices
  /** The live sequence at which the last list was taken. */
  private listedAt = 0;
  private archiveReaders = 0;
  private chatsList: ChatsListSlice = {
    ids: [],
    status: "idle",
    error: null,
    updatedAt: 0,
    rev: 0,
    inFlight: null,
    refCount: 0,
  };
  private botsList: NamedListSlice = {
    names: [],
    status: "idle",
    error: null,
    updatedAt: 0,
    rev: 0,
    inFlight: null,
    refCount: 0,
  };
  private nodesList: NamedListSlice = {
    names: [],
    status: "idle",
    error: null,
    updatedAt: 0,
    rev: 0,
    inFlight: null,
    refCount: 0,
  };
  private runtimesSlice: SingleDocSlice<RuntimesView> = {
    data: null,
    status: "idle",
    error: null,
    updatedAt: 0,
    rev: 0,
    inFlight: null,
    refCount: 0,
  };
  private messagesByChat = new Map<number, MessagesSlice>();
  private chatSearches = new Map<string, SearchSlice>();
  private chatThreads = new Map<string, ThreadSlice>();
  private resourceSearches = new Map<string, ResourceSearchSlice>();
  private canvasViews = new Map<string, CanvasViewSlice>();
  /** By `runKey`: task runs and bot runs share ids. */
  private runLogs = new Map<string, RunLogSlice>();

  // Active subscriptions
  private subs = new Map<number, SubscriptionRecord>();

  // Timers
  private touchTimers = new Map<string, { handle: unknown; force: boolean; scope: TouchScope | OneMessage }>();
  /** Topic reads waiting for their pace, and when each kind last ran. */
  private follows = new Map<ViewSpec["kind"], unknown>();
  private followedAt = new Map<ViewSpec["kind"], number>();
  private pendingRefs = new Set<string>();
  private refBatchTimer: unknown = null;
  private refInFlight = new Set<string>();
  private refControllers = new Set<AbortController>();
  private pruneTimer: unknown = null;
  private disposed = false;
  // Sync 3: server boot id, current topic sequence, and Wi-Fi prefetch state.
  private currentBootId: string | null = null;
  private currentTopicSeq: number | null = null;
  private metered: boolean;
  private readonly prefetchFile?: HubOptions["prefetchFile"];
  private readonly prefetchDelayMs: number;
  private prefetchTimer: unknown = null;
  private prefetchAbort: AbortController | null = null;
  private prefetchRunning = false;

  constructor(opts: HubOptions) {
    const transport = opts.transport ?? opts.link;
    if (!transport) throw new Error("AxeDataHub requires either `transport` or `link`");
    this.transport = transport;
    this.link = opts.link ?? null;
    this.pauseInBackground = opts.pauseInBackground ?? false;
    this.clock = opts.clock ?? realClock;
    this.connected = opts.connected ?? (this.link ? this.link.state.status === "connected" || this.link.state.status === "reconnecting" : true);
    this.principal = opts.principal ?? this.link?.state.principal ?? "owner";
    this.freshMs = { ...DEFAULT_FRESH_MS, ...opts.freshMs };
    this.coalesceMs = opts.coalesceMs ?? DEFAULT_COALESCE_MS;
    this.topicPaceMs = opts.topicPaceMs ?? TOPIC_PACE_MS;
    this.lingerMs = opts.lingerMs ?? DEFAULT_LINGER_MS;
    this.maxUnobservedChats = opts.maxUnobservedChats ?? 20;
    this.maxUnobservedSearches = opts.maxUnobservedSearches ?? 10;
    this.maxUnobservedRefs = opts.maxUnobservedRefs ?? 500;
    this.maxUnobservedForms = opts.maxUnobservedForms ?? 50;
    this.maxUnobservedNodeStt = opts.maxUnobservedNodeStt ?? 10;
    this.metered = opts.metered ?? true;
    this.prefetchFile = opts.prefetchFile;
    this.prefetchDelayMs = opts.prefetchDelayMs ?? DEFAULT_PREFETCH_DELAY_MS;
    this.sync = new SyncTracker(this.clock, this.connected, (next) => {
      for (const cb of this.syncListeners) cb(next);
      const offline = next.phase === "offline";
      if (offline !== this.wasOffline) {
        this.wasOffline = offline;
        this.notifyAll();
      }
    });
    if (opts.store) {
      this.store = opts.store;
      this.currentBootId = opts.store.getMeta()?.bootId ?? null;
      this.seedSyncFromStore(opts.store);
    }
    if (this.link) {
      this.offLinkState = this.link.onState((s) => this.onLinkState(s));
      this.offLinkEvent = this.link.onEvent((e) => {
        if (HUB_EVENTS.has(e.type)) this.applyEvent(e as HubEvent);
      });
      this.onLinkState(this.link.state);
    }
  }

  /** Attaches or detaches the local device store (e.g. on sign-in, server switch, or disconnect). */
  setStore(store: HubStore | null): void {
    if (this.store === store) return;
    this.stopPrefetch();
    if (this.store) this.flushStore();
    this.clearStoreTimers();
    this.pendingViewWrites.clear();
    this.lastViewWriteAt.clear();
    this.store = store;
    this.currentBootId = store ? (store.getMeta()?.bootId ?? null) : null;
    if (store) {
      this.seedSyncFromStore(store);
      for (const sub of this.subs.values()) {
        if (!sub.paused) this.hydrateSpec(sub.spec);
      }
      this.notifyAll();
      this.schedulePrefetch();
    }
  }

  /** Returns the currently attached local device store, if any. */
  getStore(): HubStore | null {
    return this.store;
  }

  /** Flushes any coalesced view writes to the local store immediately. */
  flushStore(): void {
    if (this.storeFlushTimer !== null) {
      this.clock.clearTimeout(this.storeFlushTimer);
      this.storeFlushTimer = null;
    }
    if (!this.store) return;
    if (this.pendingViewWrites.size > 0) {
      const now = this.clock.now();
      for (const view of this.pendingViewWrites.values()) {
        try {
          this.store.putView(view);
          this.lastViewWriteAt.set(view.key, now);
        } catch {
          // Store write failure is non-fatal; data stays live in memory.
        }
      }
      this.pendingViewWrites.clear();
    }
    try {
      this.store.flush?.();
    } catch {
      // Non-fatal.
    }
  }

  private clearStoreTimers(): void {
    if (this.storeFlushTimer !== null) {
      this.clock.clearTimeout(this.storeFlushTimer);
      this.storeFlushTimer = null;
    }
  }

  private seedSyncFromStore(store: HubStore): void {
    try {
      const marker = store.getView("chats.summary");
      if (marker && marker.readAt > 0) {
        this.sync.onDataUpdated(marker.readAt);
      }
    } catch {
      // Ignore read errors on cold seed.
    }
  }

  /**
   * Persists a view snapshot to the local store. Writes immediately on first
   * write for a key, then coalesces subsequent writes to at most once every
   * `STORE_VIEW_WRITE_COALESCE_MS` (5 s) and flushes on background/dispose.
   */
  private writeStoreView(key: string, kind: string, data: unknown, readAt: number, seen: number | null): void {
    if (!this.store) return;
    let json: string;
    try {
      json = JSON.stringify(data);
    } catch {
      return;
    }
    const view: StoredView = {
      key,
      kind,
      seen,
      readAt,
      usedAt: readAt,
      bytes: utf8Bytes(json),
      json,
    };
    const now = this.clock.now();
    const last = this.lastViewWriteAt.get(key);
    if (last === undefined || now - last >= STORE_VIEW_WRITE_COALESCE_MS) {
      this.pendingViewWrites.delete(key);
      try {
        this.store.putView(view);
        this.lastViewWriteAt.set(key, now);
      } catch {
        // Non-fatal.
      }
      return;
    }
    this.pendingViewWrites.set(key, view);
    if (this.storeFlushTimer === null) {
      this.storeFlushTimer = this.clock.setTimeout(() => {
        this.storeFlushTimer = null;
        this.flushStore();
      }, STORE_VIEW_WRITE_COALESCE_MS);
    }
  }

  private deleteStoreView(key: string): void {
    this.pendingViewWrites.delete(key);
    this.lastViewWriteAt.delete(key);
    try {
      this.store?.deleteView(key);
    } catch {
      // Non-fatal.
    }
  }

  private storePutChats(chats: readonly Chat[], now: number): void {
    if (!this.store || chats.length === 0) return;
    try {
      this.store.putChats(chats, now);
    } catch {
      // Store write failure is non-fatal; data stays live in memory.
    }
  }

  private storePutMessages(chatId: number, messages: readonly ChatMessage[], messageAt?: number): void {
    if (!this.store || (messages.length === 0 && messageAt === undefined)) return;
    try {
      this.store.putMessages(chatId, messages, messageAt);
    } catch {
      // Non-fatal.
    }
  }

  private storeDeleteChat(chatId: number): void {
    if (!this.store) return;
    try {
      this.store.deleteChat(chatId);
    } catch {
      // Non-fatal.
    }
  }

  private storeTouchChatOpened(chatId: number, now: number): void {
    if (!this.store) return;
    try {
      this.store.touchChatOpened(chatId, now);
    } catch {
      // Non-fatal.
    }
  }

  /** Current quiet sync state (visibility delays applied by the hub). */
  getSyncState(): SyncState {
    return this.sync.current;
  }

  /** Subscribes to quiet `SyncState` transitions. */
  subscribeSync(cb: (state: SyncState) => void): () => void {
    this.syncListeners.add(cb);
    return () => void this.syncListeners.delete(cb);
  }

  /** Sets the number of unsent messages waiting to send (shown in `SyncState.waiting`). */
  setWaiting(count: number): void {
    this.sync.setWaiting(count);
  }

  /** Tells the hub whether the app is in front (foreground/focused) or in the background. */
  setForeground(inFront: boolean): void {
    if (this.disposed) return;
    const prev = this.inFront;
    this.inFront = inFront;
    if (!inFront) {
      this.stopPrefetch();
      this.flushStore();
    }
    if (!this.link) {
      if (inFront) this.schedulePrefetch();
      return;
    }
    if (!inFront) {
      if (this.pauseInBackground && !this.pausedByBackground) {
        this.pausedByBackground = true;
        this.sync.setPaused(true);
        this.link.pause();
      }
      return;
    }
    if (this.pausedByBackground) {
      this.pausedByBackground = false;
      this.sync.setPaused(false);
      const changed = this.pendingNetworkChange;
      this.pendingNetworkChange = false;
      if (this.link.state.status !== "unauthorized") {
        if (changed) this.link.networkChanged();
        else void this.link.start();
      }
      this.schedulePrefetch();
      return;
    }
    if (this.link.state.status !== "unauthorized") {
      if (this.pendingNetworkChange) {
        this.pendingNetworkChange = false;
        this.link.networkChanged();
      } else if (!prev || this.link.state.status !== "connecting") {
        this.link.wake();
      }
    }
    this.schedulePrefetch();
  }

  /** Updates whether the current network is metered (cellular). Wi-Fi prefetch stops immediately when metered. */
  setMetered(metered: boolean): void {
    if (this.disposed) return;
    this.metered = metered;
    if (metered) {
      this.stopPrefetch();
    } else {
      this.schedulePrefetch();
    }
  }

  /** Whether the hub currently considers the network metered (cellular). */
  isMetered(): boolean {
    return this.metered;
  }

  /** Tells the hub the device's network changed (e.g. Wi-Fi to mobile data): reconnects at once. */
  networkChanged(opts?: { metered?: boolean }): void {
    if (this.disposed) return;
    if (opts && typeof opts.metered === "boolean") {
      this.metered = opts.metered;
      if (this.metered) this.stopPrefetch();
    }
    if (!this.link || this.sync.isBlocked) {
      if (!this.metered) this.schedulePrefetch();
      return;
    }
    if (this.pausedByBackground) {
      this.pendingNetworkChange = true;
      return;
    }
    this.link.networkChanged();
    if (!this.metered) this.schedulePrefetch();
  }

  /** Retries the server connection immediately (user's "Try now" / "Retry"). */
  retry(): void {
    if (this.disposed || !this.link) return;
    this.pausedByBackground = false;
    this.sync.setPaused(false);
    void this.link.retry();
  }

  private onLinkState(s: LinkState): void {
    if (this.disposed) return;
    this.setPrincipal(s.principal);
    this.setConnected(s.status === "connected" || s.status === "reconnecting");
    this.sync.onLinkState(s);
  }

  private beginFetch(): () => void {
    this.stopPrefetch();
    this.activeFetches++;
    this.sync.onRefreshing(this.activeFetches);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.activeFetches = Math.max(0, this.activeFetches - 1);
      this.sync.onRefreshing(this.activeFetches);
      if (this.activeFetches === 0) this.schedulePrefetch();
    };
  }

  /** Rule 2: captures the server's current topic change number before a read is issued. */
  private captureSeen(): number | null {
    return this.currentBootId !== null ? this.currentTopicSeq : null;
  }

  private recordLoaded(slice: SliceFreshness & { updatedAt: number }, at: number): void {
    if (at > 0) {
      slice.lastLoadedAt = at;
      slice.failedRefresh = false;
      this.sync.onDataUpdated(at);
    }
  }

  /** Current epoch (increments on `reset()` and WS `resync`). */
  get currentEpoch(): number {
    return this.epoch;
  }

  /** Number of active view subscriptions. */
  get subscriptionCount(): number {
    return this.subs.size;
  }

  /** Direct read of a cached chat (for Main consumers and tests). */
  getChat(chatId: number): Chat | undefined {
    return this.chats.get(chatId)?.data;
  }

  /** Direct read of cached chats list (for Main consumers and tests). */
  getChats(): Chat[] {
    const out: Chat[] = [];
    for (const id of this.chatsList.ids) {
      const c = this.chats.get(id);
      if (c) out.push(c.data);
    }
    return out;
  }

  /** Direct read of cached messages for a chat (for Main consumers and tests). */
  getMessages(chatId: number): ChatMessage[] {
    const slice = this.messagesByChat.get(chatId);
    if (!slice) return [];
    const out: ChatMessage[] = [];
    for (const id of slice.ids) {
      const m = this.messages.get(id);
      if (m) out.push(m.data);
    }
    return out;
  }

  /** Direct read of cached bots list (for Main consumers and tests). */
  getBots(): BotSummary[] {
    const out: BotSummary[] = [];
    for (const name of this.botsList.names) {
      const b = this.bots.get(name);
      if (b) out.push(b.data);
    }
    return out;
  }

  /** Direct read of cached nodes list (for Main consumers and tests). */
  getNodes(): NodeSummary[] {
    const out: NodeSummary[] = [];
    for (const name of this.nodesList.names) {
      const n = this.nodes.get(name);
      if (n) out.push(n.data);
    }
    return out;
  }

  /** Direct read of cached runtimes view (for Main consumers and tests). */
  getRuntimes(): RuntimesView | null {
    return this.runtimesSlice.data;
  }

  /** Direct read of a cached form state (for Main consumers and tests). */
  getForm(formId: string): FormState | undefined {
    return this.forms.get(formId)?.data;
  }

  /** Direct read of a cached node STT view (for Main consumers and tests). */
  getNodeStt(node: string): SttView | null {
    return this.nodeSttMap.get(node)?.data ?? null;
  }

  /** Total unread messages across writable chats for the current principal (used by AppTray). */
  getUnreadCount(): number {
    let total = 0;
    for (const id of this.chatsList.ids) {
      const c = this.chats.get(id)?.data;
      if (c && !isReadOnly(c, this.principal)) total += c.unread;
    }
    return total;
  }

  /** Direct read of cache sizes (for eviction & memory tests). */
  stats() {
    return {
      epoch: this.epoch,
      chats: this.chats.size,
      messages: this.messages.size,
      messageSlices: this.messagesByChat.size,
      searchSlices: this.chatSearches.size,
      refs: this.refs.size,
      bots: this.bots.size,
      nodes: this.nodes.size,
      forms: this.forms.size,
      nodeStt: this.nodeSttMap.size,
      subscriptions: this.subs.size,
    };
  }

  /** Updates the current principal (used for unread counting and read cursors). */
  setPrincipal(principal: string): void {
    this.principal = principal;
  }

  /** Updates the chat IDs currently visible in a focused window (suppresses unread increments). */
  setViewing(chatIds: Iterable<number>): void {
    this.viewing = new Set(chatIds);
    // It may have been left before anything was read.
    for (const id of this.seenChats) {
      if (this.viewing.has(id)) continue;
      this.seenChats.delete(id);
      this.touch("chats", { force: true });
    }
  }

  /** Updates connection state; transitioning to `true` loads any cold subscribed views. */
  setConnected(connected: boolean): void {
    const was = this.connected;
    this.connected = connected;
    if (connected && !was) {
      this.rereadFailed();
      this.refreshSubscribed(false);
      this.schedulePrefetch();
    } else if (!connected && was) {
      this.stopPrefetch();
      this.notifyAll();
    }
  }

  /**
   * Atomically resets all normalized state (e.g. on profile or node switch).
   * Aborts in-flight requests, bumps epoch, clears tables and indices, and
   * notifies all active subscriptions with fresh empty/idle snapshots.
   */
  reset(): void {
    this.stopPrefetch();
    this.epoch++;
    this.lastTopicSeq = 0;
    this.currentBootId = this.store ? (this.store.getMeta()?.bootId ?? null) : null;
    this.currentTopicSeq = null;
    this.abortAllInFlight();
    this.clearTimers();
    this.clearStoreTimers();
    this.pendingViewWrites.clear();
    this.lastViewWriteAt.clear();

    this.chats.clear();
    this.messages.clear();
    this.countedReplies.clear();
    this.refs.clear();
    this.bots.clear();
    this.nodes.clear();
    this.removedChats.clear();
    this.goneChats.clear();
    this.seenChats.clear();
    this.archivedInboxCache.clear();

    const chatsRefCount = this.chatsList.refCount;
    this.chatsList = {
      ids: [],
      status: "idle",
      error: null,
      updatedAt: 0,
      rev: 0,
      inFlight: null,
      refCount: chatsRefCount,
    };

    const botsRefCount = this.botsList.refCount;
    this.botsList = {
      names: [],
      status: "idle",
      error: null,
      updatedAt: 0,
      rev: 0,
      inFlight: null,
      refCount: botsRefCount,
    };

    const nodesRefCount = this.nodesList.refCount;
    this.nodesList = {
      names: [],
      status: "idle",
      error: null,
      updatedAt: 0,
      rev: 0,
      inFlight: null,
      refCount: nodesRefCount,
    };

    const runtimesRefCount = this.runtimesSlice.refCount;
    this.runtimesSlice = {
      data: null,
      status: "idle",
      error: null,
      updatedAt: 0,
      rev: 0,
      inFlight: null,
      refCount: runtimesRefCount,
    };

    const nextForms = new Map<string, FormRecord>();
    for (const [formId, rec] of this.forms) {
      if (rec.refCount > 0) {
        nextForms.set(formId, {
          formId,
          data: undefined,
          status: "idle",
          error: null,
          updatedAt: 0,
          rev: 0,
          liveRev: 0,
          inFlight: null,
          refCount: rec.refCount,
          lastUnobservedAt: null,
        });
      }
    }
    this.forms = nextForms;

    const nextNodeStt = new Map<string, NodeSttSlice>();
    for (const [node, slice] of this.nodeSttMap) {
      if (slice.refCount > 0) {
        nextNodeStt.set(node, {
          node,
          data: null,
          status: "idle",
          error: null,
          updatedAt: 0,
          rev: 0,
          inFlight: null,
          refCount: slice.refCount,
          lastUnobservedAt: null,
        });
      }
    }
    this.nodeSttMap = nextNodeStt;

    // Preserve refCounts for currently subscribed slices so active views stay tracked.
    const nextMessages = new Map<number, MessagesSlice>();
    for (const [chatId, slice] of this.messagesByChat) {
      if (slice.refCount > 0) {
        nextMessages.set(chatId, {
          chatId,
          limit: slice.limit,
          ids: [],
          status: "idle",
          error: null,
          hasMore: true,
          loadingOlder: false,
          older: null,
          apart: new Set(),
          joins: false,
          replied: new Set(),
          updatedAt: 0,
          rev: 0,
          inFlight: null,
          refCount: slice.refCount,
          lastUnobservedAt: null,
        });
      }
    }
    this.messagesByChat = nextMessages;

    const nextSearches = new Map<string, SearchSlice>();
    for (const [k, slice] of this.chatSearches) {
      if (slice.refCount > 0) {
        nextSearches.set(k, {
          key: k,
          q: slice.q,
          chatKind: slice.chatKind,
          limit: slice.limit,
          ids: [],
          next: null,
          status: "idle",
          loadingMore: false,
          error: null,
          updatedAt: 0,
          rev: 0,
          inFlight: null,
          refCount: slice.refCount,
          lastUnobservedAt: null,
        });
      }
    }
    this.chatSearches = nextSearches;

    const nextThreads = new Map<string, ThreadSlice>();
    for (const [k, slice] of this.chatThreads) {
      if (slice.refCount > 0) {
        nextThreads.set(k, {
          key: k,
          parentChatId: slice.parentChatId,
          q: slice.q,
          archived: slice.archived,
          limit: slice.limit,
          ids: [],
          next: null,
          status: "idle",
          loadingMore: false,
          error: null,
          updatedAt: 0,
          rev: 0,
          inFlight: null,
          refCount: slice.refCount,
          lastUnobservedAt: null,
        });
      }
    }
    this.chatThreads = nextThreads;

    const nextResourceSearches = new Map<string, ResourceSearchSlice>();
    for (const [k, slice] of this.resourceSearches) {
      if (slice.refCount > 0) {
        nextResourceSearches.set(k, {
          key: k,
          q: slice.q,
          kinds: slice.kinds,
          scope: slice.scope,
          limit: slice.limit,
          items: [],
          facets: {},
          nextCursor: null,
          loadingMore: false,
          status: "idle",
          error: null,
          updatedAt: 0,
          rev: 0,
          inFlight: null,
          refCount: slice.refCount,
          lastUnobservedAt: null,
        });
      }
    }
    this.resourceSearches = nextResourceSearches;

    const nextCanvasViews = new Map<string, CanvasViewSlice>();
    for (const [k, slice] of this.canvasViews) {
      if (slice.refCount > 0) {
        nextCanvasViews.set(k, {
          key: k,
          spec: slice.spec,
          data: null,
          status: "idle",
          error: null,
          updatedAt: 0,
          rev: 0,
          inFlight: null,
          refCount: slice.refCount,
          lastUnobservedAt: null,
        });
      }
    }
    this.canvasViews = nextCanvasViews;

    const nextRunLogs = new Map<string, RunLogSlice>();
    for (const [key, slice] of this.runLogs) {
      this.clearRunLogTimer(slice);
      if (slice.refCount > 0) {
        nextRunLogs.set(key, this.makeEmptyRunLogSlice(slice, slice.refCount));
      }
    }
    this.runLogs = nextRunLogs;

    // Re-seed refCounts for subscribed refs.batch views
    for (const sub of this.subs.values()) {
      if (sub.spec.kind === "refs.batch" && !sub.paused) {
        for (const r of new Set(sub.spec.refs)) {
          const rec = this.ensureRef(r);
          rec.refCount++;
          rec.lastUnobservedAt = null;
        }
      }
    }

    // Notify all active subscriptions with cleared snapshots
    this.activeFetches = 0;
    this.sync.reset(this.connected);
    this.notifyAll();

    // If still connected (e.g. hard reset without disconnect), fetch cold views
    if (this.connected) {
      this.refreshSubscribed(true);
    }
  }

  /** Stops all timers and aborts in-flight requests. */
  dispose(): void {
    this.stopPrefetch();
    this.flushStore();
    this.disposed = true;
    this.epoch++;
    this.offLinkState?.();
    this.offLinkEvent?.();
    this.offLinkState = null;
    this.offLinkEvent = null;
    this.sync.dispose();
    this.syncListeners.clear();
    this.abortAllInFlight();
    this.clearTimers();
    this.clearStoreTimers();
    this.subs.clear();
  }

  // ---- Subscriptions -----------------------------------------------------

  /**
   * Subscribes to a bounded view. Increments refCounts on underlying slice(s),
   * triggers lazy loading if cold or stale, and returns the initial snapshot,
   * revision, unsubscribe function, and `setPaused` for a view that is out of
   * sight: while paused it triggers no request (no topic, poll or refocus
   * refresh), its data is kept, and changes known without a request still
   * reach the listener. Resuming loads it once if it is stale or missed a change.
   */
  subscribe<S extends ViewSpec>(
    spec: S,
    listener: (snapshot: ViewSnapshotFor<S>, rev: number) => void,
  ): { snapshot: ViewSnapshotFor<S>; rev: number; unsubscribe: () => void; setPaused: (paused: boolean) => void } {
    const id = this.nextSubId++;
    this.retainSpec(spec);
    const initial = this.project(spec);
    const rec: SubscriptionRecord = {
      id,
      paused: false,
      spec,
      rev: 1,
      snapshot: initial,
      listener: listener as (snapshot: ViewSnapshot, rev: number) => void,
    };
    this.subs.set(id, rec);

    if (this.connected) {
      this.loadForSpec(spec, false);
    }

    // Snapshot may have transitioned from idle -> loading synchronously.
    const afterLoad = this.project(spec);
    rec.snapshot = afterLoad;

    return {
      snapshot: afterLoad as ViewSnapshotFor<S>,
      rev: rec.rev,
      unsubscribe: () => {
        if (!this.subs.delete(id)) return;
        if (rec.paused) this.schedulePrune();
        else this.releaseSpec(spec);
      },
      setPaused: (paused) => {
        if (rec.paused === paused || !this.subs.has(id)) return;
        rec.paused = paused;
        if (paused) {
          this.releaseSpec(spec, true);
        } else {
          this.retainSpec(spec);
          if (this.connected) this.loadForSpec(spec, false);
        }
      },
    };
  }

  /**
   * Asks the server for `spec` now and answers with that, never with what is
   * kept: for a question about what a change would stop. Null while not connected.
   */
  async readNow<S extends CanvasResourceSpec>(spec: S): Promise<ViewSnapshotFor<S> | null> {
    if (!this.connected) return null;
    const epoch = this.epoch;
    this.retainSpec(spec);
    try {
      // One already on its way may have left before the last change.
      await this.canvasViews.get(canvasKey(spec))?.inFlight?.promise;
      await this.fetchCanvasView(spec, true);
      return this.connected && epoch === this.epoch ? (this.project(spec) as ViewSnapshotFor<S>) : null;
    } finally {
      this.releaseSpec(spec);
    }
  }

  /** Projects a fresh snapshot for `spec` without subscribing. */
  snapshot<S extends ViewSpec>(spec: S): ViewSnapshotFor<S> {
    return this.project(spec) as ViewSnapshotFor<S>;
  }

  // ---- Touch & Freshness -------------------------------------------------

  /**
   * Requests a debounced stale-while-revalidate refresh for `scope`.
   * Skips if fresh (unless `force: true`), coalesces bursts over `coalesceMs`,
   * and joins in-flight requests.
   */
  touch(scope: TouchScope | OneMessage, opts: { force?: boolean; immediate?: boolean; after?: number } = {}): void {
    // One message waits for the connection too: nothing else reads it again.
    const waits = typeof scope === "object" && scope.kind === "message";
    if (this.disposed || (!this.connected && !waits)) return;
    const force = opts.force === true;
    if (opts.immediate || (this.coalesceMs <= 0 && !opts.after)) {
      this.executeTouch(scope, force);
      return;
    }
    const key = touchKey(scope);
    const existing = this.touchTimers.get(key);
    if (existing) {
      this.clock.clearTimeout(existing.handle);
      existing.force = existing.force || force;
    }
    const entry = {
      force: existing ? existing.force : force,
      scope,
      handle: null as unknown,
    };
    entry.handle = this.clock.setTimeout(() => {
      this.touchTimers.delete(key);
      if (!this.disposed && (this.connected || waits)) {
        this.executeTouch(entry.scope, entry.force);
      }
    }, opts.after ?? this.coalesceMs);
    this.touchTimers.set(key, entry);
  }

  private executeTouch(scope: TouchScope | OneMessage, force: boolean): void {
    if (typeof scope === "object" && scope.kind === "message") {
      void this.rereadMessage(scope.chatId, scope.id, scope.failed);
      return;
    }
    if (scope === "subscribed") {
      this.refreshSubscribed(force);
      return;
    }
    if (scope === "chats") {
      void this.fetchChatsList(force);
      for (const slice of this.chatSearches.values()) {
        if (slice.refCount > 0) void this.fetchSearch(slice.q, slice.limit, force, slice.chatKind);
      }
      for (const slice of this.chatThreads.values()) {
        if (slice.refCount > 0) void this.fetchThreads(slice.parentChatId, slice.q, slice.archived, slice.limit, force);
      }
      return;
    }
    if (scope === "refs") {
      const wanted: string[] = [];
      const now = this.clock.now();
      for (const [r, rec] of this.refs) {
        if (rec.refCount > 0 && (force || now - rec.updatedAt >= this.freshMs.refs)) {
          wanted.push(r);
        }
      }
      if (wanted.length) this.queueRefs(wanted, force);
      return;
    }
    if (scope === "bots") {
      void this.fetchBotsList(force);
      this.refreshCanvasViews((s) => s.kind === "bot.detail", force);
      return;
    }
    if (scope === "nodes") {
      void this.fetchNodesList(force);
      // Charts keep their own freshness: a list reload never forces them.
      this.refreshCanvasViews((s) => s.kind === "node.metrics", false);
      this.refreshCanvasViews((s) => s.kind === "node.detail", force);
      return;
    }
    if (scope === "runtimes") {
      void this.fetchRuntimes(force);
      this.refreshCanvasViews((s) => s.kind === "runtimes.list", force);
      return;
    }
    if (scope === "rules") {
      this.refreshCanvasViews((s) => s.kind === "rules.list", force);
      return;
    }
    if (scope === "docs") {
      this.refreshCanvasViews(
        (s) => s.kind === "doc.detail" || s.kind === "doc.log" || s.kind === "doc.comments" || s.kind === "docs.list",
        force,
      );
      return;
    }
    if (scope === "blobs") {
      this.refreshCanvasViews((s) => s.kind === "blob.meta", force);
      return;
    }
    if (scope === "tasks") {
      this.refreshCanvasViews((s) => s.kind === "task.detail" || s.kind === "task.events" || s.kind === "task.runs" || s.kind === "tasks.list", force);
      return;
    }
    if (scope === "runs") {
      this.refreshCanvasViews((s) => s.kind === "runs.list", force);
      return;
    }
    if (scope === "asks") {
      this.refreshCanvasViews((s) => s.kind === "asks.list", force);
      return;
    }
    if (scope === "services") {
      this.refreshCanvasViews((s) => s.kind === "services.list" || s.kind === "service.logs", force);
      return;
    }
    if (scope === "goals") {
      this.refreshCanvasViews((s) => s.kind === "goals.list", force);
      return;
    }
    if (scope === "routines") {
      this.refreshCanvasViews((s) => s.kind === "routines.list" || s.kind === "routine.tasks", force);
      return;
    }
    if (scope === "tunnels") {
      this.refreshCanvasViews((s) => s.kind === "tunnels.list" || s.kind === "tunnels.detail", force);
      return;
    }
    if (scope === "pins") {
      this.refreshCanvasViews((s) => s.kind === "pins.list", force);
      return;
    }
    if (scope === "inbox") {
      this.refreshCanvasViews((s) => s.kind === "inbox.list", force);
      return;
    }
    if (scope === "stats") {
      this.refreshCanvasViews((s) => s.kind.startsWith("stats."), force);
      return;
    }
    if (scope.kind === "chat.messages") {
      const slice = this.messagesByChat.get(scope.chatId);
      if (slice) void this.fetchMessages(scope.chatId, slice.limit, force);
      return;
    }
    if (scope.kind === "chats.search") {
      void this.fetchSearch(scope.q, scope.limit ?? DEFAULT_SEARCH_LIMIT, force, scope.chatKind ?? null);
      return;
    }
    if (scope.kind === "chat.threads") {
      void this.fetchThreads(
        scope.parentChatId,
        scope.q ?? "",
        scope.archived ?? false,
        scope.limit ?? DEFAULT_SEARCH_LIMIT,
        force,
      );
      return;
    }
    if (scope.kind === "search.resources") {
      void this.fetchResourceSearch(
        {
          q: scope.q ?? "",
          ...(scope.kinds ? { kinds: scope.kinds } : {}),
          ...(scope.scope ? { scope: scope.scope } : {}),
          ...(scope.limit !== undefined ? { limit: scope.limit } : {}),
        },
        force,
      );
      return;
    }
    if (scope.kind === "form.detail") {
      void this.fetchForm(scope.formId, force);
      return;
    }
    if (scope.kind === "node.stt") {
      void this.fetchNodeStt(scope.node, force);
      return;
    }
    if (scope.kind === "stats") {
      const m = scope.metric;
      this.refreshCanvasViews((s) => (m ? s.kind === `stats.${m}` : s.kind.startsWith("stats.")), force);
      return;
    }
    if (scope.kind === "run.log") {
      const slice = this.runLogs.get(runKey(scope));
      if (slice && slice.refCount > 0) {
        if (force) {
          slice.stopped = false;
          slice.failures = 0;
        }
        void this.fetchRunLog(scope, "next");
      }
      return;
    }
    if (isCanvasResourceSpec(scope)) {
      void this.fetchCanvasView(scope, force);
    }
  }

  private refreshSubscribed(force: boolean): void {
    if (!this.connected) return;
    if (this.chatsList.refCount > 0) {
      void this.fetchChatsList(force);
    }
    if (this.botsList.refCount > 0) {
      void this.fetchBotsList(force);
    }
    if (this.nodesList.refCount > 0) {
      void this.fetchNodesList(force);
    }
    if (this.runtimesSlice.refCount > 0) {
      void this.fetchRuntimes(force);
    }
    for (const rec of this.forms.values()) {
      if (rec.refCount > 0) {
        void this.fetchForm(rec.formId, force);
      }
    }
    for (const slice of this.nodeSttMap.values()) {
      if (slice.refCount > 0) {
        void this.fetchNodeStt(slice.node, force);
      }
    }
    for (const slice of this.messagesByChat.values()) {
      if (slice.refCount > 0) {
        void this.fetchMessages(slice.chatId, slice.limit, force);
      }
    }
    for (const slice of this.chatSearches.values()) {
      if (slice.refCount > 0) {
        void this.fetchSearch(slice.q, slice.limit, force, slice.chatKind);
      }
    }
    for (const slice of this.chatThreads.values()) {
      if (slice.refCount > 0) {
        void this.fetchThreads(slice.parentChatId, slice.q, slice.archived, slice.limit, force);
      }
    }
    for (const slice of this.resourceSearches.values()) {
      if (slice.refCount > 0) {
        void this.fetchResourceSearch(
          {
            q: slice.q,
            ...(slice.kinds ? { kinds: slice.kinds } : {}),
            ...(slice.scope ? { scope: slice.scope } : {}),
            ...(slice.limit !== undefined ? { limit: slice.limit } : {}),
          },
          force,
        );
      }
    }
    const staleRefs: string[] = [];
    const now = this.clock.now();
    for (const [r, rec] of this.refs) {
      if (rec.refCount > 0 && (force || rec.status === "idle" || now - rec.updatedAt >= this.freshMs.refs)) {
        staleRefs.push(r);
      }
    }
    if (staleRefs.length) this.queueRefs(staleRefs, force);
    for (const slice of this.canvasViews.values()) {
      if (slice.refCount > 0) {
        void this.fetchCanvasView(slice.spec, force);
      }
    }
    for (const slice of this.runLogs.values()) {
      if (slice.refCount > 0 && !slice.finished && !slice.detached && !slice.stopped) {
        void this.fetchRunLog(slice, "next");
      }
    }
    // A paused view that never loaded (paused before the first connect, or
    // cleared by a profile switch) loads once, so it has data when shown.
    for (const sub of this.subs.values()) {
      if (sub.paused && this.project(sub.spec).status === "idle") this.loadForSpec(sub.spec, false);
    }
  }

  // ---- Live Events (from WS) ---------------------------------------------

  /**
   * Reads the views of `kind` again for a topic: a burst once, and at most
   * once every `topicPaceMs`. Those out of sight are stale at once.
   */
  private follow(kind: ViewSpec["kind"]): void {
    this.reread(kind, false);
    if (this.follows.has(kind)) return;
    const since = this.clock.now() - (this.followedAt.get(kind) ?? -Infinity);
    const delay = Math.max(this.coalesceMs, this.topicPaceMs - since);
    const run = () => {
      this.follows.delete(kind);
      if (this.disposed || !this.connected) return;
      this.followedAt.set(kind, this.clock.now());
      this.reread(kind, true);
    };
    if (delay <= 0) run();
    else this.follows.set(kind, this.clock.setTimeout(run, delay));
  }

  /**
   * Marks the unwatched views of `kind` stale and, with `load`, fetches the
   * watched ones; one whose answer is on its way is read again after it, so a
   * slow read under steady changes still lands.
   */
  private reread(kind: ViewSpec["kind"], load: boolean): void {
    const each = (slice: { refCount: number; updatedAt: number; inFlight: InFlight | null }, fetch: () => Promise<unknown>) => {
      if (slice.refCount <= 0 || (load && slice.inFlight)) this.markStale(slice);
      else if (load) void fetch();
    };
    switch (kind) {
      case "bots.list":
        return each(this.botsList, () => this.fetchBotsList(true));
      case "nodes.list":
        return each(this.nodesList, () => this.fetchNodesList(true));
      case "runtimes.list":
        each(this.runtimesSlice, () => this.fetchRuntimes(true));
        for (const slice of this.canvasViews.values()) if (slice.spec.kind === kind) each(slice, () => this.fetchCanvasView(slice.spec, true));
        return;
      case "form.detail":
        for (const rec of this.forms.values()) each(rec, () => this.fetchForm(rec.formId, true));
        return;
      case "node.stt":
        for (const slice of this.nodeSttMap.values()) each(slice, () => this.fetchNodeStt(slice.node, true));
        return;
      case "search.resources":
        for (const slice of this.resourceSearches.values()) each(slice, () => this.fetchResourceSearch(slice, true));
        return;
      default:
        for (const slice of this.canvasViews.values()) {
          if (slice.spec.kind !== kind) continue;
          // One chat's runs change with its `context_state_changed`; topics also cover
          // a live run's activity or a queued/working chat waiting for its live run to appear.
          if (slice.spec.kind === "runs.list" && slice.spec.context !== undefined) {
            const hasLive = (slice.data as RunsListItem[] | undefined)?.some((r) => r.live);
            if (!hasLive) {
              const ctxChatId = chatIdFromContext(slice.spec.context);
              const ctxStatus = ctxChatId !== null ? this.chats.get(ctxChatId)?.data.status : undefined;
              if (ctxStatus !== "queued" && ctxStatus !== "working") continue;
            }
          }
          // Every node samples: a chart reads again once stale (`freshMs.nodes`).
          if (kind !== "node.metrics") each(slice, () => this.fetchCanvasView(slice.spec, true));
          else if (load && slice.refCount > 0) void this.fetchCanvasView(slice.spec, false);
        }
    }
  }

  /** Applies a live WebSocket event (or `resync`) atomically to the store. */
  applyEvent(e: HubEvent): void {
    if (this.disposed) return;
    switch (e.type) {
      case "resync": {
        this.epoch++;
        this.lastTopicSeq = 0;
        this.currentTopicSeq = null;
        this.countedReplies.clear();
        this.abortAllInFlight();
        this.rereadFailed();
        if (e.messageAt !== undefined) {
          try {
            this.store?.setMeta({ messageAt: e.messageAt });
          } catch {
            // Non-fatal.
          }
        }
        if (e.gap) {
          for (const s of this.messagesByChat.values()) {
            s.joins = s.apart.size === 0;
            s.apart = new Set(s.ids);
          }
        }
        if (this.connected) {
          this.refreshSubscribed(true);
        }
        this.markUnobservedStale();
        return;
      }
      case "sync_hello": {
        this.handleSyncHello(e);
        return;
      }
      case "topics_changed": {
        if (!this.connected) return;
        if (e.seq <= this.lastTopicSeq) return;
        this.lastTopicSeq = e.seq;
        if (this.currentBootId !== null) {
          this.currentTopicSeq = Math.max(this.currentTopicSeq ?? 0, e.seq);
        }
        for (const kind of viewsOf(e.topics)) this.follow(kind);
        return;
      }
      case "message": {
        this.applyIncomingMessage(e.message, e.parent_chat_id, e.root_message_id);
        this.sync.onDataUpdated(this.clock.now());
        if (Array.isArray(e.message.attachments) && e.message.attachments.length > 0) {
          this.invalidateResourceSearches();
        }
        return;
      }
      case "message_updated":
      case "message_deleted": {
        const seq = ++this.liveSeq;
        this.upsertMessage(e.message, seq);
        this.storePutMessages(e.chat_id, [e.message]);
        this.sync.onDataUpdated(this.clock.now());
        this.notifyMessages(e.chat_id);
        // A bot that waited to answer it no longer does, and nothing else tells.
        if (e.type === "message_deleted") this.touch("chats", { force: true });
        const card = flagsOf(e.message).form;
        if (card?.id && card.state) {
          const rec = this.forms.get(card.id);
          if (rec) {
            rec.data = { state: card.state, error: rec.data?.error ?? null };
            rec.status = "ready";
            rec.error = null;
            rec.updatedAt = this.clock.now();
            rec.liveRev = Math.max(rec.liveRev, seq);
            rec.rev++;
            this.notifyForm(card.id);
          }
        }
        return;
      }
      case "chat_changed": {
        const seq = ++this.liveSeq;
        const prev = this.chats.get(e.chat.id)?.data;
        this.upsertChat(e.chat, seq);
        this.storePutChats([e.chat], this.clock.now());
        this.addChatToList(e.chat.id);
        this.recountThreads(e.chat, prev);
        this.syncThreadSlicesForChat(e.chat);
        this.syncChatSearchSlicesForChat(e.chat);
        // Let in again: what it said went with it, and its threads may be others.
        const back = prev !== undefined && this.joinedAt(prev) !== this.joinedAt(e.chat);
        if (this.goneChats.delete(e.chat.id) || back) this.letInAgain(e.chat, back);
        if (e.chat.kind === "thread" && e.chat.parent_chat_id != null) {
          const wasArchived = !!prev?.archived_at;
          const isArchived = !!e.chat.archived_at;
          // One it did not know (it was let in) may hang from a message it shows.
          if ((!prev || back || wasArchived !== isArchived) && e.chat.root_message_id != null) {
            this.syncRootMessageThreadArchived(e.chat.parent_chat_id, e.chat.root_message_id, e.chat, isArchived, seq);
          }
        }
        this.notifyChatsAndSearches();
        return;
      }
      case "chat_removed": {
        const seq = ++this.liveSeq;
        this.removedChats.set(e.chat_id, seq);
        this.goneChats.add(e.chat_id);
        const gone = this.chats.get(e.chat_id)?.data;
        this.chats.delete(e.chat_id);
        this.storeDeleteChat(e.chat_id);
        if (gone) this.countInParent(gone, undefined, seq);
        // Its mark is only for those who are in it.
        for (const rec of this.messages.values()) {
          if (rec.data.thread?.chat_id !== e.chat_id) continue;
          this.setThread(rec, null, seq);
          this.notifyMessages(rec.data.chat_id);
        }
        this.chatsList.ids = this.chatsList.ids.filter((id) => id !== e.chat_id);
        this.chatsList.rev++;
        for (const slice of this.chatSearches.values()) {
          if (slice.ids.includes(e.chat_id)) {
            slice.ids = slice.ids.filter((id) => id !== e.chat_id);
            slice.rev++;
          }
        }
        for (const slice of this.chatThreads.values()) {
          if (slice.ids.includes(e.chat_id)) {
            slice.ids = slice.ids.filter((id) => id !== e.chat_id);
            slice.rev++;
          }
        }
        const msgSlice = this.messagesByChat.get(e.chat_id);
        if (msgSlice) {
          for (const mid of msgSlice.ids) this.messages.delete(mid);
          msgSlice.ids = [];
          msgSlice.loadingOlder = false;
          msgSlice.older = null;
          msgSlice.rev++;
          if (msgSlice.refCount === 0 && !this.pausedSlices().has(msgSlice)) this.messagesByChat.delete(e.chat_id);
        }
        this.notifyChatsAndSearches();
        this.notifyMessages(e.chat_id);
        return;
      }
      case "thread_created": {
        const seq = ++this.liveSeq;
        this.upsertChat(e.thread, seq);
        this.storePutChats([e.thread], this.clock.now());
        this.addChatToList(e.thread.id);
        this.syncThreadSlicesForChat(e.thread);
        if (!e.thread.archived_at) this.bumpThreadSummary(e.chat_id, e.root_message_id, e.thread.id, null, seq);
        this.notifyChatsAndSearches();
        this.notifyMessages(e.chat_id);
        return;
      }
      case "read_cursor_updated": {
        if (e.principal === this.principal) {
          this.readUpTo(e.chat_id, e.seq);
        }
        return;
      }
      case "context_state_changed": {
        this.touch("chats", { force: true });
        this.refreshCanvasViews((s) => s.kind === "runs.list" && s.context === e.context, true);
        return;
      }
    }
  }

  private applyIncomingMessage(
    m: ChatMessage,
    parentChatId: number | undefined,
    rootMessageId: number | undefined,
    asked?: number,
  ): void {
    if (asked !== undefined && this.removedAfter(m.chat_id, asked)) return;
    const seq = ++this.liveSeq;
    const slice = this.messagesByChat.get(m.chat_id);
    const hadInSlice = slice ? slice.ids.includes(m.id) : false;

    const prevMsg = this.messages.get(m.id)?.data;
    this.upsertMessage(m, seq, asked);
    if (!prevMsg || !sameJson(prevMsg, m)) {
      this.storePutMessages(m.chat_id, [m], asked === undefined ? m.id : undefined);
    } else if (asked === undefined) {
      this.storePutMessages(m.chat_id, [], m.id);
    }
    // Told live, and so is all that follows it.
    if (asked === undefined && this.connected) slice?.apart.delete(m.id);
    // The answer to one sent again may be from further back than what is loaded.
    const isFar = asked !== undefined && slice?.status === "ready" && slice.hasMore && m.id < (slice.ids[0] ?? 0);
    if (slice && !hadInSlice && !isFar) {
      slice.ids = insertSortedUnique(slice.ids, m.id);
      slice.rev++;
      if ((asked !== undefined || !this.connected) && slice.status !== "ready") slice.apart.add(m.id);
    }

    let parentTouched: number | null = null;
    const chat = this.chats.get(m.chat_id)?.data;
    const pId = parentChatId ?? chat?.parent_chat_id ?? undefined;
    const rId = rootMessageId ?? chat?.root_message_id ?? undefined;
    // Archived while nobody told: the list does not have it any more.
    const unlisted = chat !== undefined && this.chatsList.updatedAt !== 0 && !this.chatsList.ids.includes(chat.id);
    if (pId != null && rId != null && (chat?.archived_at || unlisted)) {
      // An older message, told late, or the thread is back and that is not told yet.
      this.recount(pId, rId);
    } else if (pId != null && rId != null) {
      const root = this.messages.get(rId);
      const thread = root?.data.thread;
      // One it was out of may have replies it was not told of.
      const isFirst = chat !== undefined && chat.last_message == null && this.joinedAt(chat) !== undefined;
      const isNew = thread?.last_at ? Date.parse(m.at) > Date.parse(thread.last_at) : isFirst;
      if (!root) {
        this.missedThread(pId, rId);
      } else if (isNew) {
        this.bumpThreadSummary(pId, rId, m.chat_id, m, seq);
        this.countedReplies.add(m.id);
        parentTouched = pId;
      } else if (!this.countedReplies.has(m.id)) {
        this.recount(pId, rId);
      }
    }
    // A read that was answered after `m` was said has counted it already.
    if (chat && (chat.last_message ?? 0) < m.id) {
      const isViewing = asked !== undefined || this.viewing.has(chat.id);
      // Whoever says something has read what was said before it.
      const addUnread = m.sender === this.principal ? -chat.unread : isViewing ? 0 : 1;
      if (asked === undefined && isViewing) this.seenChats.add(chat.id);
      const updatedChat: Chat = {
        ...chat,
        last_message: m.id,
        updated_at: m.at,
        unread: chat.unread + addUnread,
      };
      this.upsertChat(updatedChat, seq);
      this.storePutChats([updatedChat], this.clock.now());
      if (unlisted) this.touch("chats", { force: true });
      if (updatedChat.kind === "thread" && updatedChat.parent_chat_id != null) {
        this.syncThreadSlicesForChat(updatedChat);
      }
      this.notifyChatsAndSearches();
    } else if (!chat) {
      // A list on its way may be from before `m`.
      this.touch("chats", { force: true });
    }

    this.notifyMessages(m.chat_id);
    if (parentTouched !== null) this.notifyMessages(parentTouched);
  }

  /** This principal has read chat `chatId` up to message `seq`. */
  private readUpTo(chatId: number, seq: number): void {
    this.seenChats.delete(chatId);
    const chat = this.chats.get(chatId)?.data;
    // A list on its way may be from before that.
    if (!chat && this.chatsList.inFlight) this.chatsList.inFlight.missed = true;
    if (!chat) return;
    if (chat.unread === 0) {
      // The same for this one.
      this.chats.get(chatId)!.liveRev = ++this.liveSeq;
      return;
    }
    // Only the server can count what came after it.
    if (seq < (chat.last_message ?? 0)) return this.touch("chats", { force: true });
    const live = ++this.liveSeq;
    this.upsertChat({ ...chat, unread: 0 }, live);
    this.notifyChatsAndSearches();
  }

  // ---- Typed Actions -----------------------------------------------------

  /** Executes a typed write or pagination action via transport and reconciles the store atomically. */
  async action<A extends HubAction>(a: A): Promise<HubActionResult<A>> {
    const asked = this.liveSeq;
    switch (a.type) {
      case "sendMessage": {
        const res = await this.transport.sendMessage({
          chatId: a.chatId,
          text: a.text,
          ...(a.refs?.length ? { refs: a.refs } : {}),
          attachments: a.attachments,
          idempotencyKey: a.idempotencyKey,
          ...(a.replyTo !== undefined ? { replyTo: a.replyTo } : {}),
        });
        if (res.ok) {
          const c = this.chats.get(res.value.chat_id)?.data;
          this.applyIncomingMessage(
            res.value,
            c?.parent_chat_id ?? undefined,
            c?.root_message_id ?? undefined,
            asked,
          );
        }
        return res as HubActionResult<A>;
      }
      case "editMessage": {
        const res = await this.transport.editMessage(a.chatId, a.msgId, a.body);
        if (res.ok) {
          const seq = ++this.liveSeq;
          this.upsertMessage(res.value, seq, asked);
          this.notifyMessages(a.chatId);
        }
        return res as HubActionResult<A>;
      }
      case "pressButton": {
        const res = await this.transport.pressButton(a.chatId, a.msgId, a.data, a.idempotencyKey);
        if (res.ok) {
          const c = this.chats.get(res.value.chat_id)?.data;
          this.applyIncomingMessage(
            res.value,
            c?.parent_chat_id ?? undefined,
            c?.root_message_id ?? undefined,
            asked,
          );
        }
        return res as HubActionResult<A>;
      }
      case "openThread": {
        const rootMsg = this.messages.get(a.msgId)?.data;
        const known = rootMsg?.thread ? this.chats.get(rootMsg.thread.chat_id)?.data : undefined;
        if (known && !known.archived_at) {
          if (known.last_message == null) this.ensureEmptyThreadSlice(known.id);
          return { ok: true, value: known } as HubActionResult<A>;
        }
        const res = await this.transport.openThread(a.chatId, a.msgId);
        if (res.ok) {
          const seq = ++this.liveSeq;
          const t = res.value;
          this.upsertChat(t, seq, asked);
          this.addChatToList(t.id);
          this.hangThread(a.msgId, t, seq);
          if ((this.chats.get(t.id)?.data ?? t).last_message == null) this.ensureEmptyThreadSlice(t.id);
          this.notifyChatsAndSearches();
          this.notifyMessages(a.chatId);
        }
        return res as HubActionResult<A>;
      }
      case "startThread": {
        if (!this.transport.startThread) {
          return { ok: false, status: 501, error: "starting a thread directly is not supported" } as HubActionResult<A>;
        }
        const res = await this.transport.startThread({
          chatId: a.chatId,
          text: a.text,
          ...(a.refs?.length ? { refs: a.refs } : {}),
          attachments: a.attachments,
          idempotencyKey: a.idempotencyKey,
          ...(a.replyTo !== undefined ? { replyTo: a.replyTo } : {}),
          ...(a.title !== undefined ? { title: a.title } : {}),
        });
        if (res.ok) {
          const { message, thread } = res.value;
          this.applyIncomingMessage(message, undefined, undefined, asked);
          const seq = ++this.liveSeq;
          this.upsertChat(thread, seq, asked);
          this.addChatToList(thread.id);
          // It may be archived since, or not theirs any more.
          const known = this.chats.get(thread.id)?.data;
          if (known) this.syncThreadSlicesForChat(known);
          this.hangThread(message.id, thread, seq);
          if ((known ?? thread).last_message == null) this.ensureEmptyThreadSlice(thread.id);
          this.notifyChatsAndSearches();
          this.notifyMessages(a.chatId);
        }
        return res as HubActionResult<A>;
      }
      case "stopRun": {
        if (!this.transport.stopRun) {
          return { ok: false, status: 501, error: "stopping a run is not supported" } as HubActionResult<A>;
        }
        // The chat's status follows when the run ends (`context_state_changed`).
        return (await this.transport.stopRun(a.chatId)) as HubActionResult<A>;
      }
      case "updateChat": {
        if (!this.transport.updateChat) {
          return { ok: false, status: 501, error: "chat updates are not supported" } as HubActionResult<A>;
        }
        const res = await this.transport.updateChat(a.chatId, a.body);
        if (res.ok) {
          const seq = ++this.liveSeq;
          const prev = this.chats.get(a.chatId)?.data;
          const next = res.value;
          if (!this.upsertChat(next, seq, asked)) return res as HubActionResult<A>;
          this.addChatToList(next.id);
          this.recountThreads(next, prev);
          this.syncThreadSlicesForChat(next);
          this.syncChatSearchSlicesForChat(next);
          if (next.kind === "thread" && next.parent_chat_id != null) {
            const wasArchived = !!prev?.archived_at;
            const isArchived = !!next.archived_at;
            if (wasArchived !== isArchived) {
              if (next.root_message_id != null) {
                this.syncRootMessageThreadArchived(next.parent_chat_id, next.root_message_id, next, isArchived, seq);
              }
            }
          }
          this.notifyChatsAndSearches();
        }
        return res as HubActionResult<A>;
      }
      case "pairChat": {
        const res = await this.transport.pairChat(a.bot);
        if (res.ok) {
          const seq = ++this.liveSeq;
          this.upsertChat(res.value, seq, asked);
          this.addChatToList(res.value.id);
          this.recountThreads(res.value);
          this.notifyChatsAndSearches();
        }
        return res as HubActionResult<A>;
      }
      case "markRead": {
        const res = await this.transport.markRead(a.chatId, a.seq);
        if (res.ok) this.readUpTo(a.chatId, a.seq);
        return res as HubActionResult<A>;
      }
      case "loadOlderMessages": {
        return (await this.loadOlderMessages(a.chatId, a.limit ?? DEFAULT_HISTORY_LIMIT)) as HubActionResult<A>;
      }
      case "findMessages": {
        const { chatId, q, before } = a;
        const none = { ok: false, status: 0, error: "This server cannot search a chat" } as const;
        return ((await this.transport.findMessages?.(chatId, { q, ...(before !== undefined ? { before } : {}) })) ?? none) as HubActionResult<A>;
      }
      case "loadMessagesUntil": {
        return (await this.loadMessagesUntil(a.chatId, a.targetId, a.limit ?? DEFAULT_HISTORY_LIMIT)) as HubActionResult<A>;
      }
      case "loadOlderRunLog": {
        return (await this.loadOlderRunLog(a)) as HubActionResult<A>;
      }
      case "resetRunLog": {
        return (await this.resetRunLog(a)) as HubActionResult<A>;
      }
      case "loadMoreChats": {
        return (await this.loadMoreChats(a.q, a.limit ?? DEFAULT_SEARCH_LIMIT, a.chatKind ?? null)) as HubActionResult<A>;
      }
      case "loadMoreThreads": {
        return (await this.loadMoreThreads(
          a.parentChatId,
          a.q ?? "",
          a.archived ?? false,
          a.limit ?? DEFAULT_SEARCH_LIMIT,
        )) as HubActionResult<A>;
      }
      case "loadMoreResources": {
        return (await this.loadMoreResources({
          q: a.q,
          ...(a.kinds ? { kinds: a.kinds } : {}),
          ...(a.scope ? { scope: a.scope } : {}),
          ...(a.limit !== undefined ? { limit: a.limit } : {}),
        })) as HubActionResult<A>;
      }
      case "createBot": {
        if (!this.transport.createBot) {
          return { ok: false, status: 501, error: "createBot not supported" } as HubActionResult<A>;
        }
        const res = await this.transport.createBot(a.bot);
        if (res.ok) {
          const seq = ++this.liveSeq;
          this.bots.set(res.value.name, { data: res.value, rev: ++this.entityRev, liveRev: seq });
          if (!this.botsList.names.includes(res.value.name)) {
            this.botsList.names = [...this.botsList.names, res.value.name];
          }
          this.botsList.status = "ready";
          this.botsList.error = null;
          this.botsList.rev++;
          this.notifyBots();
          void this.fetchBotsList(true);
        }
        return res as HubActionResult<A>;
      }
      case "renameBot": {
        if (!this.transport.renameBot) {
          return { ok: false, status: 501, error: "renameBot not supported" } as HubActionResult<A>;
        }
        const res = await this.transport.renameBot(a.bot, a.to);
        if (res.ok) {
          const seq = ++this.liveSeq;
          this.bots.delete(a.bot);
          this.bots.set(res.value.name, { data: res.value, rev: ++this.entityRev, liveRev: seq });
          this.botsList.names = this.botsList.names.map((n) => (n === a.bot ? res.value.name : n));
          this.botsList.rev++;
          this.notifyBots();
          // Its chats carry the name in their members and titles.
          this.touch("bots", { force: true });
          this.touch("chats", { force: true });
        }
        return res as HubActionResult<A>;
      }
      case "addPin": {
        const { item, size, before } = a;
        const body = { item, ...(size ? { size } : {}), ...(before !== undefined ? { before } : {}) };
        return (await this.changePins(() => this.transport.addPin?.(body))) as HubActionResult<A>;
      }
      case "setPin": {
        const { item, size, before } = a;
        const body = { ...(size ? { size } : {}), ...(before !== undefined ? { before } : {}) };
        return (await this.changePins(() => this.transport.setPin?.(item, body))) as HubActionResult<A>;
      }
      case "removePin": {
        return (await this.changePins(() => this.transport.removePin?.(a.item))) as HubActionResult<A>;
      }
      case "readInbox": {
        const body: InboxReadBody = a.all ? { all: true, upto: a.upto } : { group: a.group ?? "", upto: a.upto };
        return (await this.readInbox(body)) as HubActionResult<A>;
      }
      case "archiveInbox": {
        return (await this.archiveInbox({ group: a.group, upto: a.upto })) as HubActionResult<A>;
      }
      case "unarchiveInbox": {
        return (await this.unarchiveInbox(a.body)) as HubActionResult<A>;
      }
      case "unreadInbox": {
        return (await this.unreadInbox({ group: a.group })) as HubActionResult<A>;
      }
      case "listInboxEvents": {
        if (!this.transport.listInboxEvents) {
          return { ok: false, status: 501, error: "inbox is not supported" } as HubActionResult<A>;
        }
        return (await this.transport.listInboxEvents(a.group, {
          ...(a.before !== undefined ? { before: a.before } : {}),
          ...(a.archived ? { archived: true } : {}),
        })) as HubActionResult<A>;
      }
      case "addRuntime": {
        if (!this.transport.addRuntime) {
          return { ok: false, status: 501, error: "addRuntime not supported" } as HubActionResult<A>;
        }
        const res = await this.transport.addRuntime(a.harness, a.node);
        if (res.ok) void this.fetchRuntimes(true);
        return res as HubActionResult<A>;
      }
      case "installRuntime": {
        if (!this.transport.installRuntime) {
          return { ok: false, status: 501, error: "installRuntime not supported" } as HubActionResult<A>;
        }
        const res = await this.transport.installRuntime(a.harness, a.node);
        if (res.ok) void this.fetchRuntimes(true);
        return res as HubActionResult<A>;
      }
      case "loginRuntime": {
        if (!this.transport.loginRuntime) {
          return { ok: false, status: 501, error: "loginRuntime not supported" } as HubActionResult<A>;
        }
        return (await this.transport.loginRuntime(a.name, { method: a.method, provider: a.provider }, a.node)) as HubActionResult<A>;
      }
      case "submitForm": {
        if (!this.transport.submitForm) {
          return { ok: false, status: 501, error: "submitForm not supported" } as HubActionResult<A>;
        }
        const res = await this.transport.submitForm(a.formId, a.sealed);
        if (res.ok) {
          const seq = ++this.liveSeq;
          const rec = this.ensureFormRecord(a.formId);
          rec.data = res.value;
          rec.status = "ready";
          rec.error = null;
          rec.updatedAt = this.clock.now();
          rec.liveRev = Math.max(rec.liveRev, seq);
          rec.rev++;
          this.notifyForm(a.formId);
        }
        return res as HubActionResult<A>;
      }
      case "setNodeStt": {
        if (!this.transport.setNodeStt) {
          return { ok: false, status: 501, error: "setNodeStt not supported" } as HubActionResult<A>;
        }
        const res = await this.transport.setNodeStt(a.node, a.model);
        if (res.ok) this.applyNodeStt(a.node, res.value);
        return res as HubActionResult<A>;
      }
      case "installNodeStt": {
        if (!this.transport.installNodeStt) {
          return { ok: false, status: 501, error: "installNodeStt not supported" } as HubActionResult<A>;
        }
        const res = await this.transport.installNodeStt(a.node, a.model);
        if (res.ok) void this.fetchNodeStt(a.node, true);
        return res as HubActionResult<A>;
      }
      case "cancelNodeStt": {
        if (!this.transport.cancelNodeStt) {
          return { ok: false, status: 501, error: "cancelNodeStt not supported" } as HubActionResult<A>;
        }
        const res = await this.transport.cancelNodeStt(a.node, a.model);
        if (res.ok) void this.fetchNodeStt(a.node, true);
        return res as HubActionResult<A>;
      }
      case "removeNodeStt": {
        if (!this.transport.removeNodeStt) {
          return { ok: false, status: 501, error: "removeNodeStt not supported" } as HubActionResult<A>;
        }
        const res = await this.transport.removeNodeStt(a.node, a.model);
        if (res.ok) void this.fetchNodeStt(a.node, true);
        return res as HubActionResult<A>;
      }
      default:
        return (await this.manage(a)) as HubActionResult<A>;
    }
  }

  /** Sends a management write and reads what it changed again: a saved value (`SAVES`) before it answers. */
  private async manage(a: ManageAction): Promise<Result<unknown>> {
    if (!this.transport.manage) return { ok: false, status: 501, error: `${a.type} not supported` };
    // The server has no such check itself, so it is made right before the write.
    if (a.type === "editBot" && a.expect) {
      if (!this.transport.getBot) return { ok: false, status: 501, error: "the bot cannot be read" };
      const now = await this.transport.getBot(a.bot);
      if (!now.ok) return now;
      const parts = changedParts(now.value.bot, a.expect);
      if (parts.length > 0) {
        this.touch("bots", { force: true });
        return { ok: false, status: CHANGED, error: `${a.bot}'s ${parts.join(" and ")} changed meanwhile` };
      }
    }
    const res = await this.transport.manage(a);
    if (!res.ok) return res;
    if (SAVES.has(a.type) && !(a.type === "migrateNode" && a.dryRun)) await Promise.all(MANAGE_SCOPES[a.type].map((scope) => this.readBack(scope)));
    else for (const scope of MANAGE_SCOPES[a.type]) this.touch(scope, { force: true });
    return res;
  }

  /** Reads `scope` again, and waits until what is on show of it was read after this call. */
  private async readBack(scope: ManageScope): Promise<void> {
    const { list, view } = {
      bots: { list: this.botsList, view: "bot.detail" },
      nodes: { list: this.nodesList, view: "node.detail" },
      runtimes: { list: this.runtimesSlice, view: "runtimes.list" },
      rules: { list: null, view: "rules.list" },
    }[scope];
    // A list joins the read under way, which may have left before the write.
    if (list) await this.settled(list);
    this.executeTouch(scope, true);
    const views = [...this.canvasViews.values()].filter((s) => s.spec.kind === view && s.refCount > 0);
    await Promise.all([...(list ? [list] : []), ...views].map((s) => this.settled(s)));
  }

  /** Waits for `slice`'s read under way, or for the one that took its place meanwhile. */
  private async settled(slice: { inFlight: InFlight | null }): Promise<void> {
    for (let flight = slice.inFlight; flight; ) {
      // A read that failed is told by its view; the write went through.
      await flight.promise.catch(() => undefined);
      flight = flight.controller.signal.aborted && slice.inFlight !== flight ? slice.inFlight : null;
    }
  }

  private ensureEmptyThreadSlice(threadId: number): void {
    const slice = this.messagesByChat.get(threadId);
    if (!slice) {
      this.messagesByChat.set(threadId, {
        chatId: threadId,
        limit: DEFAULT_HISTORY_LIMIT,
        ids: [],
        status: "ready",
        error: null,
        hasMore: false,
        loadingOlder: false,
        older: null,
        apart: new Set(),
        joins: false,
        replied: new Set(),
        updatedAt: this.clock.now(),
        rev: 1,
        inFlight: null,
        refCount: 0,
        lastUnobservedAt: this.clock.now(),
      });
      this.schedulePrune();
    } else if (slice.status === "idle") {
      slice.status = "ready";
      slice.hasMore = false;
      slice.updatedAt = this.clock.now();
      slice.rev++;
    }
  }

  // ---- Fetching & Merging (with Epoch + liveSeq Race Safety) -------------

  private async fetchChatsList(force: boolean): Promise<void> {
    if (!this.connected || this.disposed) return;
    const now = this.clock.now();
    const slice = this.chatsList;
    const archived = this.archiveReaders > 0;
    if (!force && (!archived || slice.archived) && slice.status === "ready" && now - slice.updatedAt < this.freshMs.chats) return;
    if (slice.inFlight && slice.inFlight.epoch === this.epoch) {
      // The archive can open while the ordinary list is on its way.
      if (force || (archived && !slice.inFlight.archived)) slice.inFlight.missed = true;
      return slice.inFlight.promise;
    }

    const reqEpoch = this.epoch;
    const startSeq = this.liveSeq;
    const seenBefore = this.captureSeen();
    const controller = new AbortController();

    if (slice.status === "idle") {
      slice.status = "loading";
      slice.error = null;
      this.notifyChatsSummary();
    }

    const promise = (async () => {
      const endFetch = this.beginFetch();
      let res: Result<Chat[]>;
      try {
        res = await this.transport.listChats(controller.signal, archived);
      } catch (e) {
        res = { ok: false, status: 0, error: e instanceof Error ? e.message : String(e) };
      } finally {
        endFetch();
      }
      if (this.disposed || reqEpoch !== this.epoch) return;
      let again = false;
      if (slice.inFlight?.controller === controller) {
        again = slice.inFlight.missed === true;
        slice.inFlight = null;
      }

      if (!res.ok) {
        if (slice.updatedAt === 0 && slice.lastLoadedAt === undefined) {
          slice.status = "error";
          slice.error = res.error;
        } else {
          slice.status = "ready";
          slice.error = null;
          slice.failedRefresh = true;
        }
        slice.rev++;
        this.notifyChatsSummary();
        return;
      }

      if (slice.status === "error") this.rereadFailed();
      const nextIds: number[] = [];
      const seen = new Set<number>();
      const changedChats: Chat[] = [];
      const startedWorking: number[] = [];
      for (const c of res.value) {
        const removedAt = this.removedChats.get(c.id);
        if (removedAt !== undefined && removedAt > startSeq) continue;
        const prev = this.chats.get(c.id)?.data;
        // A message told meanwhile moves a chat on, and says nothing of its status.
        if (!this.mergeRestChat(c, startSeq, true)) {
          again = true;
        } else {
          const merged = this.chats.get(c.id)?.data;
          if (merged && (!prev || !sameJson(prev, merged))) changedChats.push(merged);
          if (prev?.status !== "working" && merged?.status === "working") startedWorking.push(c.id);
        }
        if (!seen.has(c.id)) {
          seen.add(c.id);
          nextIds.push(c.id);
        }
      }
      // Preserve any chats created/updated by WS after this REST fetch started.
      for (const id of slice.ids) {
        if (seen.has(id)) continue;
        const rec = this.chats.get(id);
        if (rec && rec.liveRev > startSeq) {
          seen.add(id);
          nextIds.push(id);
          again = true;
        }
      }

      this.listedAt = ++this.liveSeq;
      slice.archived = archived;
      slice.ids = nextIds;
      slice.status = "ready";
      slice.error = null;
      const loadedAt = this.clock.now();
      slice.updatedAt = loadedAt;
      slice.seen = seenBefore;
      this.recordLoaded(slice, loadedAt);
      if (this.store) {
        this.storePutChats(changedChats, loadedAt);
        this.writeStoreView("chats.summary", "chats.summary", { archived }, loadedAt, seenBefore);
      }
      slice.rev++;
      this.notifyChatsAndSearches();
      if (startedWorking.length > 0) {
        const contexts = new Set(startedWorking.map((id) => `axe_chat:${id}`));
        this.refreshCanvasViews((s) => {
          if (s.kind !== "runs.list" || !s.context || !contexts.has(s.context)) return false;
          const runSlice = this.canvasViews.get(canvasKey(s));
          return !(runSlice?.data as RunsListItem[] | undefined)?.some((r) => r.live);
        }, true);
      }
      if (again) this.touch("chats", { force: true });
    })();

    slice.inFlight = { epoch: reqEpoch, startSeq, controller, promise, archived };
    return promise;
  }

  private async fetchMessages(chatId: number, limit: number, force: boolean): Promise<void> {
    if (!this.connected || this.disposed) return;
    const slice = this.ensureMessagesSlice(chatId, limit);
    const now = this.clock.now();
    if (!force && slice.status === "ready" && now - slice.updatedAt < this.freshMs.messages) return;
    if (slice.inFlight && slice.inFlight.epoch === this.epoch) {
      // What it was called for may have happened after this request was answered.
      if (force) slice.inFlight.missed = true;
      return slice.inFlight.promise;
    }

    const reqEpoch = this.epoch;
    const startSeq = this.liveSeq;
    const seenBefore = this.captureSeen();
    if (!slice.loadingOlder) slice.replied.clear();
    const controller = new AbortController();

    if (slice.status === "idle") {
      slice.status = "loading";
      slice.error = null;
      this.notifyMessages(chatId);
    }

    const promise = (async () => {
      const endFetch = this.beginFetch();
      let res: Result<ChatMessage[]>;
      try {
        res = await this.transport.listMessages(chatId, { limit: slice.limit }, controller.signal);
      } catch (e) {
        res = { ok: false, status: 0, error: e instanceof Error ? e.message : String(e) };
      } finally {
        endFetch();
      }
      if (this.disposed || reqEpoch !== this.epoch) return;
      let again = false;
      if (slice.inFlight?.controller === controller) {
        again = slice.inFlight.missed === true;
        slice.inFlight = null;
      }
      // The chat was removed while this was in flight: its messages are gone,
      // not stale-but-current, so the response must not bring them back.
      if (this.removedAfter(chatId, startSeq)) {
        if (again && !this.goneChats.has(chatId) && slice.refCount > 0) {
          void this.fetchMessages(chatId, slice.limit, true);
        } else if (slice.status === "loading") {
          slice.status = "ready";
          slice.updatedAt = STALE;
          slice.hasMore = false;
          slice.rev++;
          this.notifyMessages(chatId);
        }
        return;
      }

      if (!res.ok) {
        if (res.status === 403 || res.status === 404) {
          this.storeDeleteChat(chatId);
          slice.ids = [];
          slice.lastLoadedAt = undefined;
          slice.updatedAt = 0;
          slice.status = "error";
          slice.error = res.error;
        } else if (slice.updatedAt === 0 && slice.lastLoadedAt === undefined) {
          slice.status = "error";
          slice.error = res.error;
        } else {
          slice.status = "ready";
          slice.error = null;
          slice.failedRefresh = true;
        }
        slice.rev++;
        this.notifyMessages(chatId);
        return;
      }

      const idSet = new Set<number>();
      for (const m of res.value) {
        // A thread counted on meanwhile may count a reply twice, or be archived.
        if (!this.mergeRestMessage(m, startSeq) || slice.replied.has(m.id)) void this.rereadMessage(chatId, m.id);
        idSet.add(m.id);
      }
      // Preserve messages that arrived via WS while REST was in flight, or older
      // pages loaded.
      const first = res.value[0]?.id ?? 0;
      const last = res.value.at(-1)?.id ?? 0;
      // What they said themselves came without what was said before it.
      const joined = slice.joins && res.value.some((m) => slice.apart.has(m.id) && this.messages.get(m.id)?.liveRev === 0);
      for (const id of slice.ids) {
        const rec = this.messages.get(id);
        const live = rec !== undefined && rec.liveRev > startSeq;
        if (slice.apart.has(id) && !joined ? live && id > last : live || (rec && id < first)) idSet.add(id);
      }
      slice.apart.clear();
      slice.joins = false;

      slice.ids = [...idSet].sort((a, b) => a - b);
      slice.hasMore = res.value.length >= slice.limit;
      slice.status = "ready";
      slice.error = null;
      const loadedAt = this.clock.now();
      slice.updatedAt = again ? STALE : loadedAt;
      slice.seen = again ? null : seenBefore;
      this.recordLoaded(slice, loadedAt);
      if (this.store) {
        // Only the global WS stream advances `meta.message_at` (all-chats cursor);
        // a single chat's REST history must not skip unseen messages in other chats.
        this.storePutMessages(chatId, res.value);
        this.storeTouchChatOpened(chatId, loadedAt);
        this.writeStoreView(`chat.messages:${chatId}`, "chat.messages", { ok: 1 }, loadedAt, again ? null : seenBefore);
      }
      slice.rev++;
      this.notifyMessages(chatId);
      if (again && slice.refCount > 0) void this.fetchMessages(chatId, slice.limit, true);
    })();

    slice.inFlight = { epoch: reqEpoch, startSeq, controller, promise };
    return promise;
  }

  /** Whether chat `chatId` was removed after live sequence `seq`. */
  private removedAfter(chatId: number, seq: number): boolean {
    const removedAt = this.removedChats.get(chatId);
    return removedAt !== undefined && removedAt > seq;
  }

  /** One at a time: another call for the same chat gets what the first one loads. */
  private loadOlderMessages(chatId: number, limit: number): Promise<Result<{ loaded: number; hasMore: boolean }>> {
    const slice = this.messagesByChat.get(chatId);
    if (slice?.older) return slice.older;
    const older = this.readOlderMessages(chatId, limit);
    if (slice?.loadingOlder) slice.older = older;
    return older;
  }

  private async readOlderMessages(chatId: number, limit: number): Promise<Result<{ loaded: number; hasMore: boolean }>> {
    const slice = this.messagesByChat.get(chatId);
    if (!slice || slice.status !== "ready") {
      return { ok: true, value: { loaded: 0, hasMore: false } };
    }
    const before = slice.ids[0];
    if (before === undefined) {
      slice.hasMore = false;
      this.notifyMessages(chatId);
      return { ok: true, value: { loaded: 0, hasMore: false } };
    }

    if (!this.connected && this.store) {
      const older = this.store.listMessages(chatId, { before, limit });
      if (older.length === 0) {
        return { ok: false, status: 0, error: "offline" };
      }
      const existing = new Set(slice.ids);
      let added = 0;
      for (const m of older) {
        if (!this.messages.has(m.id)) {
          this.messages.set(m.id, { data: m, rev: ++this.entityRev, liveRev: 0, threadRev: 0 });
        }
        if (!existing.has(m.id)) {
          existing.add(m.id);
          added++;
        }
      }
      slice.ids = [...existing].sort((a, b) => a - b);
      slice.rev++;
      this.notifyMessages(chatId);
      return { ok: true, value: { loaded: added, hasMore: slice.hasMore } };
    }

    const reqEpoch = this.epoch;
    const startSeq = this.liveSeq;
    if (!slice.inFlight) slice.replied.clear();
    slice.loadingOlder = true;
    this.notifyMessages(chatId);

    let res: Result<ChatMessage[]>;
    try {
      res = await this.transport.listMessages(chatId, { before, limit });
    } catch (e) {
      res = { ok: false, status: 0, error: e instanceof Error ? e.message : String(e) };
    }
    if (this.disposed || reqEpoch !== this.epoch) {
      return { ok: false, status: 0, error: "connection changed" };
    }

    // Another load may run since it was let in again.
    if (this.removedAfter(chatId, startSeq)) return { ok: true, value: { loaded: 0, hasMore: false } };
    slice.loadingOlder = false;
    slice.older = null;
    // Let in again meanwhile: what this page came before is gone, or will be.
    if (slice.apart.has(before) || !slice.ids.includes(before)) {
      this.notifyMessages(chatId);
      return { ok: true, value: { loaded: 0, hasMore: slice.hasMore } };
    }
    if (!res.ok) {
      this.notifyMessages(chatId);
      return res;
    }

    const existing = new Set(slice.ids);
    let added = 0;
    for (const m of res.value) {
      if (!this.mergeRestMessage(m, startSeq) || slice.replied.has(m.id)) void this.rereadMessage(chatId, m.id);
      if (!existing.has(m.id)) {
        existing.add(m.id);
        added++;
      }
    }
    slice.ids = [...existing].sort((a, b) => a - b);
    slice.hasMore = res.value.length >= limit;
    this.storePutMessages(chatId, res.value);
    slice.rev++;
    this.notifyMessages(chatId);
    return { ok: true, value: { loaded: added, hasMore: slice.hasMore } };
  }

  private async loadMessagesUntil(chatId: number, targetId: number, limit: number): Promise<Result<{ found: boolean }>> {
    const reqEpoch = this.epoch;
    for (;;) {
      if (this.disposed || reqEpoch !== this.epoch) {
        return { ok: false, status: 0, error: "connection changed" };
      }
      const slice = this.messagesByChat.get(chatId);
      if (!slice || slice.status !== "ready") {
        if (slice?.inFlight && slice.inFlight.epoch === reqEpoch) {
          await slice.inFlight.promise;
          continue;
        }
        if (this.connected && (!slice || slice.status === "idle")) {
          await this.fetchMessages(chatId, limit, false);
          if (this.messagesByChat.get(chatId)?.status === "ready") continue;
        }
        return { ok: true, value: { found: false } };
      }
      if (slice.ids.includes(targetId)) return { ok: true, value: { found: true } };
      const before = slice.ids[0];
      if (before === undefined || before < targetId) return { ok: true, value: { found: false } };
      const step = await this.loadOlderMessages(chatId, limit);
      if (!step.ok) return step;
      // Another load running beside this one can have brought the same page.
      if (step.value.loaded === 0 && slice.ids[0] === before) return { ok: true, value: { found: slice.ids.includes(targetId) } };
    }
  }

  private async fetchSearch(q: string, limit: number, force: boolean, chatKind: ChatSearchKind | null = null): Promise<void> {
    if (!this.connected || this.disposed) return;
    const key = searchKey(q, limit, chatKind);
    const slice = this.ensureSearchSlice(q, limit, chatKind);
    const now = this.clock.now();
    if (!force && slice.status === "ready" && this.freshMs.search > 0 && now - slice.updatedAt < this.freshMs.search) {
      return;
    }
    if (slice.inFlight && slice.inFlight.epoch === this.epoch) {
      if (force) slice.inFlight.missed = true;
      return slice.inFlight.promise;
    }

    const reqEpoch = this.epoch;
    const startSeq = this.liveSeq;
    const controller = new AbortController();

    if (slice.status === "idle") {
      slice.status = "loading";
      slice.error = null;
      this.notifySearch(key);
    }

    const promise = (async () => {
      let res: Result<{ chats: Chat[]; next: string | null }>;
      try {
        const trimmed = q.trim();
        const query: ChatQuery = { limit };
        if (trimmed) query.q = trimmed;
        if (chatKind) query.kind = chatKind;
        res = await this.transport.pageChats(query, controller.signal);
      } catch (e) {
        res = { ok: false, status: 0, error: e instanceof Error ? e.message : String(e) };
      }
      if (this.disposed || reqEpoch !== this.epoch) return;
      if (slice.inFlight?.controller === controller) slice.inFlight = null;

      if (!res.ok) {
        if (slice.updatedAt === 0) {
          slice.ids = [];
          slice.next = null;
          slice.status = "error";
          slice.error = res.error;
        } else {
          slice.status = "ready";
          slice.error = null;
          slice.failedRefresh = true;
        }
        slice.rev++;
        this.notifySearch(key);
        return;
      }

      const nextIds: number[] = [];
      const seen = new Set<number>();
      const taken = new Set<number>();
      for (const c of res.value.chats) {
        const removedAt = this.removedChats.get(c.id);
        if (removedAt !== undefined && removedAt > startSeq) continue;
        if (this.mergeRestChat(c, startSeq, taken.has(c.parent_chat_id ?? -1))) taken.add(c.id);
        if (!seen.has(c.id)) {
          seen.add(c.id);
          nextIds.push(c.id);
        }
      }

      slice.ids = nextIds;
      slice.next = res.value.next;
      slice.status = "ready";
      slice.error = null;
      const loadedAt = this.clock.now();
      slice.updatedAt = loadedAt;
      this.recordLoaded(slice, loadedAt);
      slice.rev++;
      this.notifySearch(key);
      // Also notify chats.summary in case normalized chat metadata updated
      this.notifyChatsSummary();
    })();

    slice.inFlight = { epoch: reqEpoch, startSeq, controller, promise };
    return promise;
  }

  private async loadMoreChats(q: string, limit: number, chatKind: ChatSearchKind | null = null): Promise<Result<{ loaded: number; next: string | null }>> {
    const key = searchKey(q, limit, chatKind);
    const slice = this.chatSearches.get(key);
    if (!slice || slice.status !== "ready" || !slice.next || slice.loadingMore) {
      return { ok: true, value: { loaded: 0, next: slice?.next ?? null } };
    }

    const reqEpoch = this.epoch;
    const startSeq = this.liveSeq;
    const cursor = slice.next;
    slice.loadingMore = true;
    this.notifySearch(key);

    let res: Result<{ chats: Chat[]; next: string | null }>;
    try {
      const trimmed = q.trim();
      const query: ChatQuery = { cursor, limit };
      if (trimmed) query.q = trimmed;
      if (chatKind) query.kind = chatKind;
      res = await this.transport.pageChats(query);
    } catch (e) {
      res = { ok: false, status: 0, error: e instanceof Error ? e.message : String(e) };
    }
    if (this.disposed || reqEpoch !== this.epoch) {
      return { ok: false, status: 0, error: "connection changed" };
    }

    slice.loadingMore = false;
    if (!res.ok) {
      // Stop pagination on failure and surface the error (no retry loop).
      slice.next = null;
      slice.error = res.error;
      slice.rev++;
      this.notifySearch(key);
      return res;
    }

    const seen = new Set(slice.ids);
    const taken = new Set<number>();
    let added = 0;
    for (const c of res.value.chats) {
      const removedAt = this.removedChats.get(c.id);
      if (removedAt !== undefined && removedAt > startSeq) continue;
      if (this.mergeRestChat(c, startSeq, taken.has(c.parent_chat_id ?? -1))) taken.add(c.id);
      if (!seen.has(c.id)) {
        seen.add(c.id);
        slice.ids.push(c.id);
        added++;
      }
    }
    slice.next = res.value.next;
    slice.error = null;
    slice.rev++;
    this.notifySearch(key);
    this.notifyChatsSummary();
    return { ok: true, value: { loaded: added, next: slice.next } };
  }

  // ---- Ref Batching ------------------------------------------------------

  private queueRefs(refs: string[], force = false): void {
    const now = this.clock.now();
    let queued = false;
    for (const r of refs) {
      const rec = this.ensureRef(r);
      if (!force && rec.status === "ready" && now - rec.updatedAt < this.freshMs.refs) continue;
      if (this.refInFlight.has(r)) continue;
      if (rec.status === "idle") rec.status = "loading";
      this.pendingRefs.add(r);
      queued = true;
    }
    if (queued && this.refBatchTimer === null) {
      this.refBatchTimer = this.clock.setTimeout(() => {
        this.refBatchTimer = null;
        void this.flushRefs();
      }, 0);
    }
  }

  private async flushRefs(): Promise<void> {
    if (this.disposed || !this.connected || this.pendingRefs.size === 0) return;
    const batch = [...this.pendingRefs];
    this.pendingRefs.clear();
    const reqEpoch = this.epoch;

    for (let i = 0; i < batch.length; i += RESOLVE_CAP) {
      const part = batch.slice(i, i + RESOLVE_CAP);
      for (const r of part) this.refInFlight.add(r);
      const controller = new AbortController();
      this.refControllers.add(controller);

      let res: Result<ResolvedRef[]>;
      try {
        res = await this.transport.resolveRefs(part, controller.signal);
      } catch (e) {
        res = { ok: false, status: 0, error: e instanceof Error ? e.message : String(e) };
      }

      this.refControllers.delete(controller);
      for (const r of part) this.refInFlight.delete(r);

      if (this.disposed || reqEpoch !== this.epoch) return;

      const now = this.clock.now();
      if (!res.ok) {
        for (const r of part) {
          const rec = this.ensureRef(r);
          if (rec.lastLoadedAt === undefined) {
            rec.data = null;
            rec.status = "error";
            rec.error = res.error;
            rec.updatedAt = now;
          } else {
            rec.failedRefresh = true;
          }
          rec.rev++;
        }
      } else {
        const byRef = new Map(res.value.map((x) => [x.ref, x]));
        for (const r of part) {
          const rec = this.ensureRef(r);
          rec.data = byRef.get(r) ?? { ref: r, found: false, error: "not resolved" };
          rec.status = "ready";
          rec.error = null;
          rec.updatedAt = now;
          rec.lastLoadedAt = now;
          rec.failedRefresh = false;
          rec.rev++;
          if (rec.data.found) this.writeStoreView(`ref:${r}`, "ref", rec.data, now, null);
          else this.deleteStoreView(`ref:${r}`);
        }
      }
      this.notifyRefs(new Set(part));
    }
  }

  // ---- Primitive Fetches (Bots, Nodes, Runtimes, Forms, Node STT) --------

  private async fetchBotsList(force: boolean): Promise<void> {
    if (!this.connected || this.disposed || !this.transport.listBots) return;
    const now = this.clock.now();
    const slice = this.botsList;
    if (!force && slice.status === "ready" && now - slice.updatedAt < this.freshMs.bots) return;
    if (slice.inFlight && slice.inFlight.epoch === this.epoch) {
      if (force) slice.inFlight.missed = true;
      return slice.inFlight.promise;
    }

    const reqEpoch = this.epoch;
    const startSeq = this.liveSeq;
    const seenBefore = this.captureSeen();
    const controller = new AbortController();

    if (slice.status === "idle") {
      slice.status = "loading";
      slice.error = null;
      this.notifyBots();
    }

    const promise = (async () => {
      let res: Result<BotSummary[]>;
      try {
        res = await this.transport.listBots!(controller.signal);
      } catch (e) {
        res = { ok: false, status: 0, error: e instanceof Error ? e.message : String(e) };
      }
      if (this.disposed || reqEpoch !== this.epoch) return;
      const loadedAt = this.settle(slice, controller, () => this.fetchBotsList(false));

      if (!res.ok) {
        // Keep cached list on background refresh failure; next trigger retries.
        if (res.status === 403 || res.status === 404) {
          this.deleteStoreView("bots.list");
          slice.names = [];
          slice.lastLoadedAt = undefined;
          slice.updatedAt = 0;
          slice.status = "error";
          slice.error = res.error;
          slice.refused = res.status === 403;
          slice.rev++;
          this.notifyBots();
        } else if (slice.updatedAt === 0 && slice.lastLoadedAt === undefined) {
          slice.status = "error";
          slice.error = res.error;
          slice.refused = res.status === 403;
          slice.rev++;
          this.notifyBots();
        } else if (!slice.failedRefresh) {
          slice.failedRefresh = true;
          slice.rev++;
          this.notifyBots();
        }
        return;
      }

      const nextNames: string[] = [];
      const seen = new Set<string>();
      for (const b of res.value) {
        if (!seen.has(b.name)) {
          seen.add(b.name);
          nextNames.push(b.name);
        }
        const existing = this.bots.get(b.name);
        if (!existing || existing.liveRev <= startSeq) {
          this.bots.set(b.name, { data: b, rev: ++this.entityRev, liveRev: existing?.liveRev ?? 0 });
        }
      }
      // Preserve any bot created locally while REST was in flight.
      for (const name of slice.names) {
        if (seen.has(name)) continue;
        const rec = this.bots.get(name);
        if (rec && rec.liveRev > startSeq) {
          seen.add(name);
          nextNames.push(name);
        }
      }
      // Remove bots no longer present (e.g. externally renamed/deleted).
      for (const name of [...this.bots.keys()]) {
        if (!seen.has(name)) this.bots.delete(name);
      }

      slice.names = nextNames;
      slice.status = "ready";
      slice.error = null;
      slice.refused = false;
      slice.updatedAt = loadedAt;
      slice.seen = seenBefore;
      this.recordLoaded(slice, loadedAt);
      this.writeStoreView("bots.list", "bots.list", this.getBots(), loadedAt, seenBefore);
      slice.rev++;
      this.notifyBots();
    })();

    slice.inFlight = { epoch: reqEpoch, startSeq, controller, promise };
    return promise;
  }

  private async fetchNodesList(force: boolean): Promise<void> {
    if (!this.connected || this.disposed || !this.transport.listNodes) return;
    const now = this.clock.now();
    const slice = this.nodesList;
    if (!force && slice.status === "ready" && now - slice.updatedAt < this.freshMs.nodes) return;
    if (slice.inFlight && slice.inFlight.epoch === this.epoch) {
      if (force) slice.inFlight.missed = true;
      return slice.inFlight.promise;
    }

    const reqEpoch = this.epoch;
    const startSeq = this.liveSeq;
    const seenBefore = this.captureSeen();
    const controller = new AbortController();

    if (slice.status === "idle") {
      slice.status = "loading";
      slice.error = null;
      this.notifyNodes();
    }

    const promise = (async () => {
      let res: Result<NodeSummary[]>;
      try {
        res = await this.transport.listNodes!(controller.signal);
      } catch (e) {
        res = { ok: false, status: 0, error: e instanceof Error ? e.message : String(e) };
      }
      if (this.disposed || reqEpoch !== this.epoch) return;
      const loadedAt = this.settle(slice, controller, () => this.fetchNodesList(false));

      if (!res.ok) {
        if (res.status === 403 || res.status === 404) {
          this.deleteStoreView("nodes.list");
          slice.names = [];
          slice.lastLoadedAt = undefined;
          slice.updatedAt = 0;
          slice.status = "error";
          slice.error = res.error;
          slice.rev++;
          this.notifyNodes();
        } else if (slice.updatedAt === 0 && slice.lastLoadedAt === undefined) {
          slice.status = "error";
          slice.error = res.error;
          slice.rev++;
          this.notifyNodes();
        } else if (!slice.failedRefresh) {
          slice.failedRefresh = true;
          slice.rev++;
          this.notifyNodes();
        }
        return;
      }

      const nextNames: string[] = [];
      const seen = new Set<string>();
      for (const n of res.value) {
        if (!seen.has(n.name)) {
          seen.add(n.name);
          nextNames.push(n.name);
        }
        this.nodes.set(n.name, { data: n, rev: ++this.entityRev, liveRev: 0 });
      }
      for (const name of [...this.nodes.keys()]) {
        if (!seen.has(name)) this.nodes.delete(name);
      }

      slice.names = nextNames;
      slice.status = "ready";
      slice.error = null;
      slice.updatedAt = loadedAt;
      slice.seen = seenBefore;
      this.recordLoaded(slice, loadedAt);
      this.writeStoreView("nodes.list", "nodes.list", this.getNodes(), loadedAt, seenBefore);
      slice.rev++;
      this.notifyNodes();
    })();

    slice.inFlight = { epoch: reqEpoch, startSeq, controller, promise };
    return promise;
  }

  private async fetchRuntimes(force: boolean): Promise<void> {
    if (!this.connected || this.disposed || !this.transport.getRuntimes) return;
    const now = this.clock.now();
    const slice = this.runtimesSlice;
    if (!force && slice.status === "ready" && now - slice.updatedAt < this.freshMs.runtimes) return;
    if (slice.inFlight && slice.inFlight.epoch === this.epoch) {
      if (force) slice.inFlight.missed = true;
      return slice.inFlight.promise;
    }

    const reqEpoch = this.epoch;
    const startSeq = this.liveSeq;
    const seenBefore = this.captureSeen();
    const controller = new AbortController();

    if (slice.status === "idle") {
      slice.status = "loading";
      slice.error = null;
      this.notifyRuntimes();
    }

    const promise = (async () => {
      let res: Result<RuntimesView>;
      try {
        res = await this.transport.getRuntimes!({}, controller.signal);
      } catch (e) {
        res = { ok: false, status: 0, error: e instanceof Error ? e.message : String(e) };
      }
      if (this.disposed || reqEpoch !== this.epoch) return;
      const loadedAt = this.settle(slice, controller, () => this.fetchRuntimes(false));

      if (!res.ok) {
        if (res.status === 403 || res.status === 404) {
          this.deleteStoreView("runtimes.list");
          slice.data = null;
          slice.lastLoadedAt = undefined;
          slice.updatedAt = 0;
          slice.status = "error";
          slice.error = res.error;
          slice.rev++;
          this.notifyRuntimes();
        } else if (slice.updatedAt === 0 && slice.lastLoadedAt === undefined) {
          slice.status = "error";
          slice.error = res.error;
          slice.rev++;
          this.notifyRuntimes();
        } else if (!slice.failedRefresh) {
          slice.failedRefresh = true;
          slice.rev++;
          this.notifyRuntimes();
        }
        return;
      }

      slice.data = res.value;
      slice.status = "ready";
      slice.error = null;
      slice.updatedAt = loadedAt;
      slice.seen = seenBefore;
      this.recordLoaded(slice, loadedAt);
      this.writeStoreView("runtimes.list", "runtimes.list", res.value, loadedAt, seenBefore);
      slice.rev++;
      this.notifyRuntimes();
    })();

    slice.inFlight = { epoch: reqEpoch, startSeq, controller, promise };
    return promise;
  }

  private async fetchForm(formId: string, force: boolean): Promise<void> {
    if (!this.connected || this.disposed || !this.transport.getForm) return;
    const rec = this.ensureFormRecord(formId);
    const now = this.clock.now();
    if (!force && rec.status === "ready" && now - rec.updatedAt < this.freshMs.forms) return;
    if (rec.inFlight && rec.inFlight.epoch === this.epoch) {
      return rec.inFlight.promise;
    }

    const reqEpoch = this.epoch;
    const startSeq = this.liveSeq;
    const controller = new AbortController();

    if (rec.status === "idle") {
      rec.status = "loading";
      rec.error = null;
      this.notifyForm(formId);
    }

    const promise = (async () => {
      let res: Result<FormState>;
      try {
        res = await this.transport.getForm!(formId, controller.signal);
      } catch (e) {
        res = { ok: false, status: 0, error: e instanceof Error ? e.message : String(e) };
      }
      if (this.disposed || reqEpoch !== this.epoch) return;
      const loadedAt = this.settle(rec, controller, () => this.fetchForm(formId, false));

      if (!res.ok) {
        if (rec.updatedAt === 0) {
          rec.status = "error";
          rec.error = res.error;
          rec.rev++;
          this.notifyForm(formId);
        }
        return;
      }

      // Never overwrite a newer WS/submitForm state with a stale REST read.
      if (rec.liveRev <= startSeq) {
        rec.data = res.value;
      }
      rec.status = "ready";
      rec.error = null;
      rec.updatedAt = loadedAt;
      this.recordLoaded(rec, loadedAt);
      rec.rev++;
      this.notifyForm(formId);
    })();

    rec.inFlight = { epoch: reqEpoch, startSeq, controller, promise };
    return promise;
  }

  private async fetchNodeStt(node: string, force: boolean): Promise<void> {
    if (!this.connected || this.disposed || !this.transport.getNodeStt) return;
    const slice = this.ensureNodeSttSlice(node);
    const now = this.clock.now();
    if (!force && slice.status === "ready" && now - slice.updatedAt < this.freshMs.nodeStt) return;
    if (slice.inFlight && slice.inFlight.epoch === this.epoch) {
      if (force) slice.inFlight.missed = true;
      return slice.inFlight.promise;
    }

    const reqEpoch = this.epoch;
    const startSeq = this.liveSeq;
    const seenBefore = this.captureSeen();
    const controller = new AbortController();

    if (slice.status === "idle") {
      slice.status = "loading";
      slice.error = null;
      this.notifyNodeStt(node);
    }

    const promise = (async () => {
      let res: Result<SttView>;
      try {
        res = await this.transport.getNodeStt!(node, controller.signal);
      } catch (e) {
        res = { ok: false, status: 0, error: e instanceof Error ? e.message : String(e) };
      }
      if (this.disposed || reqEpoch !== this.epoch) return;
      const loadedAt = this.settle(slice, controller, () => this.fetchNodeStt(node, false));

      if (!res.ok) {
        if (res.status === 403 || res.status === 404) {
          this.deleteStoreView(`node.stt:${node}`);
          slice.data = null;
          slice.lastLoadedAt = undefined;
          slice.updatedAt = 0;
          slice.status = "error";
          slice.error = res.error;
        } else if (slice.updatedAt === 0 && slice.lastLoadedAt === undefined) {
          slice.status = "error";
          slice.error = res.error;
        } else {
          slice.status = "ready";
          slice.error = null;
          slice.failedRefresh = true;
        }
        slice.rev++;
        this.notifyNodeStt(node);
        return;
      }

      slice.data = res.value;
      slice.status = "ready";
      slice.error = null;
      slice.updatedAt = loadedAt;
      slice.seen = seenBefore;
      this.recordLoaded(slice, loadedAt);
      this.writeStoreView(`node.stt:${node}`, "node.stt", res.value, loadedAt, seenBefore);
      slice.rev++;
      this.notifyNodeStt(node);
    })();

    slice.inFlight = { epoch: reqEpoch, startSeq, controller, promise };
    return promise;
  }

  private applyNodeStt(node: string, stt: SttView): void {
    const slice = this.ensureNodeSttSlice(node);
    slice.data = stt;
    slice.status = "ready";
    slice.error = null;
    const now = this.clock.now();
    slice.updatedAt = now;
    this.recordLoaded(slice, now);
    this.writeStoreView(`node.stt:${node}`, "node.stt", stt, now, null);
    slice.rev++;
    this.notifyNodeStt(node);
  }

  // ---- Normalized Entity Helpers -----------------------------------------

  /** Takes `c`; the answer to an action not (false), if something newer was told since that was `asked`. */
  private upsertChat(c: Chat, liveRev: number, asked = Infinity): boolean {
    const existing = this.chats.get(c.id);
    // A list came first, and may be newer than this answer or older.
    if (existing && this.listedAt > asked) this.touch("chats", { force: true });
    if (existing && existing.liveRev > asked) return false;
    // Whoever is out of a chat is out of its threads.
    if (this.removedAfter(c.id, asked) || this.removedAfter(c.parent_chat_id ?? -1, asked)) return false;
    this.chats.set(c.id, {
      data: c,
      rev: ++this.entityRev,
      liveRev: Math.max(existing?.liveRev ?? 0, liveRev),
    });
    this.countInParent(existing?.data, c, liveRev);
    return true;
  }

  /** A thread changed: what its parent counts of it changes as much. `told`: by a live update, not by a page. */
  private countInParent(before: Chat | undefined, thread: Chat | undefined, liveRev: number, told = true): void {
    const rec = this.chats.get((thread ?? before)?.parent_chat_id ?? -1);
    const parent = rec?.data;
    if (!parent?.thread_summary) return;
    const was = this.countOf(before);
    const now = this.countOf(thread);
    const same = now.total === was.total && now.unread === was.unread && now.working === was.working;
    if (same && !told) return;
    // A list asked for before this has the old thread and the old count in it:
    // refuse both.
    rec!.liveRev = Math.max(rec!.liveRev, liveRev);
    if (same) return;
    const sum = (k: keyof ThreadCounts) => Math.max(0, parent.thread_summary![k] + now[k] - was[k]);
    const total = sum("total");
    // The parent's own answer may count the change already, until the list comes.
    const working = Math.min(total, sum("working"));
    this.upsertChat({ ...parent, thread_summary: { total, unread: sum("unread"), working } }, liveRev);
  }

  /**
   * The summary in a live update of `chat` may already count replies that are
   * still to be told, and would then be counted twice. Or it is from before
   * what a list said of `prev`. The list has it right.
   */
  private recountThreads(chat: Chat, prev?: Chat): void {
    if ((chat.thread_summary?.total ?? 0) > 0 || (prev?.thread_summary?.total ?? 0) > 0) this.touch("chats", { force: true });
  }

  private joinedAt(chat: Chat): string | undefined {
    return chat.members.find((m) => m.principal === this.principal && !m.left_at)?.joined_at;
  }

  /**
   * It was out of `chat` for a while, and not told what was said: its messages
   * and threads are read again. `known`: nor was it told that it was out.
   */
  private letInAgain(chat: Chat, known: boolean): void {
    if (chat.parent_chat_id != null) {
      this.recount(chat.parent_chat_id, chat.root_message_id ?? undefined);
      // Its parent's count is from while it was out, or from before.
      if (known) this.touch("chats", { force: true });
    }
    for (const slice of this.chatThreads.values()) {
      if (slice.parentChatId !== chat.id) continue;
      this.markStale(slice);
      if (slice.refCount > 0) void this.fetchThreads(slice.parentChatId, slice.q, slice.archived, slice.limit, true);
    }
    const slice = this.messagesByChat.get(chat.id);
    if (!slice) return;
    this.markStale(slice);
    slice.apart = new Set(slice.ids);
    slice.joins = false;
    if (slice.refCount > 0) void this.fetchMessages(slice.chatId, slice.limit, true);
  }

  /** What a thread adds to its parent's summary, from its first message until it is archived. */
  private countOf(thread: Chat | undefined): ThreadCounts {
    if (!thread || thread.archived_at || thread.last_message == null) return { total: 0, unread: 0, working: 0 };
    const isMember = thread.members.some((m) => m.principal === this.principal && !m.left_at);
    return { total: 1, unread: isMember ? thread.unread : 0, working: thread.status === "working" ? 1 : 0 };
  }

  /**
   * Takes `c` from an answer; false when something newer is known.
   * `withParent`: the same answer had its parent, with the count for it.
   */
  private mergeRestChat(c: Chat, startSeq: number, withParent = false): boolean {
    const existing = this.chats.get(c.id);
    if (existing && existing.liveRev > startSeq) return false;
    this.chats.set(c.id, {
      data: c,
      rev: ++this.entityRev,
      // A list asked for before this one is older, also when it comes later.
      liveRev: startSeq,
    });
    const back = existing !== undefined && this.joinedAt(existing.data) !== this.joinedAt(c);
    if (this.goneChats.delete(c.id) || back) this.letInAgain(c, back);
    else if (!existing && this.chatsList.updatedAt !== 0) this.markNewThread(c);
    if (withParent || back) return true;
    // Whether its parent counts one that is new here only the list tells.
    if (existing) this.countInParent(existing.data, c, ++this.liveSeq, false);
    else if (this.countOf(c).total > 0) void this.fetchChatsList(true);
    return true;
  }

  /** A thread no live update told of, new since the first list, may hang from a message it shows. */
  private markNewThread(c: Chat): void {
    if (c.parent_chat_id == null || c.root_message_id == null || c.archived_at) return;
    if (this.messages.get(c.root_message_id)?.data.thread?.chat_id !== c.id) this.recount(c.parent_chat_id, c.root_message_id);
  }

  private addChatToList(chatId: number): void {
    if (this.chats.has(chatId) && !this.chatsList.ids.includes(chatId)) {
      this.chatsList.ids = [...this.chatsList.ids, chatId];
      this.chatsList.rev++;
    }
  }

  /** Takes `m`, as `upsertChat`. */
  private upsertMessage(m: ChatMessage, liveRev: number, asked = Infinity): void {
    const existing = this.messages.get(m.id);
    if ((existing && existing.liveRev > asked) || this.removedAfter(m.chat_id, asked)) return;
    // Preserve thread summary if an edit/event payload omits it (`undefined`),
    // but allow an explicit `null` to clear it (e.g. when the thread is archived).
    const omitted = m.thread === undefined;
    this.messages.set(m.id, {
      data: omitted && existing?.data.thread ? { ...m, thread: existing.data.thread } : m,
      rev: ++this.entityRev,
      liveRev: Math.max(existing?.liveRev ?? 0, liveRev),
      threadRev: Math.max(existing?.threadRev ?? 0, omitted ? 0 : liveRev),
    });
  }

  /** Sets the thread of message `rec`; the rest of it is as old as before. */
  private setThread(rec: EntityRecord<ChatMessage>, thread: ChatMessage["thread"], threadRev: number): void {
    this.messages.set(rec.data.id, { data: { ...rec.data, thread }, rev: ++this.entityRev, liveRev: rec.liveRev, threadRev });
  }

  /** Takes `m` where nothing newer is known. False: its thread was not taken, so read it again. */
  private mergeRestMessage(m: ChatMessage, startSeq: number): boolean {
    const existing = this.messages.get(m.id);
    const newer = existing && existing.liveRev > startSeq ? existing.data : m;
    // A read leaves the thread out when there is none.
    const taken = !existing || existing.threadRev <= startSeq;
    // One archived or taken away since is not there any more.
    const chat = m.thread ? this.chats.get(m.thread.chat_id) : undefined;
    const gone = (chat?.data.archived_at && chat.liveRev > startSeq) || (m.thread && this.removedAfter(m.thread.chat_id, startSeq));
    const thread = !taken ? existing.data.thread : gone ? null : m.thread;
    this.messages.set(m.id, {
      data: thread === newer.thread ? newer : { ...newer, thread },
      rev: ++this.entityRev,
      liveRev: existing?.liveRev ?? 0,
      // An answer to something asked for before this one has an older thread.
      threadRev: taken ? startSeq : existing.threadRev,
    });
    return taken && !gone;
  }

  /** Hangs the thread of an answer from message `msgId`, if it was not archived or taken away since. */
  private hangThread(msgId: number, thread: Chat, liveRev: number): void {
    const known = this.chats.get(thread.id)?.data ?? thread;
    if (known.archived_at || known.parent_chat_id == null || !this.chats.has(thread.id)) return;
    this.bumpThreadSummary(known.parent_chat_id, msgId, thread.id, null, liveRev);
  }

  /** A message of the chat may be on its way, from before its thread was so. */
  private missedThread(chatId: number, rootId: number): void {
    const slice = this.messagesByChat.get(chatId);
    if (slice?.inFlight || slice?.loadingOlder) slice.replied.add(rootId);
  }

  private bumpThreadSummary(
    parentChatId: number,
    rootMessageId: number,
    threadChatId: number,
    newReply: ChatMessage | null,
    liveRev: number,
  ): void {
    const existing = this.messages.get(rootMessageId);
    if (!existing) return this.missedThread(parentChatId, rootMessageId);
    if (existing.data.chat_id !== parentChatId) return;
    const prev = existing.data.thread;
    this.setThread(
      existing,
      {
        chat_id: threadChatId,
        reply_count: (prev?.reply_count ?? 0) + (newReply ? 1 : 0),
        last_at: newReply?.at ?? prev?.last_at ?? null,
        unread: prev?.unread ?? 0,
      },
      liveRev,
    );
    const again = { kind: "message", chatId: parentChatId, id: rootMessageId } as const;
    const waiting = this.touchTimers.get(touchKey(again))?.scope as OneMessage | undefined;
    if (waiting && !waiting.failed) this.touch(again);
  }

  // ---- Slice Lifecycle & Observer-Aware LRU Eviction ---------------------

  private ensureMessagesSlice(chatId: number, limit: number): MessagesSlice {
    let slice = this.messagesByChat.get(chatId);
    if (!slice) {
      slice = {
        chatId,
        limit,
        ids: [],
        status: "idle",
        error: null,
        hasMore: true,
        loadingOlder: false,
        older: null,
        apart: new Set(),
        joins: false,
        replied: new Set(),
        updatedAt: 0,
        rev: 0,
        inFlight: null,
        refCount: 0,
        lastUnobservedAt: null,
      };
      this.messagesByChat.set(chatId, slice);
    } else if (limit > slice.limit) {
      slice.limit = limit;
    }
    return slice;
  }

  private ensureSearchSlice(q: string, limit: number, chatKind: ChatSearchKind | null = null): SearchSlice {
    const key = searchKey(q, limit, chatKind);
    let slice = this.chatSearches.get(key);
    if (!slice) {
      slice = {
        key,
        q: q.trim(),
        chatKind,
        limit,
        ids: [],
        next: null,
        status: "idle",
        loadingMore: false,
        error: null,
        updatedAt: 0,
        rev: 0,
        inFlight: null,
        refCount: 0,
        lastUnobservedAt: null,
      };
      this.chatSearches.set(key, slice);
    }
    return slice;
  }

  private ensureThreadsSlice(parentChatId: number, q: string, archived: boolean, limit: number): ThreadSlice {
    const key = threadsKey(parentChatId, q, archived, limit);
    let slice = this.chatThreads.get(key);
    if (!slice) {
      slice = {
        key,
        parentChatId,
        q: q.trim(),
        archived,
        limit,
        ids: [],
        next: null,
        status: "idle",
        loadingMore: false,
        error: null,
        updatedAt: 0,
        rev: 0,
        inFlight: null,
        refCount: 0,
        lastUnobservedAt: null,
      };
      this.chatThreads.set(key, slice);
    }
    return slice;
  }

  private async fetchThreads(parentChatId: number, q: string, archived: boolean, limit: number, force: boolean): Promise<void> {
    if (this.disposed || !this.connected) return;
    const key = threadsKey(parentChatId, q, archived, limit);
    const slice = this.ensureThreadsSlice(parentChatId, q, archived, limit);
    const now = this.clock.now();
    if (!force && slice.status === "ready" && now - slice.updatedAt < this.freshMs.search) {
      return;
    }
    if (slice.inFlight && slice.inFlight.epoch === this.epoch) {
      if (force) slice.inFlight.missed = true;
      return slice.inFlight.promise;
    }

    const reqEpoch = this.epoch;
    const startSeq = this.liveSeq;
    const seenBefore = this.captureSeen();
    const controller = new AbortController();

    if (slice.status === "idle") {
      slice.status = "loading";
      slice.error = null;
      this.notifyThreads(key);
    }

    const promise = (async () => {
      let res: Result<{ chats: Chat[]; next: string | null }>;
      try {
        const trimmed = q.trim();
        const query: ChatQuery = { parent_chat_id: parentChatId, kind: "thread", limit };
        if (trimmed) query.q = trimmed;
        if (archived) query.archived = true;
        res = await this.transport.pageChats(query, controller.signal);
      } catch (e) {
        res = { ok: false, status: 0, error: e instanceof Error ? e.message : String(e) };
      }
      if (this.disposed || reqEpoch !== this.epoch) return;
      let again = false;
      if (slice.inFlight?.controller === controller) {
        again = slice.inFlight.missed === true;
        slice.inFlight = null;
      }

      if (!res.ok) {
        if (slice.updatedAt === 0 && slice.lastLoadedAt === undefined) {
          slice.ids = [];
          slice.next = null;
          slice.status = "error";
          slice.error = res.error;
        } else {
          slice.status = "ready";
          slice.error = null;
          slice.failedRefresh = true;
        }
        slice.rev++;
        this.notifyThreads(key);
        return;
      }

      const nextIds: number[] = [];
      const seen = new Set<number>();
      const changedChats: Chat[] = [];
      for (const c of res.value.chats) {
        const removedAt = this.removedChats.get(c.id);
        if (removedAt !== undefined && removedAt > startSeq) continue;
        const prev = this.chats.get(c.id)?.data;
        if (this.mergeRestChat(c, startSeq)) {
          const merged = this.chats.get(c.id)?.data;
          if (merged && (!prev || !sameJson(prev, merged))) changedChats.push(merged);
        }
        if (!seen.has(c.id)) {
          seen.add(c.id);
          nextIds.push(c.id);
        }
      }

      slice.ids = nextIds;
      slice.next = res.value.next;
      slice.status = "ready";
      slice.error = null;
      const loadedAt = this.clock.now();
      slice.updatedAt = again ? STALE : loadedAt;
      slice.seen = again ? null : seenBefore;
      this.recordLoaded(slice, loadedAt);
      if (this.store && !q.trim()) {
        this.storePutChats(changedChats, loadedAt);
        this.writeStoreView(key, "chat.threads", { ids: nextIds, next: res.value.next }, loadedAt, again ? null : seenBefore);
      }
      slice.rev++;
      this.notifyThreads(key);
      this.notifyChatsSummary();
      if (again && slice.refCount > 0) void this.fetchThreads(parentChatId, q, archived, limit, true);
    })();

    slice.inFlight = { epoch: reqEpoch, startSeq, controller, promise };
    return promise;
  }

  private async loadMoreThreads(
    parentChatId: number,
    q: string,
    archived: boolean,
    limit: number,
  ): Promise<Result<{ loaded: number; next: string | null }>> {
    const key = threadsKey(parentChatId, q, archived, limit);
    const slice = this.chatThreads.get(key);
    if (!slice || slice.status !== "ready" || !slice.next || slice.loadingMore) {
      return { ok: true, value: { loaded: 0, next: slice?.next ?? null } };
    }

    const reqEpoch = this.epoch;
    const startSeq = this.liveSeq;
    const cursor = slice.next;
    slice.loadingMore = true;
    this.notifyThreads(key);

    let res: Result<{ chats: Chat[]; next: string | null }>;
    try {
      const trimmed = q.trim();
      const query: ChatQuery = { parent_chat_id: parentChatId, kind: "thread", cursor, limit };
      if (trimmed) query.q = trimmed;
      if (archived) query.archived = true;
      res = await this.transport.pageChats(query);
    } catch (e) {
      res = { ok: false, status: 0, error: e instanceof Error ? e.message : String(e) };
    }
    if (this.disposed || reqEpoch !== this.epoch) {
      return { ok: false, status: 0, error: "connection changed" };
    }

    slice.loadingMore = false;
    if (!res.ok) {
      slice.error = res.error;
      slice.rev++;
      this.notifyThreads(key);
      return res;
    }

    const seen = new Set(slice.ids);
    let added = 0;
    for (const c of res.value.chats) {
      const removedAt = this.removedChats.get(c.id);
      if (removedAt !== undefined && removedAt > startSeq) continue;
      this.mergeRestChat(c, startSeq);
      if (!seen.has(c.id)) {
        seen.add(c.id);
        slice.ids.push(c.id);
        added++;
      }
    }
    slice.next = res.value.next;
    slice.error = null;
    slice.rev++;
    this.notifyThreads(key);
    this.notifyChatsSummary();
    return { ok: true, value: { loaded: added, next: slice.next } };
  }

  private syncThreadSlicesForChat(chat: Chat): void {
    if (chat.kind !== "thread" || chat.parent_chat_id == null) return;
    for (const slice of this.chatThreads.values()) {
      if (slice.parentChatId !== chat.parent_chat_id) continue;
      if (slice.inFlight) slice.inFlight.missed = true;
      const excluded = !slice.archived && !!chat.archived_at;
      const matchesQ = !slice.q || chat.title.toLowerCase().includes(slice.q.toLowerCase());
      const has = slice.ids.includes(chat.id);
      if (excluded || !matchesQ) {
        if (has) {
          slice.ids = slice.ids.filter((id) => id !== chat.id);
          slice.rev++;
        }
        continue;
      }
      if (!has && slice.status === "ready") {
        slice.ids = [chat.id, ...slice.ids];
        slice.rev++;
      } else if (has) {
        slice.ids = [chat.id, ...slice.ids.filter((id) => id !== chat.id)];
        slice.rev++;
      }
    }
  }

  private syncChatSearchSlicesForChat(chat: Chat): void {
    const isArchived = !!chat.archived_at;
    for (const slice of this.chatSearches.values()) {
      const has = slice.ids.includes(chat.id);
      if (isArchived) {
        if (has) {
          slice.ids = slice.ids.filter((id) => id !== chat.id);
          slice.rev++;
        }
        continue;
      }
      if (slice.chatKind && chat.kind !== slice.chatKind) continue;
      if (slice.q) {
        const term = slice.q.toLowerCase();
        const parent = chat.parent_chat_id != null ? this.chats.get(chat.parent_chat_id)?.data : undefined;
        const matches =
          chat.title.toLowerCase().includes(term) ||
          (parent?.title.toLowerCase().includes(term) ?? false) ||
          chat.members.some((m) => m.principal.startsWith("bot:") && m.principal.slice(4).toLowerCase().includes(term));
        if (!matches && has) {
          slice.ids = slice.ids.filter((id) => id !== chat.id);
          slice.rev++;
        } else if (matches && !has && slice.status === "ready") {
          slice.ids = [chat.id, ...slice.ids];
          slice.rev++;
        } else if (has) {
          slice.rev++;
        }
      } else if (has) {
        slice.rev++;
      }
    }
  }

  /** The server is there again: what could not be read waits no longer. */
  private rereadFailed(): void {
    for (const { scope } of [...this.touchTimers.values()]) {
      if (typeof scope === "object" && scope.kind === "message" && scope.failed) this.touch({ ...scope, failed: 0 });
    }
  }

  /** Only the server knows how many replies message `rootId` has: reads it again, or the chat without one. */
  private recount(chatId: number, rootId?: number): void {
    const slice = this.messagesByChat.get(chatId);
    if (!slice) return;
    if (rootId !== undefined) {
      // The newest page may not have that one any more.
      if (slice.ids.includes(rootId)) return void this.rereadMessage(chatId, rootId);
      return this.missedThread(chatId, rootId);
    }
    this.markStale(slice);
    if (slice.refCount > 0) void this.fetchMessages(chatId, slice.limit, true);
  }

  /**
   * Reads one message again, and once more if it changed meanwhile, when
   * nothing more is said in its thread for a moment. It waits longer after
   * `failed` tries, and no page would tell: the message may be further back.
   */
  private async rereadMessage(chatId: number, id: number, failed = 0): Promise<void> {
    if (this.disposed) return;
    if (this.rereads.has(id)) return void this.rereads.set(id, true);
    const reqEpoch = this.epoch;
    const startSeq = this.liveSeq;
    this.rereads.set(id, false);
    let res: Result<ChatMessage[]>;
    try {
      res = this.connected ? await this.transport.listMessages(chatId, { before: id + 1, limit: 1 }) : { ok: false, status: 0, error: "not connected" };
    } catch (e) {
      res = { ok: false, status: 0, error: e instanceof Error ? e.message : String(e) };
    }
    if (this.disposed) return;
    if (reqEpoch !== this.epoch) {
      if (this.messages.has(id)) this.touch({ kind: "message", chatId, id });
      return;
    }
    let again = this.rereads.get(id) === true;
    this.rereads.delete(id);
    if (!res.ok) {
      const after = Math.min(1_000 * 2 ** failed, 60_000);
      const gone = res.status === 403 || res.status === 404 || !this.messagesByChat.has(chatId) || !this.messages.has(id);
      if (!gone) this.touch({ kind: "message", chatId, id, failed: failed + 1 }, { after });
      return;
    }
    const m = res.value.find((x) => x.id === id);
    if (!m || !this.messages.has(id) || this.removedAfter(chatId, startSeq)) again = false;
    else if (!this.mergeRestMessage(m, startSeq)) again = true;
    this.notifyMessages(chatId);
    if (again) this.touch({ kind: "message", chatId, id });
  }

  private syncRootMessageThreadArchived(
    parentChatId: number,
    rootMessageId: number,
    thread: Chat,
    archived: boolean,
    seq: number,
  ): void {
    const rec = this.messages.get(rootMessageId);
    if (!rec) return this.missedThread(parentChatId, rootMessageId);
    if (archived || thread.last_message == null) {
      this.setThread(rec, archived ? null : { chat_id: thread.id, reply_count: 0, last_at: null, unread: 0 }, seq);
    } else {
      // Not all of its replies were told.
      if (!rec.data.thread) this.setThread(rec, null, rec.threadRev);
      this.recount(parentChatId, rootMessageId);
    }
    this.notifyMessages(parentChatId);
  }

  private ensureRef(ref: string): RefRecord {
    let rec = this.refs.get(ref);
    if (!rec) {
      rec = {
        data: undefined,
        updatedAt: 0,
        rev: 0,
        status: "idle",
        error: null,
        refCount: 0,
        lastUnobservedAt: null,
      };
      this.refs.set(ref, rec);
    }
    return rec;
  }

  private ensureFormRecord(formId: string): FormRecord {
    let rec = this.forms.get(formId);
    if (!rec) {
      rec = {
        formId,
        data: undefined,
        status: "idle",
        error: null,
        updatedAt: 0,
        rev: 0,
        liveRev: 0,
        inFlight: null,
        refCount: 0,
        lastUnobservedAt: null,
      };
      this.forms.set(formId, rec);
    }
    return rec;
  }

  private ensureNodeSttSlice(node: string): NodeSttSlice {
    let slice = this.nodeSttMap.get(node);
    if (!slice) {
      slice = {
        node,
        data: null,
        status: "idle",
        error: null,
        updatedAt: 0,
        rev: 0,
        inFlight: null,
        refCount: 0,
        lastUnobservedAt: null,
      };
      this.nodeSttMap.set(node, slice);
    }
    return slice;
  }

  private retainSpec(spec: ViewSpec): void {
    if (isCanvasResourceSpec(spec)) {
      const slice = this.ensureCanvasViewSlice(spec);
      slice.refCount++;
      slice.lastUnobservedAt = null;
      this.hydrateSpec(spec);
      return;
    }
    switch (spec.kind) {
      case "chats.summary":
        this.chatsList.refCount++;
        if (spec.archived) this.archiveReaders++;
        this.hydrateSpec(spec);
        return;
      case "chats.search": {
        const s = this.ensureSearchSlice(spec.q, spec.limit, spec.chatKind ?? null);
        s.refCount++;
        s.lastUnobservedAt = null;
        return;
      }
      case "chat.threads": {
        const s = this.ensureThreadsSlice(spec.parentChatId, spec.q ?? "", spec.archived ?? false, spec.limit);
        s.refCount++;
        s.lastUnobservedAt = null;
        this.hydrateSpec(spec);
        return;
      }
      case "search.resources": {
        const s = this.ensureResourceSearchSlice(spec);
        s.refCount++;
        s.lastUnobservedAt = null;
        return;
      }
      case "chat.messages": {
        const s = this.ensureMessagesSlice(spec.chatId, spec.limit);
        s.refCount++;
        s.lastUnobservedAt = null;
        this.hydrateSpec(spec);
        return;
      }
      case "refs.batch": {
        for (const r of new Set(spec.refs)) {
          const rec = this.ensureRef(r);
          rec.refCount++;
          rec.lastUnobservedAt = null;
        }
        this.hydrateSpec(spec);
        return;
      }
      case "bots.list":
        this.botsList.refCount++;
        this.hydrateSpec(spec);
        return;
      case "nodes.list":
        this.nodesList.refCount++;
        this.hydrateSpec(spec);
        return;
      case "runtimes.list":
        this.runtimesSlice.refCount++;
        this.hydrateSpec(spec);
        return;
      case "form.detail": {
        const rec = this.ensureFormRecord(spec.formId);
        rec.refCount++;
        rec.lastUnobservedAt = null;
        return;
      }
      case "node.stt": {
        const slice = this.ensureNodeSttSlice(spec.node);
        slice.refCount++;
        slice.lastUnobservedAt = null;
        this.hydrateSpec(spec);
        return;
      }
      case "run.log": {
        const slice = this.ensureRunLogSlice(spec);
        slice.refCount++;
        slice.lastUnobservedAt = null;
        return;
      }
    }
  }

  /**
   * Synchronously hydrates a cold slice from the local store so screens render
   * the saved copy immediately without waiting for the network.
   */
  private hydrateSpec(spec: ViewSpec): void {
    const store = this.store;
    if (!store || isNeverStoredView(spec)) return;
    const now = this.clock.now();
    try {
      if (isCanvasResourceSpec(spec)) {
        const key = canvasKey(spec);
        const slice = this.canvasViews.get(key);
        if (!slice || slice.status !== "idle" || slice.lastLoadedAt !== undefined) return;
        let stored = store.getView(key);
        if (!stored) {
          const matcher = statsFallbackMatcher(spec);
          if (matcher) stored = store.findLatestView(spec.kind, matcher);
        }
        if (!stored) return;
        store.touchViewUsed(stored.key, now);
        slice.data = JSON.parse(stored.json) as unknown;
        slice.status = "ready";
        slice.error = null;
        slice.lastLoadedAt = stored.readAt;
        slice.seen = stored.seen;
        slice.updatedAt = STALE;
        slice.rev++;
        this.sync.onDataUpdated(stored.readAt);
        return;
      }
      switch (spec.kind) {
        case "chats.summary": {
          if (this.chatsList.status !== "idle" || this.chatsList.lastLoadedAt !== undefined) return;
          const chats = store.listChats();
          if (chats.length === 0) return;
          const marker = store.getView("chats.summary");
          const readAt = marker?.readAt ?? now;
          let archived = false;
          if (marker) {
            try {
              archived = Boolean((JSON.parse(marker.json) as { archived?: boolean }).archived);
            } catch {
              // ignore
            }
          }
          const ids: number[] = [];
          for (const c of chats) {
            if (!this.chats.has(c.id)) {
              this.chats.set(c.id, { data: c, rev: ++this.entityRev, liveRev: 0 });
            }
            ids.push(c.id);
          }
          this.chatsList.ids = ids;
          this.chatsList.archived = archived;
          this.chatsList.status = "ready";
          this.chatsList.error = null;
          this.chatsList.lastLoadedAt = readAt;
          this.chatsList.seen = marker?.seen ?? null;
          this.chatsList.updatedAt = STALE;
          this.chatsList.rev++;
          this.sync.onDataUpdated(readAt);
          return;
        }
        case "chat.messages": {
          const slice = this.messagesByChat.get(spec.chatId);
          if (!slice || slice.status !== "idle" || slice.lastLoadedAt !== undefined) return;
          const msgs = store.listMessages(spec.chatId, { limit: slice.limit });
          if (msgs.length === 0) return;
          store.touchChatOpened(spec.chatId, now);
          const ids: number[] = [];
          for (const m of msgs) {
            if (!this.messages.has(m.id)) {
              this.messages.set(m.id, { data: m, rev: ++this.entityRev, liveRev: 0, threadRev: 0 });
            }
            ids.push(m.id);
          }
          const msgMarker = store.getView(`chat.messages:${spec.chatId}`);
          const marker = msgMarker ?? store.getView("chats.summary");
          const readAt = marker?.readAt ?? now;
          slice.ids = ids;
          slice.apart = new Set(ids);
          slice.joins = true;
          slice.hasMore = msgs.length >= slice.limit;
          slice.status = "ready";
          slice.error = null;
          slice.lastLoadedAt = readAt;
          slice.seen = msgMarker?.seen ?? null;
          slice.updatedAt = STALE;
          slice.rev++;
          return;
        }
        case "chat.threads": {
          const key = threadsKey(spec.parentChatId, spec.q ?? "", spec.archived ?? false, spec.limit);
          const slice = this.chatThreads.get(key);
          if (!slice || slice.status !== "idle" || slice.lastLoadedAt !== undefined) return;
          const stored = store.getView(key);
          if (!stored) return;
          store.touchViewUsed(key, now);
          const parsed = JSON.parse(stored.json) as { ids?: number[]; next?: string | null };
          const ids = Array.isArray(parsed.ids) ? parsed.ids : [];
          for (const id of ids) {
            if (!this.chats.has(id)) {
              const chat = store.getChat(id);
              if (chat) this.chats.set(id, { data: chat, rev: ++this.entityRev, liveRev: 0 });
            }
          }
          slice.ids = ids;
          slice.next = parsed.next ?? null;
          slice.status = "ready";
          slice.error = null;
          slice.lastLoadedAt = stored.readAt;
          slice.seen = stored.seen;
          slice.updatedAt = STALE;
          slice.rev++;
          return;
        }
        case "bots.list": {
          if (this.botsList.status !== "idle" || this.botsList.lastLoadedAt !== undefined) return;
          const stored = store.getView("bots.list");
          if (!stored) return;
          store.touchViewUsed("bots.list", now);
          const list = JSON.parse(stored.json) as BotSummary[];
          const names: string[] = [];
          for (const b of list) {
            this.bots.set(b.name, { data: b, rev: ++this.entityRev, liveRev: 0 });
            names.push(b.name);
          }
          this.botsList.names = names;
          this.botsList.status = "ready";
          this.botsList.error = null;
          this.botsList.lastLoadedAt = stored.readAt;
          this.botsList.seen = stored.seen;
          this.botsList.updatedAt = STALE;
          this.botsList.rev++;
          return;
        }
        case "nodes.list": {
          if (this.nodesList.status !== "idle" || this.nodesList.lastLoadedAt !== undefined) return;
          const stored = store.getView("nodes.list");
          if (!stored) return;
          store.touchViewUsed("nodes.list", now);
          const list = JSON.parse(stored.json) as NodeSummary[];
          const names: string[] = [];
          for (const n of list) {
            this.nodes.set(n.name, { data: n, rev: ++this.entityRev, liveRev: 0 });
            names.push(n.name);
          }
          this.nodesList.names = names;
          this.nodesList.status = "ready";
          this.nodesList.error = null;
          this.nodesList.lastLoadedAt = stored.readAt;
          this.nodesList.seen = stored.seen;
          this.nodesList.updatedAt = STALE;
          this.nodesList.rev++;
          return;
        }
        case "runtimes.list": {
          if (this.runtimesSlice.status !== "idle" || this.runtimesSlice.lastLoadedAt !== undefined) return;
          const stored = store.getView("runtimes.list");
          if (!stored) return;
          store.touchViewUsed("runtimes.list", now);
          this.runtimesSlice.data = JSON.parse(stored.json) as RuntimesView;
          this.runtimesSlice.status = "ready";
          this.runtimesSlice.error = null;
          this.runtimesSlice.lastLoadedAt = stored.readAt;
          this.runtimesSlice.seen = stored.seen;
          this.runtimesSlice.updatedAt = STALE;
          this.runtimesSlice.rev++;
          return;
        }
        case "node.stt": {
          const slice = this.nodeSttMap.get(spec.node);
          if (!slice || slice.status !== "idle" || slice.lastLoadedAt !== undefined) return;
          const key = `node.stt:${spec.node}`;
          const stored = store.getView(key);
          if (!stored) return;
          store.touchViewUsed(key, now);
          slice.data = JSON.parse(stored.json) as SttView;
          slice.status = "ready";
          slice.error = null;
          slice.lastLoadedAt = stored.readAt;
          slice.seen = stored.seen;
          slice.updatedAt = STALE;
          slice.rev++;
          return;
        }
        case "refs.batch": {
          for (const r of new Set(spec.refs)) {
            const rec = this.refs.get(r);
            if (!rec || rec.status !== "idle" || rec.lastLoadedAt !== undefined) continue;
            const key = `ref:${r}`;
            const stored = store.getView(key);
            if (!stored) continue;
            store.touchViewUsed(key, now);
            rec.data = JSON.parse(stored.json) as ResolvedRef;
            rec.status = "ready";
            rec.error = null;
            rec.lastLoadedAt = stored.readAt;
            rec.updatedAt = STALE;
            rec.rev++;
          }
          return;
        }
      }
    } catch {
      // Corrupt or unreadable stored row is ignored and re-fetched when online.
    }
  }

  /** Drops one observer of `spec`; `keepLoading` lets a run log request already sent finish. */
  private releaseSpec(spec: ViewSpec, keepLoading = false): void {
    const now = this.clock.now();
    if (isCanvasResourceSpec(spec)) {
      const slice = this.canvasViews.get(canvasKey(spec));
      if (slice) {
        slice.refCount = Math.max(0, slice.refCount - 1);
        if (slice.refCount === 0) {
          slice.lastUnobservedAt = now;
          this.schedulePrune();
        }
      }
      return;
    }
    switch (spec.kind) {
      case "chats.summary":
        if (spec.archived) this.archiveReaders--;
        this.chatsList.refCount = Math.max(0, this.chatsList.refCount - 1);
        return;
      case "chats.search": {
        const s = this.chatSearches.get(searchKey(spec.q, spec.limit, spec.chatKind ?? null));
        if (s) {
          s.refCount = Math.max(0, s.refCount - 1);
          if (s.refCount === 0) {
            s.lastUnobservedAt = now;
            this.schedulePrune();
          }
        }
        return;
      }
      case "chat.threads": {
        const s = this.chatThreads.get(threadsKey(spec.parentChatId, spec.q ?? "", spec.archived ?? false, spec.limit));
        if (s) {
          s.refCount = Math.max(0, s.refCount - 1);
          if (s.refCount === 0) {
            s.lastUnobservedAt = now;
            this.schedulePrune();
          }
        }
        return;
      }
      case "search.resources": {
        const s = this.resourceSearches.get(resourceSearchKey(spec));
        if (s) {
          s.refCount = Math.max(0, s.refCount - 1);
          if (s.refCount === 0) {
            s.lastUnobservedAt = now;
            this.schedulePrune();
          }
        }
        return;
      }
      case "chat.messages": {
        const s = this.messagesByChat.get(spec.chatId);
        if (s) {
          s.refCount = Math.max(0, s.refCount - 1);
          if (s.refCount === 0) {
            s.lastUnobservedAt = now;
            this.schedulePrune();
          }
        }
        return;
      }
      case "refs.batch": {
        for (const r of new Set(spec.refs)) {
          const rec = this.refs.get(r);
          if (rec) {
            rec.refCount = Math.max(0, rec.refCount - 1);
            if (rec.refCount === 0) {
              rec.lastUnobservedAt = now;
              this.schedulePrune();
            }
          }
        }
        return;
      }
      case "bots.list":
        this.botsList.refCount = Math.max(0, this.botsList.refCount - 1);
        return;
      case "nodes.list":
        this.nodesList.refCount = Math.max(0, this.nodesList.refCount - 1);
        return;
      case "runtimes.list":
        this.runtimesSlice.refCount = Math.max(0, this.runtimesSlice.refCount - 1);
        return;
      case "form.detail": {
        const rec = this.forms.get(spec.formId);
        if (rec) {
          rec.refCount = Math.max(0, rec.refCount - 1);
          if (rec.refCount === 0) {
            rec.lastUnobservedAt = now;
            this.schedulePrune();
          }
        }
        return;
      }
      case "node.stt": {
        const slice = this.nodeSttMap.get(spec.node);
        if (slice) {
          slice.refCount = Math.max(0, slice.refCount - 1);
          if (slice.refCount === 0) {
            slice.lastUnobservedAt = now;
            this.schedulePrune();
          }
        }
        return;
      }
      case "run.log": {
        const slice = this.runLogs.get(runKey(spec));
        if (slice) {
          slice.refCount = Math.max(0, slice.refCount - 1);
          if (slice.refCount === 0) {
            this.clearRunLogTimer(slice);
            if (slice.inFlight && !keepLoading) {
              slice.inFlight.controller.abort();
              slice.inFlight = null;
            }
            slice.lastUnobservedAt = now;
            this.schedulePrune();
          }
        }
        return;
      }
    }
  }

  private loadForSpec(spec: ViewSpec, force: boolean): void {
    if (isCanvasResourceSpec(spec)) {
      void this.fetchCanvasView(spec, force);
      return;
    }
    switch (spec.kind) {
      case "chats.summary":
        void this.fetchChatsList(force);
        return;
      case "chats.search":
        void this.fetchSearch(spec.q, spec.limit, force, spec.chatKind ?? null);
        return;
      case "chat.threads":
        void this.fetchThreads(spec.parentChatId, spec.q ?? "", spec.archived ?? false, spec.limit, force);
        return;
      case "search.resources":
        void this.fetchResourceSearch(spec, force);
        return;
      case "chat.messages":
        void this.fetchMessages(spec.chatId, spec.limit, force);
        return;
      case "refs.batch":
        if (spec.refs.length > 0) this.queueRefs([...new Set(spec.refs)], force);
        return;
      case "bots.list":
        void this.fetchBotsList(force);
        return;
      case "nodes.list":
        void this.fetchNodesList(force);
        return;
      case "runtimes.list":
        void this.fetchRuntimes(force);
        return;
      case "form.detail":
        void this.fetchForm(spec.formId, force);
        return;
      case "node.stt":
        void this.fetchNodeStt(spec.node, force);
        return;
      case "run.log": {
        const slice = this.ensureRunLogSlice(spec);
        if (force) {
          slice.stopped = false;
          slice.failures = 0;
        }
        if (!slice.finished && !slice.detached && !slice.stopped) {
          void this.fetchRunLog(spec, "next");
        }
        return;
      }
    }
  }

  private schedulePrune(): void {
    if (this.disposed || this.pruneTimer !== null) return;
    this.pruneTimer = this.clock.setTimeout(() => {
      this.pruneTimer = null;
      this.prune();
    }, this.lingerMs);
  }

  /**
   * Observer-aware LRU eviction: evicts unobserved slices past `lingerMs` or
   * exceeding per-slice unobserved caps. Never evicts observed or paused slices.
   */
  prune(): void {
    const now = this.clock.now();
    let hasUnobservedRemaining = false;
    const held = this.pausedSlices();

    // 1. Message slices
    const unobservedChats: MessagesSlice[] = [];
    for (const s of this.messagesByChat.values()) {
      if (s.refCount > 0 || held.has(s)) continue;
      if (s.lastUnobservedAt !== null && now - s.lastUnobservedAt >= this.lingerMs) {
        s.inFlight?.controller.abort();
        this.messagesByChat.delete(s.chatId);
      } else {
        unobservedChats.push(s);
      }
    }
    if (unobservedChats.length > this.maxUnobservedChats) {
      unobservedChats.sort((a, b) => (a.lastUnobservedAt ?? 0) - (b.lastUnobservedAt ?? 0));
      const excess = unobservedChats.length - this.maxUnobservedChats;
      for (const old of unobservedChats.slice(0, excess)) {
        old.inFlight?.controller.abort();
        this.messagesByChat.delete(old.chatId);
      }
      if (unobservedChats.length > excess) hasUnobservedRemaining = true;
    } else if (unobservedChats.length > 0) {
      hasUnobservedRemaining = true;
    }

    // Reclaim unreferenced messages from the normalized table. A chat whose
    // load is in flight keeps its live updates: they guard against that
    // load's older REST snapshot (mergeRestMessage).
    const liveMsgIds = new Set<number>();
    const loading = new Set<number>();
    for (const s of this.messagesByChat.values()) {
      for (const id of s.ids) liveMsgIds.add(id);
      if (s.inFlight || s.loadingOlder) loading.add(s.chatId);
    }
    for (const [id, rec] of this.messages) {
      if (!liveMsgIds.has(id) && !loading.has(rec.data.chat_id)) this.messages.delete(id);
    }
    for (const id of this.countedReplies) if (!this.messages.has(id)) this.countedReplies.delete(id);

    // 2. Search slices
    const unobservedSearches: SearchSlice[] = [];
    for (const s of this.chatSearches.values()) {
      if (s.refCount > 0 || held.has(s)) continue;
      if (s.lastUnobservedAt !== null && now - s.lastUnobservedAt >= this.lingerMs) {
        s.inFlight?.controller.abort();
        this.chatSearches.delete(s.key);
      } else {
        unobservedSearches.push(s);
      }
    }
    if (unobservedSearches.length > this.maxUnobservedSearches) {
      unobservedSearches.sort((a, b) => (a.lastUnobservedAt ?? 0) - (b.lastUnobservedAt ?? 0));
      const excess = unobservedSearches.length - this.maxUnobservedSearches;
      for (const old of unobservedSearches.slice(0, excess)) {
        old.inFlight?.controller.abort();
        this.chatSearches.delete(old.key);
      }
      if (unobservedSearches.length > excess) hasUnobservedRemaining = true;
    } else if (unobservedSearches.length > 0) {
      hasUnobservedRemaining = true;
    }

    // 2a. Scoped thread slices
    const unobservedThreads: ThreadSlice[] = [];
    for (const s of this.chatThreads.values()) {
      if (s.refCount > 0 || held.has(s)) continue;
      if (s.lastUnobservedAt !== null && now - s.lastUnobservedAt >= this.lingerMs) {
        s.inFlight?.controller.abort();
        this.chatThreads.delete(s.key);
      } else {
        unobservedThreads.push(s);
      }
    }
    if (unobservedThreads.length > this.maxUnobservedSearches) {
      unobservedThreads.sort((a, b) => (a.lastUnobservedAt ?? 0) - (b.lastUnobservedAt ?? 0));
      const excess = unobservedThreads.length - this.maxUnobservedSearches;
      for (const old of unobservedThreads.slice(0, excess)) {
        old.inFlight?.controller.abort();
        this.chatThreads.delete(old.key);
      }
      if (unobservedThreads.length > excess) hasUnobservedRemaining = true;
    } else if (unobservedThreads.length > 0) {
      hasUnobservedRemaining = true;
    }

    // 2b. Resource search slices
    const unobservedResSearches: ResourceSearchSlice[] = [];
    for (const s of this.resourceSearches.values()) {
      if (s.refCount > 0 || held.has(s)) continue;
      if (s.lastUnobservedAt !== null && now - s.lastUnobservedAt >= this.lingerMs) {
        s.inFlight?.controller.abort();
        this.resourceSearches.delete(s.key);
      } else {
        unobservedResSearches.push(s);
      }
    }
    if (unobservedResSearches.length > this.maxUnobservedSearches) {
      unobservedResSearches.sort((a, b) => (a.lastUnobservedAt ?? 0) - (b.lastUnobservedAt ?? 0));
      const excess = unobservedResSearches.length - this.maxUnobservedSearches;
      for (const old of unobservedResSearches.slice(0, excess)) {
        old.inFlight?.controller.abort();
        this.resourceSearches.delete(old.key);
      }
      if (unobservedResSearches.length > excess) hasUnobservedRemaining = true;
    } else if (unobservedResSearches.length > 0) {
      hasUnobservedRemaining = true;
    }

    // 3. Refs
    const unobservedRefs: [string, RefRecord][] = [];
    for (const entry of this.refs.entries()) {
      const [key, rec] = entry;
      if (rec.refCount > 0 || held.has(rec)) continue;
      if (rec.lastUnobservedAt !== null && now - rec.lastUnobservedAt >= this.lingerMs) {
        this.refs.delete(key);
      } else {
        unobservedRefs.push(entry);
      }
    }
    if (unobservedRefs.length > this.maxUnobservedRefs) {
      unobservedRefs.sort((a, b) => (a[1].lastUnobservedAt ?? 0) - (b[1].lastUnobservedAt ?? 0));
      const excess = unobservedRefs.length - this.maxUnobservedRefs;
      for (const old of unobservedRefs.slice(0, excess)) this.refs.delete(old[0]);
      if (unobservedRefs.length > excess) hasUnobservedRemaining = true;
    } else if (unobservedRefs.length > 0) {
      hasUnobservedRemaining = true;
    }

    // 4. Forms
    const unobservedForms: FormRecord[] = [];
    for (const rec of this.forms.values()) {
      if (rec.refCount > 0 || held.has(rec)) continue;
      if (rec.lastUnobservedAt !== null && now - rec.lastUnobservedAt >= this.lingerMs) {
        rec.inFlight?.controller.abort();
        this.forms.delete(rec.formId);
      } else {
        unobservedForms.push(rec);
      }
    }
    if (unobservedForms.length > this.maxUnobservedForms) {
      unobservedForms.sort((a, b) => (a.lastUnobservedAt ?? 0) - (b.lastUnobservedAt ?? 0));
      const excess = unobservedForms.length - this.maxUnobservedForms;
      for (const old of unobservedForms.slice(0, excess)) {
        old.inFlight?.controller.abort();
        this.forms.delete(old.formId);
      }
      if (unobservedForms.length > excess) hasUnobservedRemaining = true;
    } else if (unobservedForms.length > 0) {
      hasUnobservedRemaining = true;
    }

    // 5. Node STT
    const unobservedNodeStt: NodeSttSlice[] = [];
    for (const slice of this.nodeSttMap.values()) {
      if (slice.refCount > 0 || held.has(slice)) continue;
      if (slice.lastUnobservedAt !== null && now - slice.lastUnobservedAt >= this.lingerMs) {
        slice.inFlight?.controller.abort();
        this.nodeSttMap.delete(slice.node);
      } else {
        unobservedNodeStt.push(slice);
      }
    }
    if (unobservedNodeStt.length > this.maxUnobservedNodeStt) {
      unobservedNodeStt.sort((a, b) => (a.lastUnobservedAt ?? 0) - (b.lastUnobservedAt ?? 0));
      const excess = unobservedNodeStt.length - this.maxUnobservedNodeStt;
      for (const old of unobservedNodeStt.slice(0, excess)) {
        old.inFlight?.controller.abort();
        this.nodeSttMap.delete(old.node);
      }
      if (unobservedNodeStt.length > excess) hasUnobservedRemaining = true;
    } else if (unobservedNodeStt.length > 0) {
      hasUnobservedRemaining = true;
    }

    // 6. Canvas resource views
    const unobservedCanvas: CanvasViewSlice[] = [];
    for (const slice of this.canvasViews.values()) {
      if (slice.refCount > 0 || held.has(slice)) continue;
      if (slice.lastUnobservedAt !== null && now - slice.lastUnobservedAt >= this.lingerMs) {
        slice.inFlight?.controller.abort();
        this.canvasViews.delete(slice.key);
      } else {
        unobservedCanvas.push(slice);
      }
    }
    if (unobservedCanvas.length > MAX_UNOBSERVED_CANVAS_VIEWS) {
      unobservedCanvas.sort((a, b) => (a.lastUnobservedAt ?? 0) - (b.lastUnobservedAt ?? 0));
      const excess = unobservedCanvas.length - MAX_UNOBSERVED_CANVAS_VIEWS;
      for (const old of unobservedCanvas.slice(0, excess)) {
        old.inFlight?.controller.abort();
        this.canvasViews.delete(old.key);
      }
      if (unobservedCanvas.length > excess) hasUnobservedRemaining = true;
    } else if (unobservedCanvas.length > 0) {
      hasUnobservedRemaining = true;
    }

    // 7. Run log slices
    const unobservedRunLogs: RunLogSlice[] = [];
    for (const slice of this.runLogs.values()) {
      if (slice.refCount > 0 || held.has(slice)) continue;
      if (slice.lastUnobservedAt !== null && now - slice.lastUnobservedAt >= this.lingerMs) {
        this.clearRunLogTimer(slice);
        slice.inFlight?.controller.abort();
        this.runLogs.delete(slice.key);
      } else {
        unobservedRunLogs.push(slice);
      }
    }
    if (unobservedRunLogs.length > MAX_UNOBSERVED_RUN_LOGS) {
      unobservedRunLogs.sort((a, b) => (a.lastUnobservedAt ?? 0) - (b.lastUnobservedAt ?? 0));
      const excess = unobservedRunLogs.length - MAX_UNOBSERVED_RUN_LOGS;
      for (const old of unobservedRunLogs.slice(0, excess)) {
        this.clearRunLogTimer(old);
        old.inFlight?.controller.abort();
        this.runLogs.delete(old.key);
      }
      if (unobservedRunLogs.length > excess) hasUnobservedRemaining = true;
    } else if (unobservedRunLogs.length > 0) {
      hasUnobservedRemaining = true;
    }

    if (hasUnobservedRemaining) this.schedulePrune();
  }

  // ---- Projections & Notifications ---------------------------------------

  private freshnessOf(slice: (SliceFreshness & { updatedAt: number }) | undefined): { updatedAt: number | null; stale: boolean } {
    if (!slice) return { updatedAt: null, stale: false };
    const updatedAt = slice.lastLoadedAt ?? (slice.updatedAt > 0 ? slice.updatedAt : null);
    const stale = updatedAt !== null && (Boolean(slice.failedRefresh) || !this.connected || this.sync.isOffline);
    return { updatedAt, stale };
  }

  private sliceFor(spec: ViewSpec): (SliceFreshness & { updatedAt: number }) | undefined {
    switch (spec.kind) {
      case "chats.summary":
        return this.chatsList;
      case "chats.search":
        return this.chatSearches.get(searchKey(spec.q, spec.limit, spec.chatKind ?? null));
      case "chat.threads":
        return this.chatThreads.get(threadsKey(spec.parentChatId, spec.q ?? "", spec.archived ?? false, spec.limit));
      case "search.resources":
        return this.resourceSearches.get(resourceSearchKey(spec));
      case "chat.messages":
        return this.messagesByChat.get(spec.chatId);
      case "bots.list":
        return this.botsList;
      case "nodes.list":
        return this.nodesList;
      case "runtimes.list":
        return isCanvasResourceSpec(spec) ? this.canvasViews.get(canvasKey(spec)) : this.runtimesSlice;
      case "form.detail":
        return this.forms.get(spec.formId);
      case "node.stt":
        return this.nodeSttMap.get(spec.node);
      case "docs.list":
        return this.canvasViews.get(viewKey(spec));
      case "refs.batch":
      case "run.log":
        return undefined;
      default:
        return isCanvasResourceSpec(spec) ? this.canvasViews.get(canvasKey(spec)) : undefined;
    }
  }

  private project(spec: ViewSpec): ViewSnapshot {
    const snap = this.projectInner(spec);
    if (spec.kind === "refs.batch") {
      let latest: number | null = null;
      let anyFailed = false;
      for (const r of spec.refs) {
        const rec = this.refs.get(r);
        if (!rec) continue;
        const at = rec.lastLoadedAt ?? (rec.updatedAt > 0 ? rec.updatedAt : null);
        if (at !== null && (latest === null || at > latest)) latest = at;
        if (rec.failedRefresh) anyFailed = true;
      }
      const stale = latest !== null && (anyFailed || !this.connected || this.sync.isOffline);
      return { ...snap, updatedAt: latest, stale };
    }
    return { ...snap, ...this.freshnessOf(this.sliceFor(spec)) };
  }

  private projectInner(spec: ViewSpec): ViewSnapshot {
    switch (spec.kind) {
      case "chats.summary": {
        const chats: Chat[] = [];
        for (const id of this.chatsList.ids) {
          const rec = this.chats.get(id);
          if (rec) chats.push(rec.data);
        }
        const snap: ChatsSummarySnapshot = {
          kind: "chats.summary",
          status: spec.archived && !this.chatsList.archived && this.chatsList.status === "ready" ? "loading" : this.chatsList.status,
          chats,
          error: this.chatsList.error,
        };
        return snap;
      }
      case "chats.search": {
        const slice = this.chatSearches.get(searchKey(spec.q, spec.limit, spec.chatKind ?? null));
        const chats: Chat[] = [];
        if (slice) {
          for (const id of slice.ids) {
            const rec = this.chats.get(id);
            if (rec) chats.push(rec.data);
          }
        }
        const snap: ChatsSearchSnapshot = {
          kind: "chats.search",
          q: spec.q.trim(),
          chatKind: spec.chatKind ?? null,
          status: slice?.status ?? "idle",
          chats,
          next: slice?.next ?? null,
          loadingMore: slice?.loadingMore ?? false,
          error: slice?.error ?? null,
        };
        return snap;
      }
      case "chat.threads": {
        const slice = this.chatThreads.get(threadsKey(spec.parentChatId, spec.q ?? "", spec.archived ?? false, spec.limit));
        const chats: Chat[] = [];
        if (slice) {
          for (const id of slice.ids) {
            const rec = this.chats.get(id);
            if (rec) chats.push(rec.data);
          }
        }
        const snap: ChatThreadsSnapshot = {
          kind: "chat.threads",
          parentChatId: spec.parentChatId,
          q: (spec.q ?? "").trim(),
          archived: spec.archived ?? false,
          status: slice?.status ?? "idle",
          chats,
          next: slice?.next ?? null,
          loadingMore: slice?.loadingMore ?? false,
          error: slice?.error ?? null,
        };
        return snap;
      }
      case "search.resources": {
        const slice = this.resourceSearches.get(resourceSearchKey(spec));
        const snap: SearchResourcesSnapshot = {
          kind: "search.resources",
          q: spec.q.trim(),
          status: slice?.status ?? "idle",
          items: slice?.items ?? [],
          facets: slice?.facets ?? {},
          nextCursor: slice?.nextCursor ?? null,
          loadingMore: slice?.loadingMore ?? false,
          error: slice?.error ?? null,
        };
        return snap;
      }
      case "chat.messages": {
        const slice = this.messagesByChat.get(spec.chatId);
        const messages: ChatMessage[] = [];
        if (slice) {
          for (const id of slice.ids) {
            const rec = this.messages.get(id);
            if (rec) messages.push(rec.data);
          }
        }
        const snap: ChatMessagesSnapshot = {
          kind: "chat.messages",
          chatId: spec.chatId,
          status: slice?.status ?? "idle",
          messages,
          hasMore: slice?.hasMore ?? true,
          loadingOlder: slice?.loadingOlder ?? false,
          error: slice?.error ?? null,
        };
        return snap;
      }
      case "refs.batch": {
        const refs: Record<string, ResolvedRef | null | undefined> = {};
        let anyLoading = false;
        let anyError: string | null = null;
        for (const r of spec.refs) {
          const rec = this.refs.get(r);
          if (!rec || rec.status === "idle" || rec.status === "loading") {
            refs[r] = undefined;
            anyLoading = true;
          } else if (rec.status === "error") {
            refs[r] = null;
            anyError ??= rec.error;
          } else {
            refs[r] = rec.data;
          }
        }
        const status: ViewStatus =
          spec.refs.length === 0 ? "ready" : anyLoading ? "loading" : anyError ? "error" : "ready";
        const snap: RefsBatchSnapshot = {
          kind: "refs.batch",
          status,
          refs,
          error: anyError,
        };
        return snap;
      }
      case "bots.list": {
        const bots: BotSummary[] = [];
        for (const name of this.botsList.names) {
          const rec = this.bots.get(name);
          if (rec) bots.push(rec.data);
        }
        const snap: BotsListSnapshot = {
          kind: "bots.list",
          status: this.botsList.status,
          bots,
          error: this.botsList.error,
          ...(this.botsList.refused ? { refused: true } : {}),
        };
        return snap;
      }
      case "nodes.list": {
        const nodes: NodeSummary[] = [];
        for (const name of this.nodesList.names) {
          const rec = this.nodes.get(name);
          if (rec) nodes.push(rec.data);
        }
        const snap: NodesListSnapshot = {
          kind: "nodes.list",
          status: this.nodesList.status,
          nodes,
          error: this.nodesList.error,
        };
        return snap;
      }
      case "runtimes.list": {
        const slice = isCanvasResourceSpec(spec) ? this.canvasViews.get(canvasKey(spec)) : this.runtimesSlice;
        const snap: RuntimesListSnapshot = {
          ...spec,
          status: slice?.status ?? "idle",
          view: (slice?.data as RuntimesView | null | undefined) ?? null,
          error: slice?.error ?? null,
        };
        return snap;
      }
      case "form.detail": {
        const rec = this.forms.get(spec.formId);
        const snap: FormDetailSnapshot = {
          kind: "form.detail",
          formId: spec.formId,
          status: rec?.status ?? "idle",
          form: rec?.data,
          error: rec?.error ?? null,
        };
        return snap;
      }
      case "node.stt": {
        const slice = this.nodeSttMap.get(spec.node);
        const snap: NodeSttSnapshot = {
          kind: "node.stt",
          node: spec.node,
          status: slice?.status ?? "idle",
          stt: slice?.data ?? null,
          error: slice?.error ?? null,
        };
        return snap;
      }
      case "doc.detail": {
        const slice = this.canvasViews.get(canvasKey(spec));
        const snap: DocDetailSnapshot = {
          kind: "doc.detail",
          path: spec.path,
          ...(spec.version !== undefined ? { version: spec.version } : {}),
          status: slice?.status ?? "idle",
          doc: (slice?.data as DocDetailSnapshot["doc"]) ?? null,
          error: slice?.error ?? null,
          ...(slice?.refused ? { refused: true } : {}),
        };
        return snap;
      }
      case "docs.list": {
        const slice = this.canvasViews.get(viewKey(spec));
        const snap: DocsListSnapshot = {
          kind: "docs.list",
          prefix: spec.prefix,
          status: slice?.status ?? "idle",
          docs: (slice?.data as DocsListSnapshot["docs"]) ?? [],
          error: slice?.error ?? null,
        };
        return snap;
      }
      case "doc.log": {
        const slice = this.canvasViews.get(canvasKey(spec));
        const snap: DocLogSnapshot = {
          kind: "doc.log",
          path: spec.path,
          status: slice?.status ?? "idle",
          versions: (slice?.data as DocLogSnapshot["versions"]) ?? [],
          error: slice?.error ?? null,
        };
        return snap;
      }
      case "doc.comments": {
        const slice = this.canvasViews.get(canvasKey(spec));
        const snap: DocCommentsSnapshot = {
          kind: "doc.comments",
          path: spec.path,
          ...(spec.version !== undefined ? { version: spec.version } : {}),
          status: slice?.status ?? "idle",
          comments: (slice?.data as DocCommentsSnapshot["comments"]) ?? null,
          error: slice?.error ?? null,
        };
        return snap;
      }
      case "blob.meta": {
        const slice = this.canvasViews.get(canvasKey(spec));
        const snap: BlobMetaSnapshot = {
          kind: "blob.meta",
          sha256: spec.sha256,
          status: slice?.status ?? "idle",
          meta: (slice?.data as BlobMetaSnapshot["meta"]) ?? null,
          error: slice?.error ?? null,
        };
        return snap;
      }
      case "task.detail": {
        const slice = this.canvasViews.get(canvasKey(spec));
        const snap: TaskDetailSnapshot = {
          kind: "task.detail",
          taskId: spec.taskId,
          status: slice?.status ?? "idle",
          task: (slice?.data as TaskDetailSnapshot["task"]) ?? null,
          error: slice?.error ?? null,
        };
        return snap;
      }
      case "task.events": {
        const slice = this.canvasViews.get(canvasKey(spec));
        const snap: TaskEventsSnapshot = {
          kind: "task.events",
          taskId: spec.taskId,
          status: slice?.status ?? "idle",
          events: (slice?.data as TaskEventsSnapshot["events"]) ?? [],
          error: slice?.error ?? null,
        };
        return snap;
      }
      case "task.runs": {
        const slice = this.canvasViews.get(canvasKey(spec));
        const snap: TaskRunsSnapshot = {
          kind: "task.runs",
          taskId: spec.taskId,
          status: slice?.status ?? "idle",
          runs: (slice?.data as TaskRunsSnapshot["runs"]) ?? [],
          error: slice?.error ?? null,
        };
        return snap;
      }
      case "run.meta": {
        const slice = this.canvasViews.get(canvasKey(spec));
        const snap: RunMetaSnapshot = {
          kind: "run.meta",
          source: spec.source,
          runId: spec.runId,
          status: slice?.status ?? "idle",
          meta: (slice?.data as RunMetaSnapshot["meta"]) ?? null,
          error: slice?.error ?? null,
        };
        return snap;
      }
      case "run.log": {
        const slice = this.runLogs.get(runKey(spec));
        const snap: RunLogSnapshot = {
          kind: "run.log",
          source: spec.source,
          runId: spec.runId,
          status: slice?.status ?? "idle",
          run: slice?.run ?? null,
          lines: slice ? slice.lines : [],
          pageStart: slice?.page ? slice.page.start : null,
          pageEnd: slice?.page ? slice.page.end : null,
          pageSize: slice?.page ? slice.page.size : 0,
          generation: slice?.page ? slice.page.generation : null,
          beginning: slice?.beginning ?? false,
          detached: slice?.detached ?? false,
          finished: slice?.finished ?? false,
          loadingMore: slice?.loadingMore ?? false,
          pruned: slice?.pruned ?? false,
          unavailable: slice?.unavailable ?? null,
          retryable: slice?.retryable ?? false,
          error: slice?.error ?? null,
          errorStatus: slice?.errorStatus ?? null,
        };
        return snap;
      }
      case "tasks.list": {
        const slice = this.canvasViews.get(canvasKey(spec));
        const { tasks, total } = selectTasks((slice?.data as TasksListSnapshot["tasks"]) ?? [], spec);
        const snap: TasksListSnapshot = {
          ...spec,
          status: slice?.status ?? "idle",
          tasks,
          total,
          ...(slice?.errorStatus !== undefined ? { errorStatus: slice.errorStatus } : {}),
          error: slice?.error ?? null,
        };
        return snap;
      }
      case "runs.list": {
        const slice = this.canvasViews.get(canvasKey(spec));
        const snap: RunsListSnapshot = {
          ...spec,
          status: slice?.status ?? "idle",
          runs: (slice?.data as RunsListSnapshot["runs"]) ?? [],
          error: slice?.error ?? null,
        };
        return snap;
      }
      case "asks.list": {
        const slice = this.canvasViews.get(canvasKey(spec));
        const snap: AsksListSnapshot = {
          ...spec,
          status: slice?.status ?? "idle",
          asks: sortAsks((slice?.data as AsksListSnapshot["asks"]) ?? [], spec),
          ...(slice?.errorStatus !== undefined ? { errorStatus: slice.errorStatus } : {}),
          error: slice?.error ?? null,
        };
        return snap;
      }
      case "services.list": {
        const slice = this.canvasViews.get(canvasKey(spec));
        const snap: ServicesListSnapshot = {
          ...spec,
          status: slice?.status ?? "idle",
          services: (slice?.data as ServicesListSnapshot["services"]) ?? [],
          error: slice?.error ?? null,
        };
        return snap;
      }
      case "bot.detail": {
        const slice = this.canvasViews.get(canvasKey(spec));
        const snap: BotDetailSnapshot = {
          ...spec,
          status: slice?.status ?? "idle",
          detail: (slice?.data as BotDetailSnapshot["detail"]) ?? null,
          error: slice?.error ?? null,
        };
        return snap;
      }
      case "node.detail": {
        const slice = this.canvasViews.get(canvasKey(spec));
        const snap: NodeDetailSnapshot = {
          ...spec,
          status: slice?.status ?? "idle",
          detail: (slice?.data as NodeDetailSnapshot["detail"]) ?? null,
          error: slice?.error ?? null,
        };
        return snap;
      }
      case "node.logs": {
        const slice = this.canvasViews.get(canvasKey(spec));
        const snap: NodeLogsSnapshot = {
          ...spec,
          status: slice?.status ?? "idle",
          log: (slice?.data as NodeLogsSnapshot["log"]) ?? null,
          error: slice?.error ?? null,
        };
        return snap;
      }
      case "rules.list": {
        const slice = this.canvasViews.get(canvasKey(spec));
        const snap: RulesListSnapshot = {
          ...spec,
          status: slice?.status ?? "idle",
          rules: (slice?.data as RulesListSnapshot["rules"]) ?? [],
          error: slice?.error ?? null,
        };
        return snap;
      }
      case "service.logs": {
        const slice = this.canvasViews.get(canvasKey(spec));
        const snap: ServiceLogsSnapshot = {
          ...spec,
          status: slice?.status ?? "idle",
          log: (slice?.data as ServiceLogsSnapshot["log"]) ?? null,
          error: slice?.error ?? null,
        };
        return snap;
      }
      case "node.metrics": {
        const slice = this.canvasViews.get(canvasKey(spec));
        const snap: NodeMetricsSnapshot = {
          ...spec,
          status: slice?.status ?? "idle",
          series: (slice?.data as NodeMetricsSnapshot["series"]) ?? null,
          error: slice?.error ?? null,
        };
        return snap;
      }
      case "goals.list": {
        const slice = this.canvasViews.get(canvasKey(spec));
        const snap: GoalsListSnapshot = {
          ...spec,
          status: slice?.status ?? "idle",
          goals: sortGoals((slice?.data as GoalsListSnapshot["goals"]) ?? []),
          ...(slice?.errorStatus !== undefined ? { errorStatus: slice.errorStatus } : {}),
          error: slice?.error ?? null,
        };
        return snap;
      }
      case "routines.list": {
        const slice = this.canvasViews.get(canvasKey(spec));
        const snap: RoutinesListSnapshot = {
          ...spec,
          status: slice?.status ?? "idle",
          routines: (slice?.data as RoutinesListSnapshot["routines"]) ?? [],
          error: slice?.error ?? null,
        };
        return snap;
      }
      case "routine.tasks": {
        const slice = this.canvasViews.get(canvasKey(spec));
        const snap: RoutineTasksSnapshot = {
          ...spec,
          status: slice?.status ?? "idle",
          runs: (slice?.data as RoutineTasksSnapshot["runs"]) ?? [],
          error: slice?.error ?? null,
        };
        return snap;
      }
      case "tunnels.list": {
        const slice = this.canvasViews.get(canvasKey(spec));
        const snap: TunnelsListSnapshot = {
          kind: "tunnels.list",
          status: slice?.status ?? "idle",
          tunnels: (slice?.data as TunnelsListSnapshot["tunnels"]) ?? [],
          error: slice?.error ?? null,
        };
        return snap;
      }
      case "pins.list": {
        const slice = this.canvasViews.get(canvasKey(spec));
        const snap: PinsListSnapshot = {
          kind: "pins.list",
          status: slice?.status ?? "idle",
          pins: (slice?.data as PinsListSnapshot["pins"]) ?? null,
          error: slice?.error ?? null,
        };
        return snap;
      }
      case "inbox.list": {
        const slice = this.canvasViews.get(canvasKey(spec));
        const data = (slice?.data as InboxList | null | undefined) ?? null;
        const snap: InboxListSnapshot = {
          kind: "inbox.list",
          status: slice?.status ?? "idle",
          count: data?.count ?? 0,
          groups: data ? data.groups : null,
          next: data?.next ?? null,
          error: slice?.error ?? null,
        };
        return snap;
      }
      case "tunnels.detail": {
        const slice = this.canvasViews.get(canvasKey(spec));
        const snap: TunnelsDetailSnapshot = {
          kind: "tunnels.detail",
          tunnelId: spec.tunnelId,
          status: slice?.status ?? "idle",
          tunnel: (slice?.data as TunnelsDetailSnapshot["tunnel"]) ?? null,
          error: slice?.error ?? null,
        };
        return snap;
      }
      case "stats.cost": {
        const slice = this.canvasViews.get(canvasKey(spec));
        const snap: StatsCostSnapshot = {
          kind: "stats.cost",
          ...(spec.since !== undefined ? { since: spec.since } : {}),
          ...(spec.until !== undefined ? { until: spec.until } : {}),
          ...(spec.breakdown !== undefined ? { breakdown: spec.breakdown } : {}),
          ...(spec.stepDays !== undefined ? { stepDays: spec.stepDays } : {}),
          status: slice?.status ?? "idle",
          data: (slice?.data as StatsCostSnapshot["data"]) ?? null,
          ...(slice?.errorStatus !== undefined ? { errorStatus: slice.errorStatus } : {}),
          error: slice?.error ?? null,
        };
        return snap;
      }
      case "stats.history": {
        const slice = this.canvasViews.get(canvasKey(spec));
        const snap: StatsHistorySnapshot = {
          kind: "stats.history",
          ...(spec.since !== undefined ? { since: spec.since } : {}),
          ...(spec.until !== undefined ? { until: spec.until } : {}),
          status: slice?.status ?? "idle",
          data: (slice?.data as StatsHistorySnapshot["data"]) ?? null,
          error: slice?.error ?? null,
        };
        return snap;
      }
      case "stats.attention": {
        const slice = this.canvasViews.get(canvasKey(spec));
        const snap: StatsAttentionSnapshot = {
          kind: "stats.attention",
          ...(spec.since !== undefined ? { since: spec.since } : {}),
          ...(spec.until !== undefined ? { until: spec.until } : {}),
          ...(spec.bot !== undefined ? { bot: spec.bot } : {}),
          ...(spec.stepDays !== undefined ? { stepDays: spec.stepDays } : {}),
          ...(spec.tz !== undefined ? { tz: spec.tz } : {}),
          ...(spec.heatmapDays !== undefined ? { heatmapDays: spec.heatmapDays } : {}),
          status: slice?.status ?? "idle",
          data: (slice?.data as StatsAttentionSnapshot["data"]) ?? null,
          error: slice?.error ?? null,
        };
        return snap;
      }
      case "stats.flow": {
        const slice = this.canvasViews.get(canvasKey(spec));
        const snap: StatsFlowSnapshot = {
          kind: "stats.flow",
          ...(spec.since !== undefined ? { since: spec.since } : {}),
          ...(spec.until !== undefined ? { until: spec.until } : {}),
          status: slice?.status ?? "idle",
          data: (slice?.data as StatsFlowSnapshot["data"]) ?? null,
          error: slice?.error ?? null,
        };
        return snap;
      }
    }
  }

  private emitSub(sub: SubscriptionRecord): void {
    const next = this.project(sub.spec);
    sub.rev++;
    sub.snapshot = next;
    sub.listener(next, sub.rev);
  }

  private notifyAll(): void {
    for (const sub of this.subs.values()) this.emitSub(sub);
  }

  private notifyChatsSummary(): void {
    for (const sub of this.subs.values()) {
      if (sub.spec.kind === "chats.summary") this.emitSub(sub);
    }
  }

  private notifyChatsAndSearches(): void {
    for (const sub of this.subs.values()) {
      if (sub.spec.kind === "chats.summary" || sub.spec.kind === "chats.search" || sub.spec.kind === "chat.threads") {
        this.emitSub(sub);
      }
    }
  }

  private notifySearch(key: string): void {
    for (const sub of this.subs.values()) {
      if (sub.spec.kind === "chats.search" && searchKey(sub.spec.q, sub.spec.limit, sub.spec.chatKind ?? null) === key) {
        this.emitSub(sub);
      }
    }
  }

  private notifyThreads(key: string): void {
    for (const sub of this.subs.values()) {
      if (
        sub.spec.kind === "chat.threads" &&
        threadsKey(sub.spec.parentChatId, sub.spec.q ?? "", sub.spec.archived ?? false, sub.spec.limit) === key
      ) {
        this.emitSub(sub);
      }
    }
  }

  private ensureResourceSearchSlice(spec: { q: string; kinds?: SearchKind[]; scope?: string; limit?: number }): ResourceSearchSlice {
    const key = resourceSearchKey(spec);
    let slice = this.resourceSearches.get(key);
    if (!slice) {
      slice = {
        key,
        q: spec.q.trim(),
        kinds: spec.kinds ? [...new Set(spec.kinds)] : undefined,
        scope: spec.scope,
        limit: spec.limit,
        items: [],
        facets: {},
        nextCursor: null,
        loadingMore: false,
        status: "idle",
        error: null,
        updatedAt: 0,
        rev: 0,
        inFlight: null,
        refCount: 0,
        lastUnobservedAt: null,
      };
      this.resourceSearches.set(key, slice);
    }
    return slice;
  }

  private invalidateResourceSearches(): void {
    for (const slice of this.resourceSearches.values()) {
      slice.updatedAt = 0;
      if (slice.refCount > 0 && this.connected) {
        void this.fetchResourceSearch(
          {
            q: slice.q,
            ...(slice.kinds ? { kinds: slice.kinds } : {}),
            ...(slice.scope ? { scope: slice.scope } : {}),
            ...(slice.limit !== undefined ? { limit: slice.limit } : {}),
          },
          true,
        );
      }
    }
  }

  private async fetchResourceSearch(
    spec: { q: string; kinds?: SearchKind[]; scope?: string; limit?: number },
    force: boolean,
  ): Promise<void> {
    if (!this.connected || this.disposed) return;
    const slice = this.ensureResourceSearchSlice(spec);
    if (!this.transport.searchResources) {
      slice.status = "error";
      slice.error = "Transport does not support search.resources";
      slice.updatedAt = this.clock.now();
      slice.rev++;
      this.notifyResourceSearch(slice.key);
      return;
    }
    const now = this.clock.now();
    if (!force && slice.status === "ready" && now - slice.updatedAt < this.freshMs.resourceSearch) {
      return;
    }
    if (slice.inFlight && !force) return;
    if (slice.inFlight) {
      slice.inFlight.controller.abort();
      slice.inFlight = null;
    }
    const controller = new AbortController();
    const epoch = this.epoch;
    const startSeq = this.liveSeq;
    const promise = (async () => {
      const res = await this.transport.searchResources!(
        {
          q: slice.q,
          ...(slice.kinds ? { kinds: slice.kinds } : {}),
          ...(slice.scope ? { scope: slice.scope } : {}),
          ...(slice.limit !== undefined ? { limit: slice.limit } : {}),
        },
        controller.signal,
      );
      if (this.disposed || epoch !== this.epoch || slice.inFlight?.controller !== controller) return;
      slice.inFlight = null;

      if (res.ok) {
        slice.items = res.value.items ?? [];
        slice.facets = (res.value.facets as Record<string, SearchFacet>) ?? {};
        slice.nextCursor = res.value.next_cursor ?? null;
        slice.loadingMore = false;
        slice.status = "ready";
        slice.error = null;
        const loadedAt = this.clock.now();
        slice.updatedAt = loadedAt;
        this.recordLoaded(slice, loadedAt);
        slice.rev++;
      } else {
        slice.loadingMore = false;
        if (slice.updatedAt === 0) {
          slice.status = "error";
          slice.error = res.error;
        } else {
          slice.status = "ready";
          slice.error = null;
          slice.failedRefresh = true;
        }
        slice.rev++;
      }
      this.notifyResourceSearch(slice.key);
    })();
    slice.inFlight = { controller, epoch, startSeq, promise };
    if (slice.status === "idle") {
      slice.status = "loading";
      this.notifyResourceSearch(slice.key);
    }
    await promise;
  }

  private async loadMoreResources(
    spec: { q: string; kinds?: SearchKind[]; scope?: string; limit?: number },
  ): Promise<Result<{ loaded: number; hasMore: boolean }>> {
    if (!this.connected || this.disposed) return { ok: false, status: 503, error: "not connected" };
    if (!this.transport.searchResources) return { ok: true, value: { loaded: 0, hasMore: false } };
    const key = resourceSearchKey(spec);
    const slice = this.resourceSearches.get(key);
    if (!slice || slice.status !== "ready" || slice.loadingMore || slice.inFlight) {
      const hasMore = slice ? Object.values(slice.facets).some((f) => f.has_more && !!f.next_cursor) || !!slice.nextCursor : false;
      return { ok: true, value: { loaded: 0, hasMore } };
    }

    // Collect paginated requests: single-kind uses top-level nextCursor; multi-kind uses each kind's facet next_cursor.
    const requests: Array<{ kind?: SearchKind; cursor: string; kinds?: SearchKind[]; limit?: number }> = [];
    if (slice.kinds?.length === 1 && slice.nextCursor) {
      requests.push({ kind: slice.kinds[0], kinds: slice.kinds, cursor: slice.nextCursor, limit: slice.limit });
    } else {
      const order: SearchKind[] = slice.kinds && slice.kinds.length > 0 ? slice.kinds : ["bot", "task", "doc", "blob"];
      for (const k of order) {
        const facet = slice.facets[k];
        if (facet?.has_more && facet.next_cursor) {
          requests.push({ kind: k, kinds: [k], cursor: facet.next_cursor, limit: 15 });
        }
      }
    }

    if (requests.length === 0) {
      return { ok: true, value: { loaded: 0, hasMore: false } };
    }

    const epoch = this.epoch;
    slice.loadingMore = true;
    slice.rev++;
    this.notifyResourceSearch(slice.key);

    const results = await Promise.all(
      requests.map(async (req) => ({
        req,
        res: await this.transport.searchResources!({
          q: slice.q,
          ...(req.kinds ? { kinds: req.kinds } : {}),
          ...(slice.scope ? { scope: slice.scope } : {}),
          ...(req.limit !== undefined ? { limit: req.limit } : {}),
          cursor: req.cursor,
        }),
      })),
    );

    if (this.disposed || epoch !== this.epoch || this.resourceSearches.get(key) !== slice) {
      return { ok: false, status: 499, error: "superseded" };
    }

    slice.loadingMore = false;
    const seen = new Set(slice.items.map((it) => it.ref));
    let loaded = 0;
    let firstError: { status: number; error: string } | null = null;
    const nextFacets: Record<string, SearchFacet> = { ...slice.facets };

    for (const { req, res } of results) {
      if (!res.ok) {
        if (!firstError) firstError = { status: res.status, error: res.error };
        continue;
      }
      for (const it of res.value.items ?? []) {
        if (!seen.has(it.ref)) {
          seen.add(it.ref);
          slice.items = [...slice.items, it];
          loaded++;
        }
      }
      if (req.kind && res.value.facets?.[req.kind]) {
        nextFacets[req.kind] = res.value.facets[req.kind]!;
      } else if (res.value.facets) {
        Object.assign(nextFacets, res.value.facets);
      }
      if (slice.kinds?.length === 1) {
        slice.nextCursor = res.value.next_cursor ?? null;
      }
    }

    slice.facets = nextFacets;
    if (firstError && loaded === 0) {
      slice.error = firstError.error;
      slice.rev++;
      this.notifyResourceSearch(slice.key);
      return { ok: false, status: firstError.status, error: firstError.error };
    }
    slice.error = null;
    slice.updatedAt = this.clock.now();
    slice.rev++;
    this.notifyResourceSearch(slice.key);
    const hasMore =
      (slice.kinds?.length === 1 && !!slice.nextCursor) ||
      Object.values(slice.facets).some((f) => f.has_more && !!f.next_cursor);
    return { ok: true, value: { loaded, hasMore } };
  }

  private notifyResourceSearch(key: string): void {
    for (const sub of this.subs.values()) {
      if (sub.spec.kind === "search.resources" && resourceSearchKey(sub.spec) === key) {
        this.emitSub(sub);
      }
    }
  }

  private notifyMessages(chatId: number): void {
    for (const sub of this.subs.values()) {
      if (sub.spec.kind === "chat.messages" && sub.spec.chatId === chatId) {
        this.emitSub(sub);
      }
    }
  }

  private notifyRefs(changed: Set<string>): void {
    for (const sub of this.subs.values()) {
      if (sub.spec.kind === "refs.batch" && sub.spec.refs.some((r) => changed.has(r))) {
        this.emitSub(sub);
      }
    }
  }

  private notifyBots(): void {
    for (const sub of this.subs.values()) {
      if (sub.spec.kind === "bots.list") this.emitSub(sub);
    }
  }

  private notifyNodes(): void {
    for (const sub of this.subs.values()) {
      if (sub.spec.kind === "nodes.list") this.emitSub(sub);
    }
  }

  private notifyRuntimes(): void {
    for (const sub of this.subs.values()) {
      if (sub.spec.kind === "runtimes.list" && sub.spec.node === undefined) this.emitSub(sub);
    }
  }

  private notifyForm(formId: string): void {
    for (const sub of this.subs.values()) {
      if (sub.spec.kind === "form.detail" && sub.spec.formId === formId) this.emitSub(sub);
    }
  }

  private notifyNodeStt(node: string): void {
    for (const sub of this.subs.values()) {
      if (sub.spec.kind === "node.stt" && sub.spec.node === node) this.emitSub(sub);
    }
  }

  private ensureCanvasViewSlice(spec: CanvasResourceSpec): CanvasViewSlice {
    const key = canvasKey(spec);
    let slice = this.canvasViews.get(key);
    if (!slice) {
      slice = {
        key,
        spec,
        data: null,
        status: "idle",
        error: null,
        updatedAt: 0,
        rev: 0,
        inFlight: null,
        refCount: 0,
        lastUnobservedAt: null,
      };
      this.canvasViews.set(key, slice);
    }
    return slice;
  }

  private canvasFreshMs(spec: CanvasResourceSpec): number {
    switch (spec.kind) {
      case "doc.detail":
      case "doc.log":
      case "doc.comments":
      case "docs.list":
        return this.freshMs.docs;
      case "blob.meta":
        return this.freshMs.blobs;
      case "task.detail":
      case "task.events":
      case "task.runs":
      case "run.meta":
      case "tasks.list":
      case "runs.list":
      case "asks.list":
        return this.freshMs.tasks;
      case "services.list":
      case "service.logs":
      case "goals.list":
      case "routines.list":
      case "routine.tasks":
        return this.freshMs.tasks;
      case "node.metrics":
      case "node.detail":
      case "node.logs":
        return this.freshMs.nodes;
      case "bot.detail":
      case "rules.list":
        return this.freshMs.bots;
      case "runtimes.list":
        return this.freshMs.runtimes;
      case "tunnels.list":
      case "tunnels.detail":
        return this.freshMs.tunnels;
      case "pins.list":
        return this.freshMs.pins;
      case "inbox.list":
        return this.freshMs.inbox;
      case "stats.cost":
      case "stats.history":
      case "stats.attention":
      case "stats.flow":
        return this.freshMs.stats;
    }
  }

  /** Sends one change of the pins and shows the list its answer carries. */
  private async changePins(send: () => Promise<Result<PinList>> | undefined): Promise<Result<PinList>> {
    const epoch = this.epoch;
    const slice = this.ensureCanvasViewSlice({ kind: "pins.list" });
    const rev = slice.rev;
    const res = await (send() ?? { ok: false as const, status: 501, error: "pins are not supported" });
    if (!res.ok || this.disposed || epoch !== this.epoch) return res;
    // A list read meanwhile may be older or newer than this answer.
    const again = slice.inFlight !== null || slice.rev !== rev;
    slice.data = res.value.pins;
    slice.status = "ready";
    slice.error = null;
    const now = this.clock.now();
    slice.updatedAt = now;
    this.recordLoaded(slice, now);
    this.writeStoreView(slice.key, "pins.list", res.value.pins, now, null);
    slice.rev++;
    this.notifyCanvasView(slice.key);
    if (again) this.refreshCanvasViews((s) => s.kind === "pins.list", true);
    return res;
  }

  /** Marks one Inbox group (or all) read optimistically, rolling back if the server refuses. */
  private async readInbox(body: InboxReadBody): Promise<Result<InboxReadResult>> {
    if (!this.transport.readInbox) {
      return { ok: false, status: 501, error: "inbox is not supported" };
    }
    const epoch = this.epoch;
    const slice = this.canvasViews.get(canvasKey({ kind: "inbox.list" }));
    const prev = slice ? ((slice.data as InboxList | null | undefined) ?? null) : null;
    let optimisticRev: number | null = null;
    if (slice && prev) {
      const nowIso = new Date(this.clock.now()).toISOString();
      const next = applyOptimisticInboxRead(prev, body, nowIso);
      if (next !== prev) {
        slice.data = next;
        slice.rev++;
        optimisticRev = slice.rev;
        this.notifyCanvasView(slice.key);
      }
    }
    const res = await this.transport.readInbox(body);
    if (this.disposed || epoch !== this.epoch) return res;
    if (!res.ok) {
      if (slice && optimisticRev !== null) {
        if (slice.rev === optimisticRev) {
          slice.data = prev;
          slice.rev++;
          this.notifyCanvasView(slice.key);
        } else {
          this.refreshCanvasViews((s) => s.kind === "inbox.list" && !s.archived, true);
        }
      }
      return res;
    }
    if (slice && (slice.inFlight !== null || (optimisticRev !== null && slice.rev !== optimisticRev))) {
      this.refreshCanvasViews((s) => s.kind === "inbox.list" && !s.archived, true);
    }
    return res;
  }

  /** Archives one Inbox group up to an event optimistically, rolling back if the server refuses. */
  private async archiveInbox(body: InboxArchiveBody): Promise<Result<InboxArchived>> {
    if (!this.transport.archiveInbox) {
      return { ok: false, status: 501, error: "inbox is not supported" };
    }
    const epoch = this.epoch;
    const slice = this.canvasViews.get(canvasKey({ kind: "inbox.list" }));
    const prev = slice ? ((slice.data as InboxList | null | undefined) ?? null) : null;
    const existingGroup = prev?.groups.find((g) => g.group === body.group) ?? null;
    if (existingGroup) {
      this.archivedInboxCache.set(body.group, existingGroup);
      if (this.archivedInboxCache.size > 50) {
        const oldest = this.archivedInboxCache.keys().next().value;
        if (oldest !== undefined) this.archivedInboxCache.delete(oldest);
      }
    }
    let optimisticRev: number | null = null;
    if (slice && prev) {
      const next = applyOptimisticInboxArchive(prev, body);
      if (next !== prev) {
        slice.data = next;
        slice.rev++;
        optimisticRev = slice.rev;
        this.notifyCanvasView(slice.key);
      }
    }
    const res = await this.transport.archiveInbox(body);
    if (this.disposed || epoch !== this.epoch) return res;
    if (!res.ok) {
      if (slice && optimisticRev !== null) {
        if (slice.rev === optimisticRev) {
          slice.data = prev;
          slice.rev++;
          this.notifyCanvasView(slice.key);
        } else {
          this.refreshCanvasViews((s) => s.kind === "inbox.list", true);
        }
      }
      return res;
    }
    // Keep archived view in sync if subscribed, and reconcile main inbox if concurrent events arrived.
    this.refreshCanvasViews((s) => s.kind === "inbox.list" && Boolean(s.archived), true);
    if (slice && (slice.inFlight !== null || (optimisticRev !== null && slice.rev !== optimisticRev))) {
      this.refreshCanvasViews((s) => s.kind === "inbox.list" && !s.archived, true);
    }
    return res;
  }

  /** Brings an archived Inbox group back (or undoes an archive) optimistically, rolling back if refused. */
  private async unarchiveInbox(body: InboxArchived): Promise<Result<InboxUnarchiveResult>> {
    if (!this.transport.unarchiveInbox) {
      return { ok: false, status: 501, error: "inbox is not supported" };
    }
    const epoch = this.epoch;
    const inboxSlice = this.canvasViews.get(canvasKey({ kind: "inbox.list" }));
    const prevInbox = inboxSlice ? ((inboxSlice.data as InboxList | null | undefined) ?? null) : null;
    const archiveSlice = this.canvasViews.get(canvasKey({ kind: "inbox.list", archived: true }));
    const prevArchive = archiveSlice ? ((archiveSlice.data as InboxList | null | undefined) ?? null) : null;

    const cached =
      this.archivedInboxCache.get(body.group) ??
      prevArchive?.groups.find((g) => g.group === body.group) ??
      null;

    let inboxOptRev: number | null = null;
    if (inboxSlice && prevInbox && cached) {
      const next = applyOptimisticInboxUnarchive(prevInbox, body, cached);
      if (next !== prevInbox) {
        inboxSlice.data = next;
        inboxSlice.rev++;
        inboxOptRev = inboxSlice.rev;
        this.notifyCanvasView(inboxSlice.key);
      }
    }
    let archiveOptRev: number | null = null;
    if (archiveSlice && prevArchive) {
      const next = applyOptimisticInboxRemoveGroup(prevArchive, body.group);
      if (next !== prevArchive) {
        archiveSlice.data = next;
        archiveSlice.rev++;
        archiveOptRev = archiveSlice.rev;
        this.notifyCanvasView(archiveSlice.key);
      }
    }

    const res = await this.transport.unarchiveInbox(body);
    if (this.disposed || epoch !== this.epoch) return res;
    if (!res.ok) {
      let needRefresh = false;
      if (inboxSlice && inboxOptRev !== null) {
        if (inboxSlice.rev === inboxOptRev) {
          inboxSlice.data = prevInbox;
          inboxSlice.rev++;
          this.notifyCanvasView(inboxSlice.key);
        } else {
          needRefresh = true;
        }
      }
      if (archiveSlice && archiveOptRev !== null) {
        if (archiveSlice.rev === archiveOptRev) {
          archiveSlice.data = prevArchive;
          archiveSlice.rev++;
          this.notifyCanvasView(archiveSlice.key);
        } else {
          needRefresh = true;
        }
      }
      if (needRefresh) this.refreshCanvasViews((s) => s.kind === "inbox.list", true);
      return res;
    }
    this.archivedInboxCache.delete(body.group);
    this.refreshCanvasViews((s) => s.kind === "inbox.list", true);
    return res;
  }

  /** Marks one Inbox group unread optimistically, rolling back if the server refuses. */
  private async unreadInbox(body: InboxUnreadBody): Promise<Result<InboxUnreadResult>> {
    if (!this.transport.unreadInbox) {
      return { ok: false, status: 501, error: "inbox is not supported" };
    }
    const epoch = this.epoch;
    const slice = this.canvasViews.get(canvasKey({ kind: "inbox.list" }));
    const prev = slice ? ((slice.data as InboxList | null | undefined) ?? null) : null;
    let optimisticRev: number | null = null;
    if (slice && prev) {
      const next = applyOptimisticInboxUnread(prev, body.group);
      if (next !== prev) {
        slice.data = next;
        slice.rev++;
        optimisticRev = slice.rev;
        this.notifyCanvasView(slice.key);
      }
    }
    const res = await this.transport.unreadInbox(body);
    if (this.disposed || epoch !== this.epoch) return res;
    if (!res.ok) {
      if (slice && optimisticRev !== null) {
        if (slice.rev === optimisticRev) {
          slice.data = prev;
          slice.rev++;
          this.notifyCanvasView(slice.key);
        } else {
          this.refreshCanvasViews((s) => s.kind === "inbox.list" && !s.archived, true);
        }
      }
      return res;
    }
    if (slice && (slice.inFlight !== null || (optimisticRev !== null && slice.rev !== optimisticRev))) {
      this.refreshCanvasViews((s) => s.kind === "inbox.list" && !s.archived, true);
    }
    return res;
  }

  /** Recompute placements for every subscribed version, including sibling panes. */
  refreshDocComments(path: string): void {
    this.refreshCanvasViews((s) => s.kind === "doc.comments" && s.path === path, true);
  }

  private refreshCanvasViews(pred: (spec: CanvasResourceSpec) => boolean, force: boolean): void {
    for (const slice of this.canvasViews.values()) {
      if (!pred(slice.spec)) continue;
      if (slice.refCount > 0) {
        void this.fetchCanvasView(slice.spec, force);
      } else if (force) {
        this.markStale(slice);
      }
    }
  }

  /** An unobserved slice missed a change: whoever subscribes or resumes next
   * fetches it again instead of reading it as fresh. */
  private markStale(slice: SliceFreshness & { updatedAt: number; inFlight: InFlight | null }): void {
    if (slice.updatedAt > 0) {
      slice.lastLoadedAt = slice.updatedAt;
      slice.updatedAt = STALE;
    }
    if (slice.inFlight) slice.inFlight.missed = true;
  }

  /**
   * Clears `slice`'s request if it is `controller`'s, and returns the
   * `updatedAt` its answer gets. An answer that may predate a missed change is
   * stale, and read again at once if the slice is observed by now.
   */
  private settle(slice: { inFlight: InFlight | null; refCount: number }, controller: AbortController, reload: () => Promise<void>): number {
    const flight = slice.inFlight;
    if (flight?.controller !== controller) return this.clock.now();
    slice.inFlight = null;
    if (!flight.missed) return this.clock.now();
    void flight.promise.then(() => (slice.refCount > 0 ? reload() : undefined));
    return STALE;
  }

  /** Events were lost (`resync`): nothing unobserved counts as fresh. */
  private markUnobservedStale(): void {
    const slices = [
      this.chatsList,
      this.botsList,
      this.nodesList,
      this.runtimesSlice,
      ...this.forms.values(),
      ...this.nodeSttMap.values(),
      ...this.messagesByChat.values(),
      ...this.chatSearches.values(),
      ...this.chatThreads.values(),
      ...this.resourceSearches.values(),
      ...this.canvasViews.values(),
    ];
    for (const slice of slices) {
      if (slice.refCount === 0) {
        this.markStale(slice);
        slice.seen = null;
      }
    }
    for (const rec of this.refs.values()) if (rec.refCount === 0 && rec.updatedAt > 0) rec.updatedAt = STALE;
  }

  /**
   * Doc section 3 catch-up: compares each view's saved `seen` counter against
   * the server's per-topic `topicSeqs`. Reloads only visible views whose topic
   * changed, marks changed hidden views old, and falls back to reloading all
   * visible views (keeping saved data on screen) on a server restart (`bootId`
   * change) or > 500 missed messages (`missedOverflow`).
   */
  private handleSyncHello(e: Extract<HubEvent, { type: "sync_hello" }>): void {
    const storedMeta = this.store?.getMeta();
    const prevBootId = this.currentBootId ?? storedMeta?.bootId ?? null;
    const bootChanged = prevBootId !== null && prevBootId !== e.bootId;
    const messageAtReset = storedMeta != null && e.last < storedMeta.messageAt;
    this.currentBootId = e.bootId;
    this.currentTopicSeq = e.seq;
    this.lastTopicSeq = e.seq;
    try {
      this.store?.setMeta(
        messageAtReset || e.missedOverflow
          ? { bootId: e.bootId, messageAt: e.last }
          : { bootId: e.bootId },
      );
    } catch {
      // Non-fatal.
    }

    if (bootChanged || e.missedOverflow || messageAtReset) {
      this.epoch++;
      this.countedReplies.clear();
      this.abortAllInFlight();
      this.rereadFailed();
      const allSlices: (SliceFreshness & { updatedAt: number; refCount: number })[] = [
        this.chatsList,
        this.botsList,
        this.nodesList,
        this.runtimesSlice,
        ...this.forms.values(),
        ...this.nodeSttMap.values(),
        ...this.messagesByChat.values(),
        ...this.chatSearches.values(),
        ...this.chatThreads.values(),
        ...this.resourceSearches.values(),
        ...this.canvasViews.values(),
      ];
      for (const slice of allSlices) {
        slice.seen = null;
        if (slice.updatedAt > 0) slice.updatedAt = STALE;
      }
      if (e.missedOverflow || messageAtReset) {
        for (const s of this.messagesByChat.values()) {
          s.joins = s.apart.size === 0;
          s.apart = new Set(s.ids);
        }
      }
      if (this.connected) {
        this.refreshSubscribed(true);
      }
      this.markUnobservedStale();
      return;
    }

    const now = this.clock.now();
    const visibleReloads: (() => void)[] = [];

    const check = (
      slice: SliceFreshness & { status: ViewStatus; updatedAt: number; refCount: number },
      kind: ViewSpec["kind"],
      reload: () => void,
      onFresh?: () => void,
    ) => {
      const serverSeq = serverSeqForKind(kind, e.topicSeqs);
      const upToDate = slice.status === "ready" && slice.seen !== null && slice.seen !== undefined && slice.seen >= serverSeq;
      if (upToDate) {
        slice.seen = e.seq;
        slice.updatedAt = now;
        slice.failedRefresh = false;
        onFresh?.();
      } else {
        slice.seen = null;
        if (slice.updatedAt > 0 || slice.status === "ready") slice.updatedAt = STALE;
        if (slice.refCount > 0 && this.connected) visibleReloads.push(reload);
      }
    };

    check(this.chatsList, "chats.summary", () => void this.fetchChatsList(true));
    check(this.botsList, "bots.list", () => void this.fetchBotsList(true));
    check(this.nodesList, "nodes.list", () => void this.fetchNodesList(true));
    check(this.runtimesSlice, "runtimes.list", () => void this.fetchRuntimes(true));
    for (const [node, slice] of this.nodeSttMap) {
      check(slice, "node.stt", () => void this.fetchNodeStt(node, true));
    }
    for (const [chatId, slice] of this.messagesByChat) {
      check(
        slice,
        "chat.messages",
        () => void this.fetchMessages(chatId, slice.limit, true),
        () => {
          slice.apart.clear();
          slice.joins = false;
        },
      );
    }
    for (const slice of this.chatThreads.values()) {
      check(slice, "chat.threads", () => void this.fetchThreads(slice.parentChatId, slice.q, slice.archived, slice.limit, true));
    }
    for (const slice of this.canvasViews.values()) {
      check(slice, slice.spec.kind, () => void this.fetchCanvasView(slice.spec, true));
    }
    for (const [formId, rec] of this.forms) {
      check(rec, "form.detail", () => void this.fetchForm(formId, true));
    }

    if (e.resumed) {
      for (const slice of this.chatSearches.values()) {
        if (slice.refCount > 0 && this.connected) {
          visibleReloads.push(() => void this.fetchSearch(slice.q, slice.limit, true, slice.chatKind));
        } else {
          this.markStale(slice);
        }
      }
      for (const slice of this.resourceSearches.values()) {
        if (slice.refCount > 0 && this.connected) {
          visibleReloads.push(
            () => void this.fetchResourceSearch({ q: slice.q, kinds: slice.kinds, scope: slice.scope, limit: slice.limit }, true),
          );
        } else {
          this.markStale(slice);
        }
      }
    }

    // Reload only visible views whose topic actually changed; hidden views stay marked old.
    for (const run of visibleReloads) run();
    this.sync.onDataUpdated(now);
    this.schedulePrefetch();
  }

  /** Cancels any scheduled or in-flight Wi-Fi prefetch immediately. */
  private stopPrefetch(): void {
    if (this.prefetchTimer !== null) {
      this.clock.clearTimeout(this.prefetchTimer);
      this.prefetchTimer = null;
    }
    if (this.prefetchAbort) {
      this.prefetchAbort.abort();
      this.prefetchAbort = null;
    }
    this.prefetchRunning = false;
  }

  /**
   * Schedules Wi-Fi prefetch after on-screen fetches settle. Does nothing on
   * metered (cellular) networks, in the background, when offline, or without a store.
   */
  private schedulePrefetch(): void {
    if (
      this.disposed ||
      !this.connected ||
      !this.inFront ||
      this.metered ||
      !this.store ||
      this.activeFetches > 0 ||
      this.prefetchRunning
    ) {
      return;
    }
    if (this.prefetchTimer !== null) {
      this.clock.clearTimeout(this.prefetchTimer);
    }
    this.prefetchTimer = this.clock.setTimeout(() => {
      this.prefetchTimer = null;
      void this.runPrefetch();
    }, this.prefetchDelayMs);
  }

  /**
   * Fetches ahead on Wi-Fi: newest messages of recent chats, and docs and files
   * up to 5 MB referenced in them. Yields immediately if the app leaves the
   * front, the network becomes metered, or an on-screen fetch starts.
   */
  private async runPrefetch(): Promise<void> {
    const canContinue = (ac: AbortController) =>
      !this.disposed &&
      this.connected &&
      this.inFront &&
      !this.metered &&
      this.store !== null &&
      this.activeFetches === 0 &&
      !ac.signal.aborted;

    if (this.prefetchRunning) return;
    const ac = new AbortController();
    if (!canContinue(ac)) return;

    this.prefetchRunning = true;
    this.prefetchAbort = ac;
    try {
      const store = this.store!;
      const chats = this.getChats().length > 0 ? this.getChats() : store.listChats();
      const recent = recentChatsForPrefetch(chats);
      const collectedMessages: ChatMessage[] = [];

      // 1. Newest messages of recent chats.
      for (const chat of recent) {
        if (!canContinue(ac)) return;
        if (store.usage().textBytes >= STORE_MAX_TEXT_BYTES * 0.9) break;
        const storedMsgs = store.listMessages(chat.id, { limit: PREFETCH_CHAT_MESSAGES_LIMIT });
        const latestStoredId = storedMsgs.at(-1)?.id ?? 0;
        const latestKnownId = chat.last_message ?? 0;
        const hasFreshMarker = Boolean(store.getView(`chat.messages:${chat.id}`)) && (latestKnownId === 0 || latestStoredId >= latestKnownId);
        if (hasFreshMarker && storedMsgs.length > 0) {
          collectedMessages.push(...storedMsgs);
          continue;
        }
        const seenBefore = this.captureSeen();
        let res: Result<ChatMessage[]>;
        try {
          res = await this.transport.listMessages(chat.id, { limit: PREFETCH_CHAT_MESSAGES_LIMIT }, ac.signal);
        } catch {
          return;
        }
        if (!canContinue(ac)) return;
        if (res.ok) {
          const now = this.clock.now();
          try {
            store.putMessages(chat.id, res.value);
            this.writeStoreView(`chat.messages:${chat.id}`, "chat.messages", { ok: 1 }, now, seenBefore);
          } catch {
            // Non-fatal.
          }
          collectedMessages.push(...res.value);
        }
      }

      if (!canContinue(ac) || collectedMessages.length === 0) return;
      const targets = extractPrefetchTargets(collectedMessages, PREFETCH_MAX_FILE_BYTES);

      // 2. Docs referenced in recent chats.
      if (this.transport.getDoc) {
        for (const path of targets.docs) {
          if (!canContinue(ac)) return;
          if (store.usage().textBytes >= STORE_MAX_TEXT_BYTES * 0.9) break;
          const key = `doc.detail:${path}:`;
          const existing = store.getView(key);
          if (existing && (this.currentTopicSeq === null || (existing.seen !== null && existing.seen >= this.currentTopicSeq))) {
            continue;
          }
          const seenBefore = this.captureSeen();
          let res: Result<unknown>;
          try {
            res = await this.transport.getDoc(path, undefined, ac.signal);
          } catch {
            return;
          }
          if (!canContinue(ac)) return;
          if (res.ok) {
            this.writeStoreView(key, "doc.detail", res.value, this.clock.now(), seenBefore);
          }
        }
      }

      // 3. Files/blobs up to 5 MB referenced in recent chats.
      if (this.prefetchFile) {
        for (const file of targets.files) {
          if (!canContinue(ac)) return;
          if (file.size !== undefined && file.size > PREFETCH_MAX_FILE_BYTES) continue;
          if (store.getFile(file.sha256)) continue;
          try {
            await this.prefetchFile(file.sha256, file.name, file.size, ac.signal);
          } catch {
            if (ac.signal.aborted) return;
          }
        }
      }
    } finally {
      if (this.prefetchAbort === ac) {
        this.prefetchAbort = null;
        this.prefetchRunning = false;
      }
    }
  }

  /** The slices paused views hold: never evicted, so their data is there on resume. */
  private pausedSlices(): Set<object | undefined> {
    const held = new Set<object | undefined>();
    for (const { paused, spec } of this.subs.values()) {
      if (!paused) continue;
      switch (spec.kind) {
        case "chats.search":
          held.add(this.chatSearches.get(searchKey(spec.q, spec.limit, spec.chatKind ?? null)));
          break;
        case "chat.threads":
          held.add(this.chatThreads.get(threadsKey(spec.parentChatId, spec.q ?? "", spec.archived ?? false, spec.limit)));
          break;
        case "search.resources":
          held.add(this.resourceSearches.get(resourceSearchKey(spec)));
          break;
        case "chat.messages":
          held.add(this.messagesByChat.get(spec.chatId));
          break;
        case "refs.batch":
          for (const r of spec.refs) held.add(this.refs.get(r));
          break;
        case "form.detail":
          held.add(this.forms.get(spec.formId));
          break;
        case "node.stt":
          held.add(this.nodeSttMap.get(spec.node));
          break;
        case "run.log":
          held.add(this.runLogs.get(runKey(spec)));
          break;
        default:
          if (isCanvasResourceSpec(spec)) held.add(this.canvasViews.get(canvasKey(spec)));
      }
    }
    return held;
  }

  private async fetchCanvasView(spec: CanvasResourceSpec, force: boolean): Promise<void> {
    if (this.disposed || !this.connected) return;
    const slice = this.ensureCanvasViewSlice(spec);
    const now = this.clock.now();
    const fresh = this.canvasFreshMs(spec);
    if (!force && slice.status === "ready" && now - slice.updatedAt < fresh) return;
    if (slice.inFlight && !force) return;
    if (slice.inFlight) {
      slice.inFlight.controller.abort();
      slice.inFlight = null;
    }
    const fetcher = (signal: AbortSignal): Promise<Result<unknown>> | null => {
      switch (spec.kind) {
        case "doc.detail":
          return this.transport.getDoc ? this.transport.getDoc(spec.path, spec.version, signal) : null;
        case "doc.log":
          return this.transport.getDocLog ? this.transport.getDocLog(spec.path, signal) : null;
        case "doc.comments":
          return this.transport.getDocComments ? this.transport.getDocComments(spec.path, spec.version, signal) : null;
        case "docs.list":
          return this.transport.listDocs ? this.transport.listDocs(spec.prefix, signal) : null;
        case "blob.meta":
          return this.transport.getBlobMeta ? this.transport.getBlobMeta(spec.sha256, signal) : null;
        case "task.detail":
          return this.transport.getTask ? this.transport.getTask(spec.taskId, signal) : null;
        case "task.events":
          return this.transport.getTaskEvents ? this.transport.getTaskEvents(spec.taskId, signal) : null;
        case "task.runs":
          return this.transport.listTaskRuns ? this.transport.listTaskRuns(spec.taskId, signal) : null;
        case "run.meta":
          return this.transport.getRunMeta ? this.transport.getRunMeta(keyOf(spec), signal) : null;
        case "tasks.list":
          return this.transport.listTasks
            ? this.transport.listTasks(
                {
                  ...(spec.state !== undefined ? { state: spec.state } : {}),
                  ...(spec.owner !== undefined ? { owner: spec.owner } : {}),
                  ...(spec.label !== undefined ? { label: spec.label } : {}),
                  ...(spec.node !== undefined ? { node: spec.node } : {}),
                  ...(spec.repo !== undefined ? { repo: spec.repo } : {}),
                },
                signal,
              )
            : null;
        case "runs.list":
          return this.fetchRuns(spec, signal);
        case "asks.list":
          return this.transport.listAsks
            ? this.transport.listAsks(
                {
                  ...(spec.since !== undefined ? { since: spec.since } : {}),
                  ...(spec.unrated ? { unrated: true } : {}),
                  ...(spec.bot !== undefined ? { bot: spec.bot } : {}),
                  ...(spec.label !== undefined ? { label: spec.label } : {}),
                },
                signal,
              )
            : null;
        case "services.list":
          return this.transport.listServices
            ? mapOk(
                this.transport.listServices(
                  { ...(spec.owner !== undefined ? { owner: spec.owner } : {}), ...(spec.label !== undefined ? { label: spec.label } : {}) },
                  signal,
                ),
                (v) => serviceSummaries(Array.isArray(v) ? v : []),
              )
            : null;
        case "service.logs":
          return this.transport.getServiceLog ? mapOk(this.transport.getServiceLog(spec.name, spec.lines, signal), serviceLogFrom) : null;
        case "bot.detail":
          return this.transport.getBot ? this.transport.getBot(spec.bot, signal) : null;
        case "node.detail":
          return this.transport.getNode ? this.transport.getNode(spec.node, signal) : null;
        case "node.logs":
          return this.transport.getNodeLogs ? mapOk(this.transport.getNodeLogs(spec.node, spec.lines, signal), (v) => v.lines) : null;
        case "rules.list":
          return this.transport.listRules ? this.transport.listRules(signal) : null;
        case "node.metrics":
          return this.transport.getNodeMetrics
            ? this.transport.getNodeMetrics(
                { ...(spec.node !== undefined ? { node: spec.node } : {}), ...(spec.range !== undefined ? { range: spec.range } : {}) },
                signal,
              )
            : null;
        case "runtimes.list":
          return this.transport.getRuntimes ? this.transport.getRuntimes({ node: spec.node }, signal) : null;
        case "goals.list":
          return this.transport.listGoals
            ? this.transport.listGoals(
                {
                  ...(spec.state !== undefined ? { state: spec.state } : {}),
                  ...(spec.bot !== undefined ? { bot: spec.bot } : {}),
                  ...(spec.label !== undefined ? { label: spec.label } : {}),
                },
                signal,
              )
            : null;
        case "routines.list":
          return this.transport.listRoutines
            ? mapOk(
                this.transport.listRoutines(
                  { ...(spec.owner !== undefined ? { owner: spec.owner } : {}), ...(spec.label !== undefined ? { label: spec.label } : {}) },
                  signal,
                ),
                (v) => routineSummaries(Array.isArray(v) ? v : []),
              )
            : null;
        case "routine.tasks":
          return this.transport.listRoutineTasks
            ? mapOk(this.transport.listRoutineTasks(spec.routineId, signal), (v) => routineRuns(Array.isArray(v) ? v : []))
            : null;
        case "tunnels.list":
          return this.transport.listTunnels ? this.transport.listTunnels(signal) : null;
        case "tunnels.detail":
          return this.transport.getTunnel ? this.transport.getTunnel(spec.tunnelId, signal) : null;
        case "pins.list":
          return this.transport.listPins ? this.transport.listPins(signal).then(pinsFrom) : null;
        case "inbox.list":
          return this.transport.listInbox
            ? this.transport.listInbox(spec.archived ? { archived: true } : undefined, signal).then(inboxFrom)
            : null;
        case "stats.cost":
          return this.transport.getStats
            ? this.transport.getStats(
                "cost",
                { since: spec.since, until: spec.until, breakdown: spec.breakdown, stepDays: spec.stepDays },
                signal,
              )
            : null;
        case "stats.history":
          return this.transport.getStats ? this.transport.getStats("history", { since: spec.since, until: spec.until }, signal) : null;
        case "stats.attention":
          return this.transport.getStats
            ? this.transport.getStats(
                "attention",
                { since: spec.since, until: spec.until, bot: spec.bot, stepDays: spec.stepDays, tz: spec.tz, heatmapDays: spec.heatmapDays },
                signal,
              )
            : null;
        case "stats.flow":
          return this.transport.getStats ? this.transport.getStats("flow", { since: spec.since, until: spec.until }, signal) : null;
      }
    };
    const controller = new AbortController();
    const call = fetcher(controller.signal);
    if (!call) {
      slice.status = "error";
      slice.error = `Transport does not support ${spec.kind}`;
      slice.rev++;
      this.notifyCanvasView(slice.key);
      return;
    }
    const epoch = this.epoch;
    const startSeq = this.liveSeq;
    // Rule 2: capture the topic change number from BEFORE the request was made.
    const seenBefore = this.captureSeen();
    const promise = (async () => {
      const endFetch = this.beginFetch();
      let res: Result<unknown>;
      try {
        res = await call;
      } finally {
        endFetch();
      }
      if (this.disposed || epoch !== this.epoch || slice.inFlight?.controller !== controller) return;
      const loadedAt = this.settle(slice, controller, () => this.fetchCanvasView(spec, false));
      slice.errorStatus = res.ok ? undefined : res.status;
      if (res.ok) {
        slice.data = res.value;
        slice.status = "ready";
        slice.error = null;
        slice.refused = false;
        slice.updatedAt = loadedAt;
        slice.seen = seenBefore;
        this.recordLoaded(slice, loadedAt);
        this.writeStoreView(slice.key, spec.kind, res.value, loadedAt, seenBefore);
        slice.rev++;
      } else if (res.status === 403 || res.status === 404) {
        this.deleteStoreView(slice.key);
        slice.data = null;
        slice.lastLoadedAt = undefined;
        slice.updatedAt = 0;
        slice.status = "error";
        slice.error = res.error;
        slice.refused = true;
        slice.rev++;
      } else if (slice.updatedAt === 0 && slice.lastLoadedAt === undefined) {
        slice.status = "error";
        slice.error = res.error;
        slice.refused = false;
        slice.rev++;
      } else {
        slice.status = "ready";
        slice.error = null;
        slice.failedRefresh = true;
        slice.rev++;
      }
      this.notifyCanvasView(slice.key);
    })();
    slice.inFlight = { controller, epoch, startSeq, promise };
    if (slice.status === "idle") {
      slice.status = "loading";
      this.notifyCanvasView(slice.key);
    }
    await promise;
  }

  /** Task and bot runs fetched side by side and merged (`runs.list`); a
   * transport with no bot runs gives task runs only. Either refusal fails the view. */
  private fetchRuns(spec: Extract<ViewSpec, { kind: "runs.list" }>, signal: AbortSignal): Promise<Result<unknown>> | null {
    const listRuns = this.transport.listRuns?.bind(this.transport);
    const listBotRuns = this.transport.listBotRuns?.bind(this.transport);
    const ofBot = { ...(spec.bot !== undefined ? { bot: spec.bot } : {}), ...(spec.context !== undefined ? { context: spec.context } : {}) };
    const botOnly = spec.source === "bot" || spec.bot !== undefined || spec.context !== undefined;
    const wantTask = !botOnly;
    const wantBot = spec.source !== "task";
    if ((wantTask && !listRuns) || (botOnly && !listBotRuns)) return null;
    const q = { ...(spec.live ? { live: true } : {}), limit: spec.limit ?? DEFAULT_RUNS_LIMIT };
    return (async (): Promise<Result<unknown>> => {
      const [tasks, bots] = await Promise.all([
        wantTask && listRuns ? listRuns(q, signal) : Promise.resolve<Result<TaskRun[]>>({ ok: true, value: [] }),
        wantBot && listBotRuns ? listBotRuns({ ...q, ...ofBot }, signal) : Promise.resolve<Result<BotRun[]>>({ ok: true, value: [] }),
      ]);
      if (!tasks.ok) return tasks;
      if (!bots.ok) return bots;
      return { ok: true, value: mergeRuns(tasks.value, bots.value, spec) };
    })();
  }

  private notifyCanvasView(key: string): void {
    for (const sub of this.subs.values()) {
      if (isCanvasResourceSpec(sub.spec) && canvasKey(sub.spec) === key) {
        this.emitSub(sub);
      }
    }
  }

  // ---- Cleanup Helpers ---------------------------------------------------

  /** Ends every request; a further page on its way does not count either. */
  private abortAllInFlight(): void {
    this.rereads.clear();
    if (this.chatsList.inFlight) {
      this.chatsList.inFlight.controller.abort();
      this.chatsList.inFlight = null;
    }
    if (this.botsList.inFlight) {
      this.botsList.inFlight.controller.abort();
      this.botsList.inFlight = null;
    }
    if (this.nodesList.inFlight) {
      this.nodesList.inFlight.controller.abort();
      this.nodesList.inFlight = null;
    }
    if (this.runtimesSlice.inFlight) {
      this.runtimesSlice.inFlight.controller.abort();
      this.runtimesSlice.inFlight = null;
    }
    for (const rec of this.forms.values()) {
      if (rec.inFlight) {
        rec.inFlight.controller.abort();
        rec.inFlight = null;
      }
    }
    for (const slice of this.nodeSttMap.values()) {
      if (slice.inFlight) {
        slice.inFlight.controller.abort();
        slice.inFlight = null;
      }
    }
    for (const s of this.messagesByChat.values()) {
      s.loadingOlder = false;
      s.older = null;
      if (s.inFlight) {
        s.inFlight.controller.abort();
        s.inFlight = null;
      }
    }
    for (const s of this.chatSearches.values()) {
      s.loadingMore = false;
      if (s.inFlight) {
        s.inFlight.controller.abort();
        s.inFlight = null;
      }
    }
    for (const s of this.chatThreads.values()) {
      s.loadingMore = false;
      if (s.inFlight) {
        s.inFlight.controller.abort();
        s.inFlight = null;
      }
    }
    for (const s of this.resourceSearches.values()) {
      s.loadingMore = false;
      if (s.inFlight) {
        s.inFlight.controller.abort();
        s.inFlight = null;
      }
    }
    for (const s of this.canvasViews.values()) {
      if (s.inFlight) {
        s.inFlight.controller.abort();
        s.inFlight = null;
      }
    }
    for (const s of this.runLogs.values()) {
      this.clearRunLogTimer(s);
      if (s.inFlight) {
        s.inFlight.controller.abort();
        s.inFlight = null;
      }
    }
    for (const c of this.refControllers) c.abort();
    this.refControllers.clear();
    this.refInFlight.clear();
    this.pendingRefs.clear();
  }

  private clearTimers(): void {
    for (const t of this.touchTimers.values()) this.clock.clearTimeout(t.handle);
    this.touchTimers.clear();
    for (const h of this.follows.values()) this.clock.clearTimeout(h);
    this.follows.clear();
    this.followedAt.clear();
    if (this.refBatchTimer !== null) {
      this.clock.clearTimeout(this.refBatchTimer);
      this.refBatchTimer = null;
    }
    if (this.pruneTimer !== null) {
      this.clock.clearTimeout(this.pruneTimer);
      this.pruneTimer = null;
    }
    for (const s of this.runLogs.values()) {
      this.clearRunLogTimer(s);
    }
  }

  // ---- Run log bounded streaming & pagination -----------------------------

  private makeEmptyRunLogSlice(run: RunKey, refCount = 0): RunLogSlice {
    return {
      key: runKey(run),
      ...keyOf(run),
      status: "idle",
      run: null,
      lines: [],
      page: null,
      beginning: false,
      detached: false,
      finished: false,
      loadingMore: false,
      pruned: false,
      unavailable: null,
      retryable: false,
      error: null,
      errorStatus: null,
      failures: 0,
      stopped: false,
      rev: 0,
      inFlight: null,
      pollTimer: null,
      refCount,
      lastUnobservedAt: null,
    };
  }

  private ensureRunLogSlice(run: RunKey): RunLogSlice {
    let slice = this.runLogs.get(runKey(run));
    if (!slice) {
      slice = this.makeEmptyRunLogSlice(run);
      this.runLogs.set(slice.key, slice);
    }
    return slice;
  }

  private clearRunLogTimer(slice: RunLogSlice): void {
    if (slice.pollTimer !== null) {
      this.clock.clearTimeout(slice.pollTimer);
      slice.pollTimer = null;
    }
  }

  private notifyRunLog(slice: RunLogSlice): void {
    for (const sub of this.subs.values()) {
      if (sub.spec.kind === "run.log" && runKey(sub.spec) === slice.key) {
        this.emitSub(sub);
      }
    }
  }

  /** What a poll with no new lines can still change. */
  private runLogState(s: RunLogSlice): string {
    return JSON.stringify([s.status, s.run, s.finished, s.beginning, s.pruned, s.unavailable, s.retryable, s.error]);
  }

  private scheduleRunLogPoll(slice: RunLogSlice): void {
    this.clearRunLogTimer(slice);
    if (this.disposed || !this.connected || slice.refCount <= 0) return;
    if (slice.finished || slice.stopped || slice.detached) return;
    const delay = slice.failures > 0 ? RUN_LOG_POLL_MS * 2 ** (slice.failures - 1) : RUN_LOG_POLL_MS;
    slice.pollTimer = this.clock.setTimeout(() => {
      slice.pollTimer = null;
      if (this.disposed || !this.connected || slice.refCount <= 0) return;
      void this.fetchRunLog(slice, "next");
    }, delay);
  }

  private async fetchRunLog(
    run: RunKey,
    direction: "next" | "older",
  ): Promise<Result<{ loaded: number; beginning: boolean; detached: boolean }>> {
    if (this.disposed) return { ok: false, status: 499, error: "hub disposed" };
    if (!this.connected) return { ok: false, status: 503, error: "disconnected" };
    const slice = this.ensureRunLogSlice(run);
    if (slice.inFlight) {
      if (direction === "older" && !slice.loadingMore) {
        // Asked for during a poll of a live log: next, not lost.
        await slice.inFlight.promise;
        return this.fetchRunLog(run, direction);
      }
      return { ok: true, value: { loaded: 0, beginning: slice.beginning, detached: slice.detached } };
    }
    if (direction === "next" && slice.page && (slice.finished || slice.detached || slice.stopped)) {
      return { ok: true, value: { loaded: 0, beginning: slice.beginning, detached: slice.detached } };
    }
    if (direction === "older" && (!slice.page || slice.beginning)) {
      return { ok: true, value: { loaded: 0, beginning: true, detached: slice.detached } };
    }
    if (!this.transport.getRunLog) {
      slice.status = "error";
      slice.error = "Transport does not support run.log";
      slice.stopped = true;
      slice.rev++;
      this.notifyRunLog(slice);
      return { ok: false, status: 501, error: slice.error };
    }

    this.clearRunLogTimer(slice);
    const q: RunLogQuery = {};
    if (slice.page) {
      if (direction === "older") q.before = slice.page.start;
      else q.after = slice.page.end;
      q.generation = slice.page.generation;
    }

    if (direction === "older") {
      slice.loadingMore = true;
    } else if (slice.status === "idle") {
      slice.status = "loading";
    }
    // A poll of an open log says nothing until its answer changes something.
    if (direction === "older" || slice.status === "loading") {
      slice.rev++;
      this.notifyRunLog(slice);
    }

    const controller = new AbortController();
    const epoch = this.epoch;
    let out: Result<{ loaded: number; beginning: boolean; detached: boolean }> = {
      ok: true,
      value: { loaded: 0, beginning: slice.beginning, detached: slice.detached },
    };

    const promise = (async () => {
      try {
        const res = await this.transport.getRunLog!(keyOf(slice), q, controller.signal);
        if (this.disposed || this.epoch !== epoch || controller.signal.aborted) {
          out = { ok: false, status: 499, error: "aborted" };
          return;
        }
        if (!res.ok) {
          const transient = res.status === 408 || res.status === 429 || res.status >= 500 || res.status === 0;
          if (!transient) {
            slice.stopped = true;
            slice.status = "error";
            slice.errorStatus = res.status;
            slice.error =
              res.status === 404 && res.error.startsWith("no route for ")
                ? "API does not support run logs. Upgrade the axe server, then Retry."
                : res.status === 404
                  ? "Run not found. Check the run ID and API address, then Retry."
                  : res.status === 401 || res.status === 403
                    ? `Access denied (HTTP ${res.status}): ${res.error || "insufficient permissions"}`
                    : `Log request failed (HTTP ${res.status}): ${res.error || "request failed"}`;
            slice.rev++;
            this.notifyRunLog(slice);
            out = { ok: false, status: res.status, error: slice.error };
            return;
          }
          slice.failures++;
          slice.stopped = slice.failures > 3;
          slice.status = slice.page ? "ready" : "error";
          slice.errorStatus = res.status;
          slice.error = slice.stopped
            ? `Connection failed after 3 retries (${res.error || `HTTP ${res.status}`}). Retry when connected.`
            : `Connection interrupted (${res.error || `HTTP ${res.status}`}). Retrying ${slice.failures}/3…`;
          slice.rev++;
          this.notifyRunLog(slice);
          out = { ok: false, status: res.status, error: slice.error };
          return;
        }

        const reply: RunLogReply = res.value;
        const wasLive = slice.run !== null && !slice.run.ended_at;
        const before = this.runLogState(slice);
        slice.failures = 0;
        slice.error = null;
        slice.errorStatus = null;
        slice.run = reply.run;
        slice.status = "ready";

        if (!reply.page) {
          slice.pruned = !!reply.pruned;
          slice.unavailable = reply.unavailable || "Log unavailable";
          // A run that just started may have no log on its node yet.
          slice.retryable = !!reply.retryable || (!reply.pruned && !reply.run.ended_at);
          slice.stopped = !slice.retryable;
          if (this.runLogState(slice) !== before) {
            slice.rev++;
            this.notifyRunLog(slice);
          }
          out = { ok: true, value: { loaded: 0, beginning: slice.beginning, detached: slice.detached } };
          return;
        }

        const p =
          direction === "next" ? { ...reply.page, lines: timeNewLines(reply.page.lines, reply.run, slice.page !== null, this.clock.now()) } : reply.page;
        slice.pruned = false;
        slice.unavailable = null;
        slice.retryable = false;

        // If generation rotated (file replaced), reset the window to the new page.
        const generationChanged = slice.page !== null && slice.page.generation !== p.generation;
        const baseLines = generationChanged ? [] : slice.lines;
        const combined = !p.lines.length
          ? baseLines
          : direction === "older"
            ? [...p.lines, ...baseLines]
            : [...baseLines, ...p.lines];

        const start = generationChanged || direction === "older" ? p.start : (slice.page?.start ?? p.start);
        const end = generationChanged || direction === "next" ? p.end : (slice.page?.end ?? p.end);
        if (direction === "older" && overRunLogCap(combined)) {
          // Move to the older window, which no longer reaches the log's end.
          slice.lines = p.lines;
          slice.page = p;
          slice.detached = true;
        } else {
          // Following drops the oldest lines past the cap; "older" reads them again.
          slice.lines = direction === "next" ? trimRunLog(combined) : combined;
          slice.page = { ...p, start: slice.lines.length < combined.length ? slice.lines[0]!.start : start, end };
        }

        const activePage = slice.page;
        slice.finished = (reply.log_complete ?? !!reply.run.ended_at) && (activePage ? activePage.end >= p.size : true);
        slice.beginning = activePage ? activePage.start === 0 : true;
        if (p.lines.length || generationChanged || this.runLogState(slice) !== before) {
          slice.rev++;
          this.notifyRunLog(slice);
        }

        // When a live run finishes, refresh its metadata so usage/cost/outcome appear.
        if (wasLive && reply.run.ended_at) {
          const metaKey = canvasKey({ kind: "run.meta", ...keyOf(slice) });
          const metaSlice = this.canvasViews.get(metaKey);
          if (metaSlice && metaSlice.refCount > 0) {
            void this.fetchCanvasView({ kind: "run.meta", ...keyOf(slice) }, true);
          } else if (metaSlice) {
            this.markStale(metaSlice);
          }
        }

        out = { ok: true, value: { loaded: p.lines.length, beginning: slice.beginning, detached: slice.detached } };
      } catch (err) {
        if (this.disposed || this.epoch !== epoch || controller.signal.aborted) {
          out = { ok: false, status: 499, error: "aborted" };
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        slice.failures++;
        slice.stopped = slice.failures > 3;
        slice.status = slice.page ? "ready" : "error";
        slice.errorStatus = 0;
        slice.error = slice.stopped
          ? `Connection failed after 3 retries (${msg}). Retry when connected.`
          : `Connection interrupted (${msg}). Retrying ${slice.failures}/3…`;
        slice.rev++;
        this.notifyRunLog(slice);
        out = { ok: false, status: 0, error: slice.error };
      } finally {
        if (slice.inFlight?.controller === controller) {
          slice.inFlight = null;
        }
        if (direction === "older" && slice.loadingMore) {
          slice.loadingMore = false;
          slice.rev++;
          this.notifyRunLog(slice);
        }
        if (!this.disposed && this.epoch === epoch && slice.refCount > 0 && !slice.finished && !slice.stopped && !slice.detached) {
          this.scheduleRunLogPoll(slice);
        }
      }
    })();

    slice.inFlight = { controller, promise, epoch, startSeq: this.liveSeq };
    await promise;
    return out;
  }

  private async loadOlderRunLog(run: RunKey): Promise<Result<{ loaded: number; beginning: boolean; detached: boolean }>> {
    return this.fetchRunLog(run, "older");
  }

  private async resetRunLog(run: RunKey): Promise<Result<null>> {
    const slice = this.ensureRunLogSlice(run);
    this.clearRunLogTimer(slice);
    if (slice.inFlight) {
      slice.inFlight.controller.abort();
      slice.inFlight = null;
    }
    slice.lines = [];
    slice.page = null;
    slice.beginning = false;
    slice.detached = false;
    slice.finished = false;
    slice.loadingMore = false;
    slice.pruned = false;
    slice.unavailable = null;
    slice.retryable = false;
    slice.error = null;
    slice.errorStatus = null;
    slice.failures = 0;
    slice.stopped = false;
    slice.status = "loading";
    slice.rev++;
    this.notifyRunLog(slice);
    const res = await this.fetchRunLog(run, "next");
    return res.ok ? { ok: true, value: null } : res;
  }
}

function insertSortedUnique(sorted: number[], id: number): number[] {
  if (sorted.length === 0 || id > sorted[sorted.length - 1]!) {
    return [...sorted, id];
  }
  const out = sorted.slice();
  let lo = 0;
  let hi = out.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (out[mid]! < id) lo = mid + 1;
    else hi = mid;
  }
  if (out[lo] === id) return sorted;
  out.splice(lo, 0, id);
  return out;
}

/** A canvas slice's key: `tasks.list` variants that differ only in the
 * client-side search, sort or limit share one fetched list. */
function canvasKey(spec: CanvasResourceSpec): string {
  return spec.kind === "tasks.list" ? tasksListFetchKey(spec) : viewKey(spec);
}

function touchKey(scope: TouchScope | OneMessage): string {
  if (typeof scope === "string") return scope;
  if (scope.kind === "message") return `message:${scope.id}`;
  if (scope.kind === "chat.messages") return `chat.messages:${scope.chatId}`;
  if (scope.kind === "form.detail") return `form.detail:${scope.formId}`;
  if (scope.kind === "node.stt") return `node.stt:${scope.node}`;
  if (scope.kind === "search.resources") return resourceSearchKey(scope);
  if (scope.kind === "chat.threads") {
    return `chat.threads:${threadsKey(scope.parentChatId, scope.q ?? "", scope.archived ?? false, scope.limit ?? DEFAULT_SEARCH_LIMIT)}`;
  }
  if (scope.kind === "stats") return `stats:${scope.metric ?? "all"}`;
  if (scope.kind === "run.log") return viewKey(scope);
  if (isCanvasResourceSpec(scope)) return canvasKey(scope);
  return `chats.search:${scope.limit ?? DEFAULT_SEARCH_LIMIT}:${scope.chatKind ?? ""}:${scope.q.trim()}`;
}

function resourceSearchKey(spec: { q?: string; kinds?: SearchKind[]; scope?: string; limit?: number }): string {
  const kinds = spec.kinds && spec.kinds.length > 0 ? [...new Set(spec.kinds)].sort().join(",") : "all";
  return `search.resources:${kinds}:${spec.scope ?? ""}:${spec.limit ?? ""}:${(spec.q ?? "").trim()}`;
}

/** A transport reply with its value reshaped (a refusal passes through). */
/** A server without a pin list answers 404: null, which is no failure. */
const pinsFrom = (r: Result<PinList>): Result<Pin[] | null> => (r.ok ? { ok: true, value: r.value.pins } : r.status === 404 ? { ok: true, value: null } : r);

const inboxFrom = (r: Result<InboxList>): Result<InboxList | null> =>
  r.ok ? { ok: true, value: r.value } : r.status === 404 ? { ok: true, value: null } : r;

function applyOptimisticInboxRead(inbox: InboxList, body: InboxReadBody, nowIso: string): InboxList {
  let changed = false;
  const groups: InboxGroup[] = inbox.groups.map((g) => {
    const match = "all" in body ? body.all : g.group === body.group;
    if (!match || g.new <= 0) return g;
    const events = g.events.map((e) => (e.id <= body.upto && !e.read_at ? { ...e, read_at: nowIso } : e));
    const newestId = g.events[0]?.id ?? 0;
    const remaining = newestId <= body.upto ? 0 : events.filter((e) => !e.read_at).length;
    if (remaining === g.new && events.every((e, i) => e === g.events[i])) return g;
    changed = true;
    return { ...g, new: remaining, events };
  });
  if (!changed) return inbox;
  const count = groups.reduce((acc, g) => acc + (g.new > 0 ? 1 : 0), 0);
  return { ...inbox, count, groups };
}

function applyOptimisticInboxArchive(inbox: InboxList, body: InboxArchiveBody): InboxList {
  let changed = false;
  const groups: InboxGroup[] = [];
  for (const g of inbox.groups) {
    if (g.group !== body.group) {
      groups.push(g);
      continue;
    }
    changed = true;
    const newer = g.events.filter((e) => e.id > body.upto);
    if (newer.length > 0) {
      const remainingNew = newer.filter((e) => !e.read_at).length;
      groups.push({ ...g, new: remainingNew, events: newer, more: false });
    }
  }
  if (!changed) return inbox;
  const count = groups.reduce((acc, g) => acc + (g.new > 0 ? 1 : 0), 0);
  return { ...inbox, count, groups };
}

function applyOptimisticInboxRemoveGroup(list: InboxList, group: string): InboxList {
  const groups = list.groups.filter((g) => g.group !== group);
  if (groups.length === list.groups.length) return list;
  return { ...list, groups };
}

function applyOptimisticInboxUnarchive(inbox: InboxList, body: InboxArchived, cached: InboxGroup): InboxList {
  const unreadIds = new Set(body.read ?? []);
  const restoredEvents = cached.events.map((e) => ({
    ...e,
    archived_at: null,
    ...(unreadIds.has(e.id) ? { read_at: null } : {}),
  }));
  const restoredNew = unreadIds.size > 0 ? Math.max(unreadIds.size, restoredEvents.filter((e) => !e.read_at).length) : cached.new;
  const restored: InboxGroup = { ...cached, new: restoredNew, events: restoredEvents };
  const without = inbox.groups.filter((g) => g.group !== body.group);
  const combined = [...without, restored];
  // Keep New & waiting first (newest event id descending), then Earlier (newest event id descending).
  combined.sort((a, b) => {
    const aNew = a.new > 0 || a.waiting ? 0 : 1;
    const bNew = b.new > 0 || b.waiting ? 0 : 1;
    if (aNew !== bNew) return aNew - bNew;
    return (b.events[0]?.id ?? 0) - (a.events[0]?.id ?? 0);
  });
  const count = combined.reduce((acc, g) => acc + (g.new > 0 ? 1 : 0), 0);
  return { ...inbox, count, groups: combined };
}

function applyOptimisticInboxUnread(inbox: InboxList, group: string): InboxList {
  let changed = false;
  const groups = inbox.groups.map((g) => {
    if (g.group !== group) return g;
    const first = g.events[0];
    if (!first) return g;
    if (g.new > 0 && !first.read_at) return g;
    changed = true;
    const events = [{ ...first, read_at: null }, ...g.events.slice(1)];
    return { ...g, new: Math.max(1, g.new), events };
  });
  if (!changed) return inbox;
  const count = groups.reduce((acc, g) => acc + (g.new > 0 ? 1 : 0), 0);
  return { ...inbox, count, groups };
}

async function mapOk<T, U>(call: Promise<Result<T>>, f: (v: T) => U): Promise<Result<U>> {
  const r = await call;
  return r.ok ? { ok: true, value: f(r.value) } : r;
}

function chatIdFromContext(context: string): number | null {
  if (!context.startsWith("axe_chat:")) return null;
  const n = Number(context.slice("axe_chat:".length));
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a == null || b == null) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}
