/**
 * Core types for `@axe-os/data-hub`: transport interface, incoming live events,
 * bounded view specifications, snapshots, incremental diffs, and typed actions.
 * Zero React or Electron dependencies.
 */
import type { ManageAction, ManageResult, ManageType } from "./manage";
import type { HubStore } from "./store";
import type {
  Ask,
  BotRun,
  Goal,
  InboxArchiveBody,
  InboxArchived,
  InboxEvents,
  InboxGroup,
  InboxList,
  InboxReadBody,
  InboxReadResult,
  InboxUnarchiveResult,
  InboxUnreadBody,
  InboxUnreadResult,
  NodeSeries,
  RoutineRun,
  RoutineSummary,
  Service,
  ServiceLog,
  ServiceSummary,
  Attachment,
  BlobMeta,
  BotSummary,
  BotView,
  Chat,
  ChatEditBody,
  ChatFound,
  ChatMessage,
  ChatPage,
  ChatQuery,
  ChatSearchKind,
  DocBody,
  DocCommentList,
  DocEntry,
  DocVersion,
  FormState,
  FormSubmitted,
  MessageEditBody,
  NewBot,
  NodeDetail,
  NodeLogs,
  NodeSummary,
  Pin,
  PinAddBody,
  PinList,
  PinSetBody,
  ResolvedRef,
  Result,
  Rule,
  RunLogLine,
  RunLogQuery,
  RunLogReply,
  RunMeta,
  RuntimesView,
  SearchFacet,
  SearchItem,
  SearchKind,
  SearchQuery,
  SearchResponse,
  StatsData,
  StatsQuery,
  SttView,
  Task,
  TaskEvent,
  TaskRun,
  TaskSummary,
  ThreadStartResult,
  Tunnel,
  TunnelDetail,
  WebLogin,
} from "@axe-os/api-types";

export type HubClock = {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
};

export type SyncPhase = "live" | "updating" | "offline" | "blocked";
export type SyncReason = "signed_out" | "update_app" | "update_server";

export type SyncState = {
  phase: SyncPhase;
  /** When what you see was last true (ms since epoch), or null if never loaded. */
  updatedAt: number | null;
  /** Unsent messages waiting to send. */
  waiting: number;
  /** Timestamp (ms since epoch) of the next scheduled reconnect attempt, or null. */
  nextTryAt: number | null;
  /** Why the connection is blocked (only when `phase === "blocked"`). */
  reason?: SyncReason;
};

export type LinkStatus =
  | "connecting"
  | "connected"
  | "reconnecting"
  | "offline"
  | "unauthorized"
  | "client_too_old"
  | "server_too_old"
  | "use_stable";

export type LinkState = {
  status: LinkStatus;
  host: string;
  principal: string;
  detail?: string;
  nextTryAt?: number | null;
  keyless?: boolean;
};

/** The server connection that `AxeDataHub` owns when passed via `HubOptions.link`. */
export type HubLink = AxeTransport & {
  readonly state: LinkState;
  onState(cb: (s: LinkState) => void): () => void;
  onEvent(cb: (e: { type: string; [k: string]: unknown }) => void): () => void;
  start(): void | Promise<void>;
  stop(): void;
  pause(): void;
  wake(): void;
  retry(): void | Promise<void>;
  networkChanged(): void;
};

/** Common freshness metadata on every view snapshot. */
export type ViewFreshness = {
  /** When this view's data was last updated from the server (ms since epoch), or null if never loaded. */
  updatedAt?: number | null;
  /** True when the view has data that may be out of date (offline or last refresh failed). */
  stale?: boolean;
};

