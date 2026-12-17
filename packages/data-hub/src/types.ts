/**
 * Core types for `@axe-os/data-hub`: transport interface, incoming live events,
 * bounded view specifications, snapshots, incremental diffs, and typed actions.
 * Zero React or Electron dependencies.
 */
import type {
  Attachment,
  Chat,
  ChatMessage,
  ChatPage,
  ChatQuery,
  MessageEditBody,
  ResolvedRef,
  Result,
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
  sendMessage(m: { chatId: number; text: string; attachments: Attachment[]; idempotencyKey: string; replyTo?: number }): Promise<Result<ChatMessage>>;
  editMessage(chatId: number, msgId: number, body: MessageEditBody): Promise<Result<ChatMessage>>;
  pressButton(chatId: number, msgId: number, data: string, idempotencyKey: string): Promise<Result<ChatMessage>>;
  openThread(chatId: number, msgId: number): Promise<Result<Chat>>;
  pairChat(bot: string): Promise<Result<Chat>>;
  markRead(chatId: number, seq: number): Promise<Result<null>>;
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
  | { type: "resync" };

/** Bounded view specifications that renderers (or Main consumers) subscribe to. */
export type ViewSpec =
  | { kind: "chats.summary" }
  | { kind: "chats.search"; q: string; limit: number }
  | { kind: "chat.messages"; chatId: number; limit: number }
  | { kind: "refs.batch"; refs: string[] };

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

export type ViewSnapshot =
  | ChatsSummarySnapshot
  | ChatsSearchSnapshot
  | ChatMessagesSnapshot
  | RefsBatchSnapshot;

export type ViewSnapshotFor<S extends ViewSpec> =
  S extends { kind: "chats.summary" }
    ? ChatsSummarySnapshot
    : S extends { kind: "chats.search" }
      ? ChatsSearchSnapshot
      : S extends { kind: "chat.messages" }
        ? ChatMessagesSnapshot
        : S extends { kind: "refs.batch" }
          ? RefsBatchSnapshot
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

export type ViewDiff =
  | ChatsSummaryDiff
  | ChatsSearchDiff
  | ChatMessagesDiff
  | RefsBatchDiff;

export type ViewPatch =
  | { subId: string; prevRev: number; rev: number; kind: "snapshot"; data: ViewSnapshot }
  | { subId: string; prevRev: number; rev: number; kind: "diff"; data: ViewDiff };

export type TouchScope =
  | "subscribed"
  | "chats"
  | "refs"
  | { kind: "chat.messages"; chatId: number }
  | { kind: "chats.search"; q: string; limit?: number };

export type HubAction =
  | { type: "sendMessage"; chatId: number; text: string; attachments: Attachment[]; idempotencyKey: string; replyTo?: number }
  | { type: "editMessage"; chatId: number; msgId: number; body: MessageEditBody }
  | { type: "pressButton"; chatId: number; msgId: number; data: string; idempotencyKey: string }
  | { type: "openThread"; chatId: number; msgId: number }
  | { type: "pairChat"; bot: string }
  | { type: "markRead"; chatId: number; seq: number }
  | { type: "loadOlderMessages"; chatId: number; limit?: number }
  | { type: "loadMessagesUntil"; chatId: number; targetId: number; limit?: number }
  | { type: "loadMoreChats"; q: string; limit?: number };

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
                  : A extends { type: "loadMoreChats" }
                    ? Result<{ loaded: number; next: string | null }>
                    : Result<unknown>;

export type HubOptions = {
  transport: AxeTransport;
  clock?: HubClock;
  /** Whether the server connection is live initially (default: true). */
  connected?: boolean;
  /** Current principal (default: "owner"). */
  principal?: string;
  /** Freshness windows in ms per slice. */
  freshMs?: Partial<{ chats: number; messages: number; refs: number; search: number }>;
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
};
