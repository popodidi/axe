/**
 * Chat WebSocket frames (`GET /api/chat/ws`, wire contract), parsed and
 * validated before anything acts on them: a malformed frame is dropped,
 * never half-applied.
 */
import type { Chat, ChatMessage } from "./api-types";

type Tagged = { chat_id: number; parent_chat_id?: number; root_message_id?: number };

export type Frame =
  | { type: "hello"; protocol: number; min_protocol: number; capabilities: string[]; server_version: string; principal: string; last: number }
  | { type: "ready"; last: number }
  | (Tagged & { type: "message" | "message_updated" | "message_deleted"; message: ChatMessage })
  | (Tagged & { type: "chat_changed"; chat: Chat })
  | (Tagged & { type: "chat_removed" })
  | (Tagged & { type: "thread_created"; root_message_id: number; thread: Chat })
  | (Tagged & { type: "read_cursor_updated"; principal: string; seq: number })
  | (Tagged & { type: "context_state_changed"; bot: string; context: string });

/** What the bridge tells the renderer besides frames. */
export type BridgeEvent =
  | Exclude<Frame, { type: "hello" } | { type: "ready" }>
  | { type: "resync" };

const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const str = (v: unknown): v is string => typeof v === "string";
const obj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function isMessage(v: unknown): v is ChatMessage {
  return obj(v) && num(v.id) && num(v.chat_id) && str(v.sender) && str(v.kind) && str(v.text) && str(v.at);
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
    case "hello":
      return num(v.protocol) && str(v.principal)
        ? {
            type: "hello",
            protocol: v.protocol,
            min_protocol: num(v.min_protocol) ? v.min_protocol : 0,
            capabilities: Array.isArray(v.capabilities) ? v.capabilities.filter(str) : [],
            server_version: str(v.server_version) ? v.server_version : "",
            principal: v.principal,
            last: num(v.last) ? v.last : 0,
          }
        : null;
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
    default:
      return null;
  }
}