/** Injected transport that talks to the axe server (ClientBridge in Main, fetch in Web). */
export type AxeTransport = {
  listChats(signal?: AbortSignal, archived?: boolean): Promise<Result<Chat[]>>;
  pageChats(q: ChatQuery, signal?: AbortSignal): Promise<Result<ChatPage>>;
  listMessages(chatId: number, q: { after?: number; before?: number; limit?: number }, signal?: AbortSignal): Promise<Result<ChatMessage[]>>;
  /** The messages that show `q`, newest first (`CAP.chatFind`). */
  findMessages?(chatId: number, q: { q: string; before?: number }): Promise<Result<ChatFound>>;
  resolveRefs(refs: string[], signal?: AbortSignal): Promise<Result<ResolvedRef[]>>;
  searchResources?(q: SearchQuery, signal?: AbortSignal): Promise<Result<SearchResponse>>;
  sendMessage(m: { chatId: number; text: string; refs?: string[]; attachments: Attachment[]; idempotencyKey: string; replyTo?: number }): Promise<Result<ChatMessage>>;
  editMessage(chatId: number, msgId: number, body: MessageEditBody): Promise<Result<ChatMessage>>;
  pressButton(chatId: number, msgId: number, data: string, idempotencyKey: string): Promise<Result<ChatMessage>>;
  openThread(chatId: number, msgId: number): Promise<Result<Chat>>;
  startThread?(m: {
    chatId: number;
    text: string;
    refs?: string[];
    attachments: Attachment[];
    idempotencyKey: string;
    replyTo?: number;
    title?: string;
  }): Promise<Result<ThreadStartResult>>;
  /** Stops the live runs of this chat's own context, no others; `stopped`: there was one. */
  stopRun?(chatId: number): Promise<Result<{ stopped: boolean }>>;
  updateChat?(chatId: number, body: ChatEditBody): Promise<Result<Chat>>;
  pairChat(bot: string): Promise<Result<Chat>>;
  markRead(chatId: number, seq: number): Promise<Result<null>>;
  listBots?(signal?: AbortSignal): Promise<Result<BotSummary[]>>;
  createBot?(b: NewBot): Promise<Result<BotSummary>>;
  renameBot?(bot: string, to: string): Promise<Result<BotSummary>>;
  listNodes?(signal?: AbortSignal): Promise<Result<NodeSummary[]>>;
  /** One bot and its channels. */
  getBot?(name: string, signal?: AbortSignal): Promise<Result<BotView>>;
  getNode?(name: string, signal?: AbortSignal): Promise<Result<NodeDetail>>;
  /** The end of a connected node's own log, its last `lines` lines. */
  getNodeLogs?(name: string, lines?: number, signal?: AbortSignal): Promise<Result<NodeLogs>>;
  /** The selection rules in the order they win. */
  listRules?(signal?: AbortSignal): Promise<Result<Rule[]>>;
  /** Sends one management write (`manage.ts`). */
  manage?<A extends ManageAction>(a: A): Promise<Result<ManageResult<A["type"]>>>;
  /** `GET /api/runtimes`: a node's runtimes, the default node's without one. */
  getRuntimes?(q?: RuntimesQuery, signal?: AbortSignal): Promise<Result<RuntimesView>>;
  /** `node`: the node it changes; a server with several connected refuses a change that names none. */
  addRuntime?(harness: string, node?: string): Promise<Result<{ runtime: string }>>;
  installRuntime?(harness: string, node?: string): Promise<Result<unknown>>;
  loginRuntime?(name: string, opts: { method: string; provider?: string }, node?: string): Promise<Result<WebLogin>>;
  getForm?(id: string, signal?: AbortSignal): Promise<Result<FormState>>;
  submitForm?(id: string, sealed: string): Promise<Result<FormSubmitted>>;
  getNodeStt?(node: string, signal?: AbortSignal): Promise<Result<SttView>>;
  setNodeStt?(node: string, model: string | null): Promise<Result<SttView>>;
  installNodeStt?(node: string, model: string): Promise<Result<null>>;
  cancelNodeStt?(node: string, model: string): Promise<Result<null>>;
  removeNodeStt?(node: string, model: string): Promise<Result<null>>;
  getDoc?(path: string, version?: string, signal?: AbortSignal): Promise<Result<DocBody>>;
  getDocLog?(path: string, signal?: AbortSignal): Promise<Result<DocVersion[]>>;
  listDocs?(prefix: string, signal?: AbortSignal): Promise<Result<DocEntry[]>>;
  getDocComments?(path: string, version?: string, signal?: AbortSignal): Promise<Result<DocCommentList>>;
  getBlobMeta?(sha256: string, signal?: AbortSignal): Promise<Result<BlobMeta>>;
  getTask?(taskId: number, signal?: AbortSignal): Promise<Result<Task>>;
  getTaskEvents?(taskId: number, signal?: AbortSignal): Promise<Result<TaskEvent[]>>;
  listTaskRuns?(taskId: number, signal?: AbortSignal): Promise<Result<TaskRun[]>>;
  /** `GET /api/runs/<id>/log`, or `/api/bot-runs/<id>/log` for a bot run. */
  getRunLog?(run: RunKey, q?: RunLogQuery, signal?: AbortSignal): Promise<Result<RunLogReply>>;
  /** `GET /api/runs/<id>/meta`, or `/api/bot-runs/<id>/meta` for a bot run. */
  getRunMeta?(run: RunKey, signal?: AbortSignal): Promise<Result<RunMeta>>;
  listTasks?(opts?: TasksListQuery, signal?: AbortSignal): Promise<Result<TaskSummary[]>>;
  /** `GET /api/runs`: task runs, newest first. */
  listRuns?(q?: RunsQuery, signal?: AbortSignal): Promise<Result<TaskRun[]>>;
  /** `GET /api/bot-runs`: bot runs, newest first. */
  listBotRuns?(q?: RunsQuery, signal?: AbortSignal): Promise<Result<BotRun[]>>;
  /** `GET /api/asks`: escalations and cards that asked the owner something. */
  listAsks?(q?: AsksQuery, signal?: AbortSignal): Promise<Result<Ask[]>>;
  /** `GET /api/services`: every service with its last reported status. */
  listServices?(q?: ServicesQuery, signal?: AbortSignal): Promise<Result<Service[]>>;
  /** `GET /api/services/<name>/logs`: the tail of a service's log from its node. */
  getServiceLog?(name: string, lines?: number, signal?: AbortSignal): Promise<Result<ServiceLog>>;
  /** `GET /api/node/metrics`: a node's CPU, memory, disk and run samples. */
  getNodeMetrics?(q?: NodeMetricsQuery, signal?: AbortSignal): Promise<Result<NodeSeries>>;
  /** `GET /api/goals`: goals with their bots and this week's budget. */
  listGoals?(q?: GoalsQuery, signal?: AbortSignal): Promise<Result<Goal[]>>;
  /** `GET /api/routines`: every routine with its schedule and next firing. */
  listRoutines?(q?: RoutinesQuery, signal?: AbortSignal): Promise<Result<unknown[]>>;
  /** `GET /api/routines/:id/tasks`: a routine's recent firings (newest first). */
  listRoutineTasks?(routineId: number, signal?: AbortSignal): Promise<Result<unknown[]>>;
  listTunnels?(signal?: AbortSignal): Promise<Result<Tunnel[]>>;
  getTunnel?(tunnelId: string, signal?: AbortSignal): Promise<Result<TunnelDetail>>;
  /** The pinned widgets and docs; a server without a pin list answers 404. */
  listPins?(signal?: AbortSignal): Promise<Result<PinList>>;
  addPin?(body: PinAddBody): Promise<Result<PinList>>;
  setPin?(item: string, body: PinSetBody): Promise<Result<PinList>>;
  removePin?(item: string): Promise<Result<PinList>>;
  /** The owner's Inbox (`GET /api/inbox`); a server without one answers 404. */
  listInbox?(opts?: { before?: number; archived?: boolean }, signal?: AbortSignal): Promise<Result<InboxList>>;
  /** One page of older events for an Inbox group (`GET /api/inbox/events`). */
  listInboxEvents?(group: string, opts?: { before?: number; archived?: boolean }, signal?: AbortSignal): Promise<Result<InboxEvents>>;
  /** Marks one Inbox group, or all, read up to an event (`POST /api/inbox/read`). */
  readInbox?(body: InboxReadBody): Promise<Result<InboxReadResult>>;
  /** Archives one Inbox group up to an event (`POST /api/inbox/archive`). */
  archiveInbox?(body: InboxArchiveBody): Promise<Result<InboxArchived>>;
  /** Brings an archived Inbox group back, or undoes an archive (`POST /api/inbox/unarchive`). */
  unarchiveInbox?(body: InboxArchived): Promise<Result<InboxUnarchiveResult>>;
  /** Marks one Inbox group unread (`POST /api/inbox/unread`). */
  unreadInbox?(body: InboxUnreadBody): Promise<Result<InboxUnreadResult>>;
  getStats?(metric: "cost" | "history" | "attention" | "flow", q?: StatsQuery, signal?: AbortSignal): Promise<Result<StatsData>>;
};

