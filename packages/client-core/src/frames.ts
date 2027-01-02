/**
 * Chat WebSocket frames (`GET /api/chat/ws`, wire contract), parsed and
 * validated before anything acts on them: a malformed frame is dropped,
 * never half-applied.
 */
import type { Chat, ChatMessage, AxeNotification, NotifCursor } from "@axe-os/api-types";
import type { RcCancel, RcClaimed, RcRequest, RcRunEnded, RcUnwatch, RcWatchRequest } from "./rc";

type Tagged = { chat_id: number; parent_chat_id?: number; root_message_id?: number };

export type Frame =
  | {
      type: "hello";
      protocol: number;
      min_protocol: number;
      capabilities: string[];
      server_version: string;
      principal: string;
      last: number;
      /** Server process boot id; a change voids cached topic `seen` numbers. */
      boot_id?: string;
      /** Current server topic change counter (present when `?topics=1` is authorized). */
      seq?: number;
      /** Last change counter per topic (present when `?topics=1` is authorized). */
      topic_seqs?: Record<string, number>;
      /** True when `?max_missed=` was exceeded and missed messages were skipped. */
      missed_overflow?: boolean;
      /** The owner's notification log (a server with notifications). */
      notifications?: NotifCursor;
    }
  | { type: "ready"; last: number }
  | (Tagged & { type: "message" | "message_updated" | "message_deleted"; message: ChatMessage })
  | (Tagged & { type: "chat_changed"; chat: Chat })
  | (Tagged & { type: "chat_removed" })
  | (Tagged & { type: "thread_created"; root_message_id: number; thread: Chat })
  | (Tagged & { type: "read_cursor_updated"; principal: string; seq: number })
  | (Tagged & { type: "context_state_changed"; bot: string; context: string })
  | { type: "topics_changed"; seq: number; topics: string[] }
  | { type: "notification"; notification: AxeNotification; replay: boolean }
  | { type: "notification_read"; ids: number[]; read_seq: number }
  /** Remote control (`?rc=1`): a relayed request, watch control, or a
   * refused `rc_hello`. Main answers them; the renderer never sees them. */
  | ({ type: "rc_req" } & RcRequest)
  | ({ type: "rc_cancel" } & RcCancel)
  | ({ type: "rc_run_ended" } & RcRunEnded)
  | ({ type: "rc_claimed" } & RcClaimed)
  | ({ type: "rc_watch" } & RcWatchRequest)
  | ({ type: "rc_unwatch" } & RcUnwatch)
  | { type: "rc_error"; error: string };

/** What the bridge tells the renderer besides frames. `notifications_sync`:
 * a (re)connect to a server with notifications, whose unread set to read
 * again over the API. */
export type BridgeEvent =
  | Exclude<
      Frame,
      | { type: "hello" }
      | { type: "ready" }
      | { type: "rc_req" }
      | { type: "rc_cancel" }
      | { type: "rc_run_ended" }
      | { type: "rc_claimed" }
      | { type: "rc_watch" }
      | { type: "rc_unwatch" }
      | { type: "rc_error" }
    >
  | { type: "resync"; gap?: boolean; messageAt?: number }
  | {
      type: "sync_hello";
      bootId: string;
      seq: number;
      topicSeqs: Record<string, number>;
      missedOverflow: boolean;
      resumed: boolean;
      gap: boolean;
      last: number;
    }
  | { type: "notifications_sync"; cursor: NotifCursor };

const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const str = (v: unknown): v is string => typeof v === "string";
const obj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function isMessage(v: unknown): v is ChatMessage {
  return obj(v) && num(v.id) && num(v.chat_id) && str(v.sender) && str(v.kind) && str(v.text) && str(v.at);
}

export function isNotification(v: unknown): v is AxeNotification {
  return (
    obj(v) &&
    num(v.id) &&
    str(v.kind) &&
    str(v.title) &&
    str(v.body) &&
    str(v.source_ref) &&
    str(v.origin_channel) &&
    str(v.severity) &&
    str(v.created_at) &&
    obj(v.data) &&
    (v.read_at === undefined || v.read_at === null || str(v.read_at))
  );
}

function cursorOf(v: unknown): NotifCursor | undefined {
  return obj(v) && num(v.last) && num(v.read_seq) && num(v.unread) ? { last: v.last, read_seq: v.read_seq, unread: v.unread } : undefined;
}

export function isChat(v: unknown): v is Chat {
  return (
    obj(v) &&
    num(v.id) &&
    str(v.kind) &&
    str(v.title) &&
    Array.isArray(v.members) &&
    v.members.every((m) => obj(m) && str(m.principal))
  );
}

