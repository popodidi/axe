/**
 * Core types for `@axe-os/data-hub`: transport interface, incoming live events,
 * bounded view specifications, snapshots, incremental diffs, and typed actions.
 * Zero React or Electron dependencies.
 */
import type {
  Attachment,
  BotSummary,
  Chat,
  ChatMessage,
  ChatPage,
  ChatQuery,
  ChatSearchKind,
  FormState,
  FormSubmitted,
  MessageEditBody,
  NewBot,
  NodeSummary,
  ResolvedRef,
  Result,
  RuntimesView,
  SearchFacet,
  SearchItem,
  SearchKind,
  SearchQuery,
  SearchResponse,
  SttView,
  WebLogin,
} from "@axe-os/api-types";

export type HubClock = {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
};

/** Injected transport that talks to the axe server (ClientBridge in Main, fetch in Web). */
export type AxeTransport = {
  listChats(signal?: AbortSignal): Promise<Result<Chat[]>>;
  pageChats(q: ChatQuery, signal?: AbortSignal): Promise<Result<ChatPage>>;
  listMessages(chatId: number, q: { after?: number; before?: number; limit?: number }, signal?: AbortSignal): Promise<Result<ChatMessage[]>>;
  resolveRefs(refs: string[], signal?: AbortSignal): Promise<Result<ResolvedRef[]>>;
  searchResources?(q: SearchQuery, signal?: AbortSignal): Promise<Result<SearchResponse>>;
  sendMessage(m: { chatId: number; text: string; refs?: string[]; attachments: Attachment[]; idempotencyKey: string; replyTo?: number }): Promise<Result<ChatMessage>>;
  editMessage(chatId: number, msgId: number, body: MessageEditBody): Promise<Result<ChatMessage>>;
  pressButton(chatId: number, msgId: number, data: string, idempotencyKey: string): Promise<Result<ChatMessage>>;
  openThread(chatId: number, msgId: number): Promise<Result<Chat>>;
  pairChat(bot: string): Promise<Result<Chat>>;
  markRead(chatId: number, seq: number): Promise<Result<null>>;
  listBots?(signal?: AbortSignal): Promise<Result<BotSummary[]>>;
  createBot?(b: NewBot): Promise<Result<BotSummary>>;
  listNodes?(signal?: AbortSignal): Promise<Result<NodeSummary[]>>;
  getRuntimes?(signal?: AbortSignal): Promise<Result<RuntimesView>>;
  addRuntime?(harness: string): Promise<Result<{ runtime: string }>>;
  installRuntime?(harness: string): Promise<Result<unknown>>;
  loginRuntime?(name: string, opts: { method: string; provider?: string }): Promise<Result<WebLogin>>;
  getForm?(id: string, signal?: AbortSignal): Promise<Result<FormState>>;
  submitForm?(id: string, sealed: string): Promise<Result<FormSubmitted>>;
  getNodeStt?(node: string, signal?: AbortSignal): Promise<Result<SttView>>;
  setNodeStt?(node: string, model: string | null): Promise<Result<SttView>>;
  installNodeStt?(node: string, model: string): Promise<Result<null>>;
  cancelNodeStt?(node: string, model: string): Promise<Result<null>>;
  removeNodeStt?(node: string, model: string): Promise<Result<null>>;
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
  | { type: "resync" };

/** Bounded view specifications that renderers (or Main consumers) subscribe to. */
export type ViewSpec =
  | { kind: "chats.summary" }
  | { kind: "chats.search"; q: string; chatKind?: ChatSearchKind; limit: number }
  | { kind: "chat.threads"; parentChatId: number; q?: string; archived?: boolean; limit: number }
  | { kind: "search.resources"; q: string; kinds?: SearchKind[]; scope?: string; limit?: number }
  | { kind: "chat.messages"; chatId: number; limit: number }
  | { kind: "refs.batch"; refs: string[] }
  | { kind: "bots.list" }
  | { kind: "nodes.list" }
  | { kind: "runtimes.list" }
  | { kind: "form.detail"; formId: string }
  | { kind: "node.stt"; node: string };

export type ViewStatus = "idle" | "loading" | "ready" | "error";

export type ChatsSummarySnapshot = {
  kind: "chats.summary";
  status: ViewStatus;
  chats: Chat[];
  error: string | null;
};

export type ChatsSearchSnapshot = {
  kind: "chats.search";
  q: string;
  chatKind: ChatSearchKind | null;
  status: ViewStatus;
  chats: Chat[];
  next: string | null;
  loadingMore: boolean;
  error: string | null;
};

export type ChatThreadsSnapshot = {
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

export type ChatMessagesSnapshot = {
  kind: "chat.messages";
  chatId: number;
  status: ViewStatus;
  messages: ChatMessage[];
  hasMore: boolean;
  loadingOlder: boolean;
  error: string | null;
};

export type RefsBatchSnapshot = {
  kind: "refs.batch";
  status: ViewStatus;
  /** `undefined` = still loading; `null` = lookup failed; `ResolvedRef` = resolved (found or not found). */
  refs: Record<string, ResolvedRef | null | undefined>;
  error: string | null;
};

export type BotsListSnapshot = {
  kind: "bots.list";
  status: ViewStatus;
  bots: BotSummary[];
  error: string | null;
};

export type NodesListSnapshot = {
  kind: "nodes.list";
  status: ViewStatus;
  nodes: NodeSummary[];
  error: string | null;
};

export type RuntimesListSnapshot = {
  kind: "runtimes.list";
  status: ViewStatus;
  view: RuntimesView | null;
  error: string | null;
};

export type FormDetailSnapshot = {
  kind: "form.detail";
  formId: string;
  status: ViewStatus;
  /** `undefined` = not yet loaded; `null` = server returned 404 (forgotten); `FormSubmitted` = current server state. */
  form: FormState | undefined;
  error: string | null;
};

export type NodeSttSnapshot = {
  kind: "node.stt";
  node: string;
  status: ViewStatus;
  stt: SttView | null;
  error: string | null;
};

export type SearchResourcesSnapshot = {
  kind: "search.resources";
  status: ViewStatus;
  q: string;
  items: SearchItem[];
  facets: Record<string, SearchFacet>;
  nextCursor: string | null;
  unsupported: boolean;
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
  | NodeSttSnapshot;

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
                      : never;

export type ChatsSummaryDiff = {
  kind: "chats.summary";
  status: ViewStatus;
  error: string | null;
  upsert: Chat[];
  remove: number[];
  order: number[];
};

export type ChatsSearchDiff = {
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

export type ChatThreadsDiff = {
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

export type ChatMessagesDiff = {
  kind: "chat.messages";
  chatId: number;
  status: ViewStatus;
  hasMore: boolean;
  loadingOlder: boolean;
  error: string | null;
  upsert: ChatMessage[];
  remove: number[];
};

export type RefsBatchDiff = {
  kind: "refs.batch";
  status: ViewStatus;
  error: string | null;
  upsert: Record<string, ResolvedRef | null | undefined>;
  remove: string[];
};

export type BotsListDiff = {
  kind: "bots.list";
  status: ViewStatus;
  error: string | null;
  upsert: BotSummary[];
  remove: string[];
  order: string[];
};

export type NodesListDiff = {
  kind: "nodes.list";
  status: ViewStatus;
  error: string | null;
  upsert: NodeSummary[];
  remove: string[];
  order: string[];
};

export type ViewDiff =
  | ChatsSummaryDiff
  | ChatsSearchDiff
  | ChatThreadsDiff
  | ChatMessagesDiff
  | RefsBatchDiff
  | BotsListDiff
  | NodesListDiff;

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
  | { kind: "chat.messages"; chatId: number }
  | { kind: "chats.search"; q: string; chatKind?: ChatSearchKind; limit?: number }
  | { kind: "chat.threads"; parentChatId: number; q?: string; archived?: boolean; limit?: number }
  | { kind: "search.resources"; q?: string; kinds?: SearchKind[]; scope?: string; limit?: number }
  | { kind: "form.detail"; formId: string }
  | { kind: "node.stt"; node: string };

export type HubAction =
  | { type: "sendMessage"; chatId: number; text: string; refs?: string[]; attachments: Attachment[]; idempotencyKey: string; replyTo?: number }
  | { type: "editMessage"; chatId: number; msgId: number; body: MessageEditBody }
  | { type: "pressButton"; chatId: number; msgId: number; data: string; idempotencyKey: string }
  | { type: "openThread"; chatId: number; msgId: number }
  | { type: "pairChat"; bot: string }
  | { type: "markRead"; chatId: number; seq: number }
  | { type: "loadOlderMessages"; chatId: number; limit?: number }
  | { type: "loadMessagesUntil"; chatId: number; targetId: number; limit?: number }
  | { type: "loadMoreChats"; q: string; chatKind?: ChatSearchKind; limit?: number }
  | { type: "loadMoreThreads"; parentChatId: number; q?: string; archived?: boolean; limit?: number }
  | { type: "createBot"; bot: NewBot }
  | { type: "addRuntime"; harness: string }
  | { type: "installRuntime"; harness: string }
  | { type: "loginRuntime"; name: string; method: string; provider?: string }
  | { type: "submitForm"; formId: string; sealed: string }
  | { type: "setNodeStt"; node: string; model: string | null }
  | { type: "installNodeStt"; node: string; model: string }
  | { type: "cancelNodeStt"; node: string; model: string }
  | { type: "removeNodeStt"; node: string; model: string };

export type HubActionResult<A extends HubAction = HubAction> =
  A extends { type: "sendMessage" }
    ? Result<ChatMessage>
    : A extends { type: "editMessage" }
      ? Result<ChatMessage>
      : A extends { type: "pressButton" }
        ? Result<ChatMessage>
        : A extends { type: "openThread" }
          ? Result<Chat>
          : A extends { type: "pairChat" }
            ? Result<Chat>
            : A extends { type: "markRead" }
              ? Result<null>
              : A extends { type: "loadOlderMessages" }
                ? Result<{ loaded: number; hasMore: boolean }>
                : A extends { type: "loadMessagesUntil" }
                  ? Result<{ found: boolean }>
                  : A extends { type: "loadMoreChats" | "loadMoreThreads" }
                    ? Result<{ loaded: number; next: string | null }>
                    : A extends { type: "createBot" }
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
                                  : Result<unknown>;

export type HubOptions = {
  transport: AxeTransport;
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
  }>;
  /** Coalescing window in ms for burst `touch()` calls (default: 250). */
  coalesceMs?: number;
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