type Tagged = { chat_id: number; parent_chat_id?: number; root_message_id?: number };

/** Live events fed into the hub from the chat WebSocket (structurally compatible with Desktop's BridgeEvent). */
export type HubEvent =
  | (Tagged & { type: "message" | "message_updated" | "message_deleted"; message: ChatMessage })
  | (Tagged & { type: "chat_changed"; chat: Chat })
  | (Tagged & { type: "chat_removed" })
  | (Tagged & { type: "thread_created"; root_message_id: number; thread: Chat })
  | (Tagged & { type: "read_cursor_updated"; principal: string; seq: number })
  | (Tagged & { type: "context_state_changed"; bot: string; context: string })
  | { type: "topics_changed"; seq: number; topics: string[] }
  /** `gap`: messages said before it are not told: the connection had no place to go on from. */
  | { type: "resync"; gap?: boolean; messageAt?: number }
  /** Incremental catch-up metadata from a server supporting `chat_ws_sync`. */
  | {
      type: "sync_hello";
      bootId: string;
      seq: number;
      topicSeqs: Record<string, number>;
      missedOverflow: boolean;
      resumed: boolean;
      gap: boolean;
      last: number;
    };

/** Which list of runs an id is from: task runs and bot runs are numbered separately. */
export type RunSource = "task" | "bot";

/** One run. An id alone does not name it. */
export type RunKey = { source: RunSource; runId: number };

/** Bounded view specifications that renderers (or Main consumers) subscribe to. */
export type ViewSpec =
  | { kind: "chats.summary"; /** Also load archived conversations into the shared list. */ archived?: boolean }
  | { kind: "chats.search"; q: string; chatKind?: ChatSearchKind; limit: number }
  | { kind: "chat.threads"; parentChatId: number; q?: string; archived?: boolean; limit: number }
  | { kind: "search.resources"; q: string; kinds?: SearchKind[]; scope?: string; limit?: number }
  | { kind: "chat.messages"; chatId: number; limit: number }
  | { kind: "refs.batch"; refs: string[] }
  | { kind: "bots.list" }
  | { kind: "bot.detail"; bot: string }
  | { kind: "nodes.list" }
  | { kind: "node.detail"; node: string }
  | {
      kind: "node.logs";
      node: string;
      /** The last this many lines (the server's default is 200). */
      lines?: number;
    }
  | { kind: "rules.list" }
  | {
      kind: "runtimes.list";
      /** A node id; omitted: the server's default node. */
      node?: string;
    }
  | { kind: "form.detail"; formId: string }
  | { kind: "node.stt"; node: string }
  | { kind: "doc.detail"; path: string; version?: string }
  | { kind: "doc.log"; path: string }
  | { kind: "doc.comments"; path: string; version?: string }
  | { kind: "docs.list"; prefix: string }
  | { kind: "blob.meta"; sha256: string }
  | { kind: "task.detail"; taskId: number }
  | { kind: "task.events"; taskId: number }
  | { kind: "task.runs"; taskId: number }
  | ({ kind: "run.log" } & RunKey)
  | ({ kind: "run.meta" } & RunKey)
  | {
      kind: "tasks.list";
      /** One task state, or `active` (every state but done). Omitted: every task. */
      state?: string;
      owner?: string;
      label?: string;
      /** A node id or `node:<id>`, matched against the pinned, else requested, node. */
      node?: string;
      repo?: string;
      /** Free-text search over `#id`, title, owner, labels and repos (client-side, no refetch). */
      q?: string;
      /** Newest first by `updated` (default), `created` or `id` (client-side). */
      sort?: TasksListSort;
      /** At most this many rows (client-side); `total` counts every match. */
      limit?: number;
    }
  | {
      kind: "runs.list";
      /** `task` or `bot` runs only. Omitted: both, merged newest first. */
      source?: "task" | "bot";
      /** Only this bot's runs. */
      bot?: string;
      /** Only the bot runs of this context (`axe_chat:12`): one chat's. */
      context?: string;
      /** Only runs still going. */
      live?: boolean;
      /** At most this many rows from each source and in the merged list (default 100). */
      limit?: number;
    }
  | {
      kind: "asks.list";
      /** Window start (`7d`, an RFC 3339 time); the server's default is 7 days. */
      since?: string;
      /** Only asks with no retro rating yet. */
      unrated?: boolean;
      bot?: string;
      label?: string;
    }
  | { kind: "services.list"; owner?: string; label?: string }
  | {
      kind: "service.logs";
      name: string;
      /** The last this many lines (1 to 2000; the server's default is 100). */
      lines?: number;
    }
  | {
      kind: "node.metrics";
      /** A node id; omitted: the server's primary node. */
      node?: string;
      /** `1h` (default), `6h`, `24h`, `7d`, `14d` or `30d`. */
      range?: NodeMetricsRange;
    }
  | { kind: "goals.list"; state?: string; bot?: string; label?: string }
  | { kind: "routines.list"; owner?: string; label?: string }
  | { kind: "routine.tasks"; routineId: number }
  | { kind: "tunnels.list" }
  | { kind: "pins.list" }
  | { kind: "inbox.list"; archived?: boolean }
  | { kind: "tunnels.detail"; tunnelId: string }
  | {
      kind: "stats.cost";
      since?: string;
      until?: string;
      breakdown?: string;
      /** Adds `series` with one bucket per this many days. */
      stepDays?: number;
    }
  | { kind: "stats.history"; since?: string; until?: string }
  | {
      kind: "stats.attention";
      since?: string;
      until?: string;
      bot?: string;
      /** Adds `series` with one bucket per this many days. */
      stepDays?: number;
      /** IANA zone of the buckets and the heatmap. */
      tz?: string;
      /** Adds `heatmap` (`days`, `owner[d][24]`, `runs[d][24]`) over this many local days. */
      heatmapDays?: number;
    }
  | { kind: "stats.flow"; since?: string; until?: string };