/** A frame from its text, or null when it is not one this protocol knows. */
export function parseFrame(text: string): Frame | null {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (!obj(v) || !str(v.type)) return null;
  const tagged = num(v.chat_id);
  switch (v.type) {
    case "hello": {
      if (!num(v.protocol) || !str(v.principal)) return null;
      let topic_seqs: Record<string, number> | undefined;
      if (obj(v.topic_seqs)) {
        topic_seqs = {};
        for (const [k, val] of Object.entries(v.topic_seqs)) {
          if (num(val)) topic_seqs[k] = val;
        }
      }
      return {
        type: "hello",
        protocol: v.protocol,
        min_protocol: num(v.min_protocol) ? v.min_protocol : 0,
        capabilities: Array.isArray(v.capabilities) ? v.capabilities.filter(str) : [],
        server_version: str(v.server_version) ? v.server_version : "",
        principal: v.principal,
        last: num(v.last) ? v.last : 0,
        boot_id: str(v.boot_id) && v.boot_id.length > 0 ? v.boot_id : undefined,
        seq: num(v.seq) ? v.seq : undefined,
        topic_seqs,
        missed_overflow: v.missed_overflow === true ? true : undefined,
        notifications: cursorOf(v.notifications),
      };
    }
    case "ready":
      return num(v.last) ? { type: "ready", last: v.last } : null;
    case "message":
    case "message_updated":
    case "message_deleted":
      return tagged && isMessage(v.message) && v.message.chat_id === v.chat_id ? (v as unknown as Frame) : null;
    case "chat_changed":
      return tagged && isChat(v.chat) ? (v as unknown as Frame) : null;
    case "chat_removed":
      return tagged ? (v as unknown as Frame) : null;
    case "thread_created":
      return tagged && num(v.root_message_id) && isChat(v.thread) ? (v as unknown as Frame) : null;
    case "read_cursor_updated":
      return tagged && str(v.principal) && num(v.seq) ? (v as unknown as Frame) : null;
    case "context_state_changed":
      return tagged && str(v.bot) && str(v.context) ? (v as unknown as Frame) : null;
    case "topics_changed":
      return num(v.seq) && Array.isArray(v.topics) && v.topics.every(str)
        ? { type: "topics_changed", seq: v.seq, topics: v.topics as string[] }
        : null;
    case "notification": {
      // The record's fields, flattened into the frame.
      const { type: _t, replay, ...rest } = v;
      return isNotification(rest) ? { type: "notification", notification: rest, replay: replay === true } : null;
    }
    case "notification_read":
      return Array.isArray(v.ids) && v.ids.every(num) && num(v.read_seq)
        ? { type: "notification_read", ids: v.ids as number[], read_seq: v.read_seq }
        : null;
    case "rc_req": {
      const a = v.actor;
      const verbs = ["show", "set", "do", "end", "run", "ask", "brief"];
      if (!num(v.rid) || !str(v.verb) || !verbs.includes(v.verb) || !obj(a) || !str(a.principal) || !str(a.kind)) return null;
      if (v.path !== undefined && v.path !== null && !str(v.path)) return null;
      if (v.if_rev !== undefined && v.if_rev !== null && !num(v.if_rev)) return null;
      if (v.reason !== undefined && v.reason !== null && !str(v.reason)) return null;
      if (v.consent_timeout_ms !== undefined && v.consent_timeout_ms !== null && (!num(v.consent_timeout_ms) || v.consent_timeout_ms < 0)) return null;
      if (v.timeout_ms !== undefined && v.timeout_ms !== null && (!num(v.timeout_ms) || v.timeout_ms <= 0)) return null;
      return {
        type: "rc_req",
        rid: v.rid,
        verb: v.verb as RcRequest["verb"],
        actor: { principal: a.principal, kind: a.kind as RcRequest["actor"]["kind"], run: num(a.run) ? a.run : null },
        path: str(v.path) ? v.path : undefined,
        body: v.body ?? null,
        ...(num(v.if_rev) ? { if_rev: v.if_rev } : {}),
        ...(str(v.reason) ? { reason: v.reason } : {}),
        ...(num(v.consent_timeout_ms) ? { consent_timeout_ms: v.consent_timeout_ms } : {}),
        ...(num(v.timeout_ms) ? { timeout_ms: v.timeout_ms } : {}),
      };
    }
    case "rc_cancel":
      return num(v.rid) ? { type: "rc_cancel", rid: v.rid } : null;
    case "rc_claimed":
      return num(v.rid) && typeof v.ok === "boolean" ? { type: "rc_claimed", rid: v.rid, ok: v.ok } : null;
    case "rc_run_ended":
      return num(v.run) ? { type: "rc_run_ended", run: v.run } : null;
    case "rc_watch": {
      const a = v.actor;
      if (!num(v.sid) || !obj(a) || !str(a.principal) || !str(a.kind)) return null;
      if (v.paths !== undefined && (!Array.isArray(v.paths) || !v.paths.every(str))) return null;
      if (v.reason !== undefined && v.reason !== null && !str(v.reason)) return null;
      if (v.consent_timeout_ms !== undefined && v.consent_timeout_ms !== null && (!num(v.consent_timeout_ms) || v.consent_timeout_ms < 0)) return null;
      if (v.timeout_ms !== undefined && v.timeout_ms !== null && (!num(v.timeout_ms) || v.timeout_ms <= 0)) return null;
      return {
        type: "rc_watch",
        sid: v.sid,
        actor: { principal: a.principal, kind: a.kind as RcRequest["actor"]["kind"], run: num(a.run) ? a.run : null },
        paths: Array.isArray(v.paths) ? (v.paths as string[]) : [],
        ...(str(v.reason) ? { reason: v.reason } : {}),
        ...(num(v.consent_timeout_ms) ? { consent_timeout_ms: v.consent_timeout_ms } : {}),
        ...(num(v.timeout_ms) ? { timeout_ms: v.timeout_ms } : {}),
      };
    }
    case "rc_unwatch":
      return num(v.sid) ? { type: "rc_unwatch", sid: v.sid } : null;
    case "rc_error":
      return str(v.error) ? { type: "rc_error", error: v.error } : null;
    default:
      return null;
  }
}
