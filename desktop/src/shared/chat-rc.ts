/**
 * Moving around the chats, and pointing at things, over remote control
 * (shared/rc.ts; renderer: rc-chat.ts and components/rc-point.tsx).
 */
import { defineRc } from "./rc";

/** What a highlight or a question can be placed at, by name, besides `pane:<id>`. */
export const RC_TARGETS = {
  search: "the Search button",
  chat: "the chat",
  "chat-title": "the chat's title, which switches chats",
  "chat-list": "the chat list of the full chat",
  "message-box": "the message box",
  thread: "the open thread",
  "chat-layout": "the button between side and full chat",
  "chat-hide": "the button that hides or shows the chat",
  profile: "the profile menu",
  theme: "the light and dark button",
  canvas: "the canvas",
} as const;
export type RcTarget = keyof typeof RC_TARGETS;

const names = Object.keys(RC_TARGETS);
export const TARGET_PATTERN = `^(${names.join("|")}|pane:[A-Za-z0-9_-]{1,64})$`;
/** How a target is written, for a hint. */
export const TARGET_HINT = `use ${names.join(", ")} or pane:<paneId>`;

export const targetText = (at: string): string => RC_TARGETS[at as RcTarget] ?? "a pane";

const CHAT_ID = { type: "integer", minimum: 1 } as const;

export const CHAT_OPEN = defineRc({
  name: "chat.open",
  action: true,
  kind: "write",
  scope: "view",
  summary: "Show a chat, or a thread (its own id is enough), and scroll to a message in it",
  schema: {
    type: "object",
    properties: { chat: CHAT_ID, message: CHAT_ID },
    required: ["chat"],
    additionalProperties: false,
  },
});

export const CHAT_DRAFT = defineRc({
  name: "chat.draft",
  action: true,
  kind: "write",
  scope: "view",
  summary: "Put text in the open chat's message box for the owner to send; refused when the owner has something there",
  schema: {
    type: "object",
    properties: { text: { type: "string", minLength: 1, maxLength: 8000 } },
    required: ["text"],
    additionalProperties: false,
  },
});

/** How long a highlight stays, in seconds. */
export const HIGHLIGHT_S = { default: 8, max: 30 };

export const UI_HIGHLIGHT = defineRc({
  name: "ui.highlight",
  action: true,
  kind: "write",
  scope: "view",
  summary: `Ring one control, with a short caption: at=${names.join("|")}|pane:<id>`,
  schema: {
    type: "object",
    properties: {
      at: { type: "string", pattern: TARGET_PATTERN },
      caption: { type: "string", minLength: 1, maxLength: 120 },
      seconds: { type: "number", minimum: 1, maximum: HIGHLIGHT_S.max },
    },
    required: ["at"],
    additionalProperties: false,
  },
});