export type ViewStatus = "idle" | "loading" | "ready" | "error";

export type ChatsSummarySnapshot = ViewFreshness & {
  kind: "chats.summary";
  status: ViewStatus;
  chats: Chat[];
  error: string | null;
};

export type ChatsSearchSnapshot = ViewFreshness & {
  kind: "chats.search";
  q: string;
  chatKind: ChatSearchKind | null;
  status: ViewStatus;
  chats: Chat[];
  next: string | null;
  loadingMore: boolean;
  error: string | null;
};

export type ChatThreadsSnapshot = ViewFreshness & {
  kind: "chat.threads";
  parentChatId: number;
  q: string;
  archived: boolean;
  status: ViewStatus;
  chats: Chat[];
  next: string | null;
  loadingMore: boolean;
  error: string | null;
};

export type ChatMessagesSnapshot = ViewFreshness & {
  kind: "chat.messages";
  chatId: number;
  status: ViewStatus;
  messages: ChatMessage[];
  hasMore: boolean;
  loadingOlder: boolean;
  error: string | null;
};

export type RefsBatchSnapshot = ViewFreshness & {
  kind: "refs.batch";
  status: ViewStatus;
  /** `undefined` = still loading; `null` = lookup failed; `ResolvedRef` = resolved (found or not found). */
  refs: Record<string, ResolvedRef | null | undefined>;
  error: string | null;
};

export type BotsListSnapshot = ViewFreshness & {
  kind: "bots.list";
  status: ViewStatus;
  bots: BotSummary[];
  error: string | null;
  /** The server refused it: this key may not read the bots. */
  refused?: boolean;
};

export type NodesListSnapshot = ViewFreshness & {
  kind: "nodes.list";
  status: ViewStatus;
  nodes: NodeSummary[];
  error: string | null;
};

export type RuntimesListSnapshot = ViewFreshness & {
  kind: "runtimes.list";
  node?: string;
  status: ViewStatus;
  view: RuntimesView | null;
  error: string | null;
};

export type FormDetailSnapshot = ViewFreshness & {
  kind: "form.detail";
  formId: string;
  status: ViewStatus;
  /** `undefined` = not yet loaded; `null` = server returned 404 (forgotten); `FormSubmitted` = current server state. */
  form: FormState | undefined;
  error: string | null;
};

export type BotDetailSnapshot = ViewFreshness & {
  kind: "bot.detail";
  bot: string;
  status: ViewStatus;
  detail: BotView | null;
  error: string | null;
};

export type NodeDetailSnapshot = ViewFreshness & {
  kind: "node.detail";
  node: string;
  status: ViewStatus;
  detail: NodeDetail | null;
  error: string | null;
};

export type NodeLogsSnapshot = ViewFreshness & {
  kind: "node.logs";
  node: string;
  lines?: number;
  status: ViewStatus;
  log: string[] | null;
  error: string | null;
};

export type RulesListSnapshot = ViewFreshness & {
  kind: "rules.list";
  status: ViewStatus;
  rules: Rule[];
  error: string | null;
};

export type NodeSttSnapshot = ViewFreshness & {
  kind: "node.stt";
  node: string;
  status: ViewStatus;
  stt: SttView | null;
  error: string | null;
};

export type SearchResourcesSnapshot = ViewFreshness & {
  kind: "search.resources";
  status: ViewStatus;
  q: string;
  items: SearchItem[];
  facets: Record<string, SearchFacet>;
  nextCursor: string | null;
  loadingMore: boolean;
  error: string | null;
};

export type DocDetailSnapshot = ViewFreshness & {
  kind: "doc.detail";
  path: string;
  version?: string;
  status: ViewStatus;
  doc: DocBody | null;
  error: string | null;
  /** The server says it is gone or not for this key to read; `doc` is what it was before. */
  refused?: boolean;
};

export type DocLogSnapshot = ViewFreshness & {
  kind: "doc.log";
  path: string;
  status: ViewStatus;
  versions: DocVersion[];
  error: string | null;
};

export type DocCommentsSnapshot = ViewFreshness & {
  kind: "doc.comments";
  path: string;
  version?: string;
  status: ViewStatus;
  comments: DocCommentList | null;
  error: string | null;
};

/** Docs under one path prefix (`GET /api/docs?prefix=`), refreshed on `Topic::Docs`. */
export type DocsListSnapshot = ViewFreshness & {
  kind: "docs.list";
  prefix: string;
  status: ViewStatus;
  docs: DocEntry[];
  error: string | null;
};

export type BlobMetaSnapshot = ViewFreshness & {
  kind: "blob.meta";
  sha256: string;
  status: ViewStatus;
  meta: BlobMeta | null;
  error: string | null;
};

export type TaskDetailSnapshot = ViewFreshness & {
  kind: "task.detail";
  taskId: number;
  status: ViewStatus;
  task: Task | null;
  error: string | null;
};

export type TaskEventsSnapshot = ViewFreshness & {
  kind: "task.events";
  taskId: number;
  status: ViewStatus;
  events: TaskEvent[];
  error: string | null;
};

export type TaskRunsSnapshot = ViewFreshness & {
  kind: "task.runs";
  taskId: number;
  status: ViewStatus;
  runs: TaskRun[];
  error: string | null;
};

export type RunMetaSnapshot = ViewFreshness & {
  kind: "run.meta";
  source: RunSource;
  runId: number;
  status: ViewStatus;
  meta: RunMeta | null;
  error: string | null;
};

export type RunLogSnapshot = ViewFreshness & {
  kind: "run.log";
  source: RunSource;
  runId: number;
  status: ViewStatus;
  /** A `TaskRun` or a `BotRun`, by `source`. */
  run: TaskRun | BotRun | null;
  lines: RunLogLine[];
  pageStart: number | null;
  pageEnd: number | null;
  pageSize: number;
  generation: string | null;
  beginning: boolean;
  /** The window was moved to older lines and no longer follows the end; `resetRunLog` goes back. */
  detached: boolean;
  finished: boolean;
  loadingMore: boolean;
  pruned: boolean;
  unavailable: string | null;
  retryable: boolean;
  error: string | null;
  /** The HTTP status behind `error` (0: no answer), null without one. */
  errorStatus: number | null;
};

/** `GET /api/runs` / `GET /api/bot-runs` query. */
export type RunsQuery = { live?: boolean; limit?: number; bot?: string; context?: string };

/** `GET /api/asks` query. */
export type AsksQuery = { since?: string; unrated?: boolean; bot?: string; label?: string };

/** One row of `runs.list`: a task run or a bot run, tagged by `source`. */
export type RunsListItem = (TaskRun & { source: "task" }) | (BotRun & { source: "bot" });

export type RunsListSnapshot = ViewFreshness & {
  kind: "runs.list";
  source?: "task" | "bot";
  bot?: string;
  context?: string;
  live?: boolean;
  limit?: number;
  status: ViewStatus;
  runs: RunsListItem[];
  error: string | null;
};

export type AsksListSnapshot = ViewFreshness & {
  errorStatus?: number;
  kind: "asks.list";
  since?: string;
  unrated?: boolean;
  bot?: string;
  label?: string;
  status: ViewStatus;
  asks: Ask[];
  error: string | null;
};

/** `GET /api/runtimes` query. */
export type RuntimesQuery = { node?: string };
/** `GET /api/services` filters. */
export type ServicesQuery = { owner?: string; label?: string };
/** The ranges `GET /api/node/metrics` takes (`node_metrics::RANGES`). */
export type NodeMetricsRange = "1h" | "6h" | "24h" | "7d" | "14d" | "30d";
/** `GET /api/node/metrics` query. */
export type NodeMetricsQuery = { node?: string; range?: NodeMetricsRange };
/** `GET /api/goals` filters. */
export type GoalsQuery = { state?: string; bot?: string; label?: string };
/** `GET /api/routines` filters. */
export type RoutinesQuery = { owner?: string; label?: string };

/** Services without their env, command or paths (`ServiceSummary`), by name. */
export type ServicesListSnapshot = ViewFreshness & {
  kind: "services.list";
  owner?: string;
  label?: string;
  status: ViewStatus;
  services: ServiceSummary[];
  error: string | null;
};

export type ServiceLogsSnapshot = ViewFreshness & {
  kind: "service.logs";
  name: string;
  lines?: number;
  status: ViewStatus;
  log: ServiceLog | null;
  error: string | null;
};

export type NodeMetricsSnapshot = ViewFreshness & {
  kind: "node.metrics";
  node?: string;
  range?: NodeMetricsRange;
  status: ViewStatus;
  series: NodeSeries | null;
  error: string | null;
};

export type GoalsListSnapshot = ViewFreshness & {
  errorStatus?: number;
  kind: "goals.list";
  state?: string;
  bot?: string;
  label?: string;
  status: ViewStatus;
  goals: Goal[];
  error: string | null;
};

/** Routines without their task spec or pre-check (`RoutineSummary`), newest first. */
export type RoutinesListSnapshot = ViewFreshness & {
  kind: "routines.list";
  owner?: string;
  label?: string;
  status: ViewStatus;
  routines: RoutineSummary[];
  error: string | null;
};

/** A routine's recent firings (`GET /api/routines/:id/tasks`), newest first. */
export type RoutineTasksSnapshot = ViewFreshness & {
  kind: "routine.tasks";
  routineId: number;
  status: ViewStatus;
  runs: RoutineRun[];
  error: string | null;
};

/** Server-side `tasks.list` filters (`GET /api/tasks`). */
export type TasksListQuery = { state?: string; owner?: string; label?: string; node?: string; repo?: string };

export type TasksListSort = "updated" | "created" | "id";

export type TasksListSnapshot = ViewFreshness & {
  errorStatus?: number;
  kind: "tasks.list";
  state?: string;
  owner?: string;
  label?: string;
  node?: string;
  repo?: string;
  q?: string;
  sort?: TasksListSort;
  limit?: number;
  status: ViewStatus;
  tasks: TaskSummary[];
  /** Matches before `limit`. */
  total: number;
  error: string | null;
};

export type TunnelsListSnapshot = ViewFreshness & {
  kind: "tunnels.list";
  status: ViewStatus;
  tunnels: Tunnel[];
  error: string | null;
};

export type TunnelsDetailSnapshot = ViewFreshness & {
  kind: "tunnels.detail";
  tunnelId: string;
  status: ViewStatus;
  tunnel: TunnelDetail | null;
  error: string | null;
};

/** The pinned widgets and docs, in order. */
export type PinsListSnapshot = ViewFreshness & {
  kind: "pins.list";
  status: ViewStatus;
  /** Null until the server answered, and once `ready` on a server without a pin list. */
  pins: Pin[] | null;
  error: string | null;
};

/** The owner's Inbox: new and waiting groups first, then earlier ones. */
export type InboxListSnapshot = ViewFreshness & {
  kind: "inbox.list";
  status: ViewStatus;
  /** Number of groups with news (what a badge shows). */
  count: number;
  /** Null until the server answered, and once `ready` on a server without `inbox`. */
  groups: InboxGroup[] | null;
  /** Cursor for the next page of earlier groups, or null. */
  next: number | null;
  error: string | null;
};

export type StatsCostSnapshot = ViewFreshness & {
  errorStatus?: number;
  kind: "stats.cost";
  since?: string;
  until?: string;
  breakdown?: string;
  stepDays?: number;
  status: ViewStatus;
  data: StatsData | null;
  error: string | null;
};

export type StatsHistorySnapshot = ViewFreshness & {
  kind: "stats.history";
  since?: string;
  until?: string;
  status: ViewStatus;
  data: StatsData | null;
  error: string | null;
};

export type StatsAttentionSnapshot = ViewFreshness & {
  kind: "stats.attention";
  since?: string;
  until?: string;
  bot?: string;
  stepDays?: number;
  tz?: string;
  heatmapDays?: number;
  status: ViewStatus;
  data: StatsData | null;
  error: string | null;
};

export type StatsFlowSnapshot = ViewFreshness & {
  kind: "stats.flow";
  since?: string;
  until?: string;
  status: ViewStatus;
  data: StatsData | null;
  error: string | null;
};

export type ViewSnapshot =
  | ChatsSummarySnapshot
  | ChatsSearchSnapshot
  | ChatThreadsSnapshot
  | SearchResourcesSnapshot
  | ChatMessagesSnapshot
  | RefsBatchSnapshot
  | BotsListSnapshot
  | NodesListSnapshot
  | RuntimesListSnapshot
  | FormDetailSnapshot
  | NodeSttSnapshot
  | BotDetailSnapshot
  | NodeDetailSnapshot
  | NodeLogsSnapshot
  | RulesListSnapshot
  | DocDetailSnapshot
  | DocLogSnapshot
  | DocCommentsSnapshot
  | DocsListSnapshot
  | BlobMetaSnapshot
  | TaskDetailSnapshot
  | TaskEventsSnapshot
  | TaskRunsSnapshot
  | RunLogSnapshot
  | RunMetaSnapshot
  | TasksListSnapshot
  | RunsListSnapshot
  | AsksListSnapshot
  | ServicesListSnapshot
  | ServiceLogsSnapshot
  | NodeMetricsSnapshot
  | GoalsListSnapshot
  | RoutinesListSnapshot
  | RoutineTasksSnapshot
  | TunnelsListSnapshot
  | TunnelsDetailSnapshot
  | PinsListSnapshot
  | InboxListSnapshot
  | StatsCostSnapshot
  | StatsHistorySnapshot
  | StatsAttentionSnapshot
  | StatsFlowSnapshot;

export type ViewSnapshotFor<S extends ViewSpec> =
  S extends { kind: "chats.summary" }
    ? ChatsSummarySnapshot
    : S extends { kind: "chats.search" }
      ? ChatsSearchSnapshot
      : S extends { kind: "chat.threads" }
        ? ChatThreadsSnapshot
        : S extends { kind: "search.resources" }
        ? SearchResourcesSnapshot
        : S extends { kind: "chat.messages" }
          ? ChatMessagesSnapshot
          : S extends { kind: "refs.batch" }
            ? RefsBatchSnapshot
            : S extends { kind: "bots.list" }
              ? BotsListSnapshot
              : S extends { kind: "nodes.list" }
                ? NodesListSnapshot
                : S extends { kind: "runtimes.list" }
                  ? RuntimesListSnapshot
                  : S extends { kind: "form.detail" }
                    ? FormDetailSnapshot
                    : S extends { kind: "node.stt" }
                      ? NodeSttSnapshot
                      : S extends { kind: "doc.detail" }
                        ? DocDetailSnapshot
                        : S extends { kind: "doc.log" }
                          ? DocLogSnapshot
                          : S extends { kind: "doc.comments" }
                            ? DocCommentsSnapshot
                            : S extends { kind: "docs.list" }
                            ? DocsListSnapshot
                            : S extends { kind: "blob.meta" }
                              ? BlobMetaSnapshot
                              : S extends { kind: "task.detail" }
                                ? TaskDetailSnapshot
                                : S extends { kind: "task.events" }
                                  ? TaskEventsSnapshot
                                  : S extends { kind: "task.runs" }
                                    ? TaskRunsSnapshot
                                    : S extends { kind: "run.log" }
                                      ? RunLogSnapshot
                                      : S extends { kind: "run.meta" }
                                        ? RunMetaSnapshot
                                        : S extends { kind: "tasks.list" }
                                    ? TasksListSnapshot
                                    : S extends { kind: "runs.list" }
                                      ? RunsListSnapshot
                                      : S extends { kind: "asks.list" }
                                        ? AsksListSnapshot
                                        : S extends { kind: "services.list" }
                                          ? ServicesListSnapshot
                                          : S extends { kind: "service.logs" }
                                            ? ServiceLogsSnapshot
                                            : S extends { kind: "node.metrics" }
                                              ? NodeMetricsSnapshot
                                              : S extends { kind: "goals.list" }
                                                ? GoalsListSnapshot
                                                : S extends { kind: "routines.list" }
                                                  ? RoutinesListSnapshot
                                                  : S extends { kind: "routine.tasks" }
                                                    ? RoutineTasksSnapshot
                                    : S extends { kind: "tunnels.list" }
                                      ? TunnelsListSnapshot
                                      : S extends { kind: "tunnels.detail" }
                                        ? TunnelsDetailSnapshot
                                        : S extends { kind: "stats.cost" }
                                          ? StatsCostSnapshot
                                          : S extends { kind: "stats.history" }
                                            ? StatsHistorySnapshot
                                            : S extends { kind: "stats.attention" }
                                              ? StatsAttentionSnapshot
                                              : S extends { kind: "stats.flow" }
                                                ? StatsFlowSnapshot
                                                : S extends { kind: "pins.list" }
                                                  ? PinsListSnapshot
                                                  : S extends { kind: "inbox.list" }
                                                    ? InboxListSnapshot
                                                    : S extends { kind: "bot.detail" }
                                                  ? BotDetailSnapshot
                                                  : S extends { kind: "node.detail" }
                                                  ? NodeDetailSnapshot
                                                  : S extends { kind: "node.logs" }
                                                  ? NodeLogsSnapshot
                                                  : S extends { kind: "rules.list" }
                                                  ? RulesListSnapshot
                                                  : never;

export type ChatsSummaryDiff = ViewFreshness & {
  kind: "chats.summary";
  status: ViewStatus;
  error: string | null;
  upsert: Chat[];
  remove: number[];
  order: number[];
};

export type ChatsSearchDiff = ViewFreshness & {
  kind: "chats.search";
  q: string;
  chatKind: ChatSearchKind | null;
  status: ViewStatus;
  next: string | null;
  loadingMore: boolean;
  error: string | null;
  upsert: Chat[];
  remove: number[];
  order: number[];
};

export type ChatThreadsDiff = ViewFreshness & {
  kind: "chat.threads";
  parentChatId: number;
  q: string;
  archived: boolean;
  status: ViewStatus;
  next: string | null;
  loadingMore: boolean;
  error: string | null;
  upsert: Chat[];
  remove: number[];
  order: number[];
};

export type ChatMessagesDiff = ViewFreshness & {
  kind: "chat.messages";
  chatId: number;
  status: ViewStatus;
  hasMore: boolean;
  loadingOlder: boolean;
  error: string | null;
  upsert: ChatMessage[];
  remove: number[];
};

export type RefsBatchDiff = ViewFreshness & {
  kind: "refs.batch";
  status: ViewStatus;
  error: string | null;
  upsert: Record<string, ResolvedRef | null | undefined>;
  remove: string[];
};

export type BotsListDiff = ViewFreshness & {
  kind: "bots.list";
  status: ViewStatus;
  error: string | null;
  /** The server refused it: this key may not read the bots. */
  refused?: boolean;
  upsert: BotSummary[];
  remove: string[];
  order: string[];
};

export type NodesListDiff = ViewFreshness & {
  kind: "nodes.list";
  status: ViewStatus;
  error: string | null;
  upsert: NodeSummary[];
  remove: string[];
  order: string[];
};

/** A run log's change: every other field, the lines gone from the front and the ones added at the end. */
export type RunLogDiff = Omit<RunLogSnapshot, "lines"> & { drop: number; append: RunLogLine[] };

export type ViewDiff =
  | ChatsSummaryDiff
  | ChatsSearchDiff
  | ChatThreadsDiff
  | ChatMessagesDiff
  | RefsBatchDiff
  | BotsListDiff
  | NodesListDiff
  | RunLogDiff;

export type ViewPatch =
  | { subId: string; prevRev: number; rev: number; kind: "snapshot"; data: ViewSnapshot }
  | { subId: string; prevRev: number; rev: number; kind: "diff"; data: ViewDiff };

export type TouchScope =
  | "subscribed"
  | "chats"
  | "refs"
  | "bots"
  | "nodes"
  | "runtimes"
  | "rules"
  | "docs"
  | "blobs"
  | "tasks"
  | "runs"
  | "asks"
  | "services"
  | "goals"
  | "routines"
  | "tunnels"
  | "pins"
  | "inbox"
  | "stats"
  | { kind: "chat.messages"; chatId: number }
  | { kind: "chats.search"; q: string; chatKind?: ChatSearchKind; limit?: number }
  | { kind: "chat.threads"; parentChatId: number; q?: string; archived?: boolean; limit?: number }
  | { kind: "search.resources"; q?: string; kinds?: SearchKind[]; scope?: string; limit?: number }
  | { kind: "form.detail"; formId: string }
  | { kind: "node.stt"; node: string }
  | { kind: "node.logs"; node: string; lines?: number }
  | { kind: "doc.detail"; path: string; version?: string }
  | { kind: "doc.log"; path: string }
  | { kind: "doc.comments"; path: string; version?: string }
  | { kind: "docs.list"; prefix: string }
  | { kind: "blob.meta"; sha256: string }
  | { kind: "task.detail"; taskId: number }
  | { kind: "task.events"; taskId: number }
  | { kind: "task.runs"; taskId: number }
  | ({ kind: "run.log" } & RunKey)
  | ({ kind: "run.meta" } & RunKey)
  | {
      kind: "tasks.list";
      /** One task state, or `active` (every state but done). Omitted: every task. */
      state?: string;
      owner?: string;
      label?: string;
      /** A node id or `node:<id>`, matched against the pinned, else requested, node. */
      node?: string;
      repo?: string;
      /** Free-text search over `#id`, title, owner, labels and repos (client-side, no refetch). */
      q?: string;
      /** Newest first by `updated` (default), `created` or `id` (client-side). */
      sort?: TasksListSort;
      /** At most this many rows (client-side); `total` counts every match. */
      limit?: number;
    }
  | {
      kind: "runs.list";
      /** `task` or `bot` runs only. Omitted: both, merged newest first. */
      source?: "task" | "bot";
      /** Only this bot's runs. */
      bot?: string;
      /** Only the bot runs of this context (`axe_chat:12`): one chat's. */
      context?: string;
      /** Only runs still going. */
      live?: boolean;
      /** At most this many rows from each source and in the merged list (default 100). */
      limit?: number;
    }
  | {
      kind: "asks.list";
      /** Window start (`7d`, an RFC 3339 time); the server's default is 7 days. */
      since?: string;
      /** Only asks with no retro rating yet. */
      unrated?: boolean;
      bot?: string;
      label?: string;
    }
  | { kind: "tunnels.detail"; tunnelId: string }
  | { kind: "stats"; metric?: "cost" | "history" | "attention" | "flow" };

export type HubAction =
  | { type: "sendMessage"; chatId: number; text: string; refs?: string[]; attachments: Attachment[]; idempotencyKey: string; replyTo?: number }
  | { type: "editMessage"; chatId: number; msgId: number; body: MessageEditBody }
  | { type: "pressButton"; chatId: number; msgId: number; data: string; idempotencyKey: string }
  | { type: "openThread"; chatId: number; msgId: number }
  | {
      type: "startThread";
      chatId: number;
      text: string;
      refs?: string[];
      attachments: Attachment[];
      idempotencyKey: string;
      replyTo?: number;
      title?: string;
    }
  | { type: "stopRun"; chatId: number }
  | { type: "updateChat"; chatId: number; body: ChatEditBody }
  | { type: "pairChat"; bot: string }
  | { type: "markRead"; chatId: number; seq: number }
  | { type: "loadOlderMessages"; chatId: number; limit?: number }
  | { type: "findMessages"; chatId: number; q: string; before?: number }
  | { type: "loadMessagesUntil"; chatId: number; targetId: number; limit?: number }
  | ({ type: "loadOlderRunLog" } & RunKey)
  | ({ type: "resetRunLog" } & RunKey)
  | { type: "loadMoreChats"; q: string; chatKind?: ChatSearchKind; limit?: number }
  | { type: "loadMoreThreads"; parentChatId: number; q?: string; archived?: boolean; limit?: number }
  | { type: "loadMoreResources"; q: string; kinds?: SearchKind[]; scope?: string; limit?: number }
  | { type: "createBot"; bot: NewBot }
  | { type: "renameBot"; bot: string; to: string }
  | { type: "addRuntime"; harness: string; node?: string }
  | { type: "installRuntime"; harness: string; node?: string }
  | { type: "loginRuntime"; name: string; method: string; provider?: string; node?: string }
  | { type: "submitForm"; formId: string; sealed: string }
  | { type: "setNodeStt"; node: string; model: string | null }
  | { type: "installNodeStt"; node: string; model: string }
  | { type: "cancelNodeStt"; node: string; model: string }
  | { type: "removeNodeStt"; node: string; model: string }
  | ({ type: "addPin" } & PinAddBody)
  | ({ type: "setPin"; item: string } & PinSetBody)
  | { type: "removePin"; item: string }
  | { type: "readInbox"; group?: string; all?: true; upto: number }
  | { type: "archiveInbox"; group: string; upto: number }
  | { type: "unarchiveInbox"; body: InboxArchived }
  | { type: "unreadInbox"; group: string }
  | { type: "listInboxEvents"; group: string; before?: number; archived?: boolean }
  | ManageAction;

export type HubActionResult<A extends HubAction = HubAction> =
  A extends { type: "sendMessage" }
    ? Result<ChatMessage>
    : A extends { type: "editMessage" }
      ? Result<ChatMessage>
      : A extends { type: "pressButton" }
        ? Result<ChatMessage>
        : A extends { type: "openThread" }
          ? Result<Chat>
          : A extends { type: "startThread" }
            ? Result<ThreadStartResult>
            : A extends { type: "stopRun" }
            ? Result<{ stopped: boolean }>
            : A extends { type: "updateChat" }
            ? Result<Chat>
            : A extends { type: "pairChat" }
            ? Result<Chat>
            : A extends { type: "markRead" }
              ? Result<null>
              : A extends { type: "findMessages" }
                ? Result<ChatFound>
              : A extends { type: "loadOlderMessages" }
                ? Result<{ loaded: number; hasMore: boolean }>
                : A extends { type: "loadMessagesUntil" }
                  ? Result<{ found: boolean }>
                  : A extends { type: "loadOlderRunLog" }
                    ? Result<{ loaded: number; beginning: boolean; detached: boolean }>
                    : A extends { type: "resetRunLog" }
                      ? Result<null>
                  : A extends { type: "loadMoreChats" | "loadMoreThreads" }
                    ? Result<{ loaded: number; next: string | null }>
                    : A extends { type: "loadMoreResources" }
                      ? Result<{ loaded: number; hasMore: boolean }>
                    : A extends { type: "createBot" | "renameBot" }
                      ? Result<BotSummary>
                      : A extends { type: "addRuntime" }
                        ? Result<{ runtime: string }>
                        : A extends { type: "installRuntime" }
                          ? Result<unknown>
                          : A extends { type: "loginRuntime" }
                            ? Result<WebLogin>
                            : A extends { type: "submitForm" }
                              ? Result<FormSubmitted>
                              : A extends { type: "setNodeStt" }
                                ? Result<SttView>
                                : A extends { type: "installNodeStt" | "cancelNodeStt" | "removeNodeStt" }
                                  ? Result<null>
                                  : A extends { type: "addPin" | "setPin" | "removePin" }
                                    ? Result<PinList>
                                    : A extends { type: "readInbox" }
                                      ? Result<InboxReadResult>
                                      : A extends { type: "archiveInbox" }
                                        ? Result<InboxArchived>
                                        : A extends { type: "unarchiveInbox" }
                                          ? Result<InboxUnarchiveResult>
                                          : A extends { type: "unreadInbox" }
                                            ? Result<InboxUnreadResult>
                                            : A extends { type: "listInboxEvents" }
                                              ? Result<InboxEvents>
                                              : A extends { type: infer K extends ManageType }
                                    ? Result<ManageResult<K>>
                                    : Result<unknown>;

export type HubOptions = {
  /** Transport for server requests; defaults to `link` when `link` is given. */
  transport?: AxeTransport;
  /** Server connection owned by the hub (state, events, foreground/background, network change). */
  link?: HubLink;
  /** Local device store (memory in tests, SQLite on phone/Desktop). */
  store?: HubStore | null;
  /** Close the socket while the app is in the background (true on phone, false on Desktop). */
  pauseInBackground?: boolean;
  /** Whether the current network is metered (cellular); defaults to true so mobile data never prefetches. */
  metered?: boolean;
  /** Optional platform callback to prefetch a file/blob (up to 5 MB) into the device cache on Wi-Fi. */
  prefetchFile?: (sha256: string, name: string, size: number | undefined, signal: AbortSignal) => Promise<void>;
  /** Idle delay in ms before starting Wi-Fi prefetch (default: 1500). */
  prefetchDelayMs?: number;
  clock?: HubClock;
  /** Whether the server connection is live initially (default: true). */
  connected?: boolean;
  /** Current principal (default: "owner"). */
  principal?: string;
  /** Freshness windows in ms per slice. */
  freshMs?: Partial<{
    chats: number;
    messages: number;
    refs: number;
    search: number;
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
  }>;
  /** Coalescing window in ms for burst `touch()` calls (default: 250). */
  coalesceMs?: number;
  /** The least time in ms between two reads of a view that topics cause (default: `TOPIC_PACE_MS`). */
  topicPaceMs?: number;
  /** How long unobserved slices linger before LRU eviction (default: 30_000). */
  lingerMs?: number;
  /** Max unobserved chat message lists to retain during linger (default: 20). */
  maxUnobservedChats?: number;
  /** Max unobserved search queries to retain during linger (default: 10). */
  maxUnobservedSearches?: number;
  /** Max unobserved refs to retain during linger (default: 500). */
  maxUnobservedRefs?: number;
  /** Max unobserved forms to retain during linger (default: 50). */
  maxUnobservedForms?: number;
  /** Max unobserved node STT slices to retain during linger (default: 10). */
  maxUnobservedNodeStt?: number;
};
