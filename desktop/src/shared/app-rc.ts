/**
 * The rest of the window over remote control (shared/rc.ts): the window
 * itself, the full chat's list, threads, search with a query, previews, going
 * back, voice and update settings, and clicking the small buttons that have no
 * entry of their own (`ui.click`, shared/commands.ts). Main applies
 * `window.*`; the renderer the others (renderer/rc-app.ts).
 */
import { MAX_WEB_URL } from "./browser";
import { defineRc } from "./rc";
import { RAIL_WIDTH } from "./profiles";
import { SEARCH_FILTERS } from "@axe-os/client-core";
import { MODEL_ID } from "./stt";
import { THREAD_WIDTH } from "./thread-width";
import { VOICE_LANGUAGES } from "./voice";

const NO_ARGS = { type: "object", properties: {}, additionalProperties: false } as const;

/** The window's smallest size (px), as dragging its edge has it. */
export const WINDOW_MIN = { width: 560, height: 480 } as const;

export const WINDOW_FULL_SCREEN = defineRc({
  name: "window.fullScreen",
  kind: "write",
  scope: "view",
  summary: "Whether the window is full screen",
  schema: { type: "boolean" },
});

export const WINDOW_SIZE = defineRc({
  name: "window.size",
  kind: "write",
  scope: "view",
  summary: "The window's size in px; at most the screen's, and refused in full screen",
  schema: {
    type: "object",
    properties: {
      width: { type: "integer", minimum: WINDOW_MIN.width, maximum: 10_000 },
      height: { type: "integer", minimum: WINDOW_MIN.height, maximum: 10_000 },
    },
    required: ["width", "height"],
    additionalProperties: false,
  },
});

export const SIDEBAR_OPEN = defineRc({
  name: "sidebar.open",
  kind: "write",
  scope: "view",
  summary: "Whether the full chat shows its chat list (needs companion.form=full)",
  schema: { type: "boolean" },
});

export const SIDEBAR_WIDTH = defineRc({
  name: "sidebar.width",
  kind: "write",
  scope: "view",
  summary: "The full chat's list width in px (saved with the profile)",
  schema: { type: "integer", minimum: RAIL_WIDTH.min, maximum: RAIL_WIDTH.max },
});

export const THREAD_FOCUS = defineRc({
  name: "chat.threadFocus",
  kind: "write",
  scope: "view",
  summary: "Whether the open thread takes the whole full chat (needs an open thread and companion.form=full)",
  schema: { type: "boolean" },
});

export const THREAD_PANE_WIDTH = defineRc({
  name: "chat.threadWidth",
  kind: "write",
  scope: "view",
  summary: "The thread's width in px beside the full chat (kept on this Mac)",
  schema: { type: "integer", minimum: THREAD_WIDTH.min, maximum: THREAD_WIDTH.max },
});

export const SEARCH_OPEN = defineRc({
  name: "search.open",
  action: true,
  kind: "write",
  scope: "view",
  summary: `Open search (⌘K), with a query and a filter if given: filter=${SEARCH_FILTERS.join("|")}`,
  schema: {
    type: "object",
    properties: { query: { type: "string", maxLength: 200 }, filter: { enum: [...SEARCH_FILTERS] } },
    additionalProperties: false,
  },
});

export const UI_PREVIEW = defineRc({
  name: "ui.preview",
  action: true,
  kind: "write",
  scope: "view",
  summary: "Preview an item over the window: target=doc:<path>|task:<id>|run:<task or bot>/<id>|blob:<sha256>|widget:<id>|tunnel:<id>|https://…",
  schema: {
    type: "object",
    properties: { target: { type: "string", minLength: 1, maxLength: MAX_WEB_URL } },
    required: ["target"],
    additionalProperties: false,
  },
});

export const UI_BACK = defineRc({
  name: "ui.back",
  action: true,
  kind: "write",
  scope: "view",
  summary: "Close the topmost layer, as Esc does: Settings, a preview, search, the open thread, the full chat",
  schema: NO_ARGS,
});

export const UI_CONTROLS = defineRc({
  name: "ui.controls",
  action: true,
  kind: "read",
  scope: "view",
  summary: "The buttons on screen that ui.click can click, each with its command, label and pane",
  schema: NO_ARGS,
});

export const UI_CLICK = defineRc({
  name: "ui.click",
  action: true,
  kind: "write",
  scope: "view",
  summary: "Click a button that ui.controls lists; pane and label pick one of several",
  schema: {
    type: "object",
    properties: {
      command: { type: "string", minLength: 1, maxLength: 64 },
      pane: { type: "string", minLength: 1, maxLength: 64 },
      label: { type: "string", minLength: 1, maxLength: 200 },
    },
    required: ["command"],
    additionalProperties: false,
  },
});

export const VOICE = "settings.voice.";
const MODEL = { type: "string", pattern: MODEL_ID.source } as const;

export const VOICE_MODEL = defineRc({
  name: `${VOICE}model`,
  kind: "write",
  scope: "settings",
  summary: "The speech model voice input uses on this Mac: an installed one, or auto",
  schema: MODEL,
});

export const VOICE_MODELS = defineRc({
  name: `${VOICE}models`,
  kind: "read",
  scope: "settings",
  summary: "The speech models this Mac can use, and which are installed",
  schema: { type: "array" },
});

export const VOICE_LANGUAGE = defineRc({
  name: `${VOICE}language`,
  kind: "write",
  scope: "settings",
  summary: "The language voice input expects",
  schema: { enum: VOICE_LANGUAGES.map((l) => l.id) },
});

export const VOICE_MICROPHONE = defineRc({
  name: `${VOICE}microphone`,
  kind: "write",
  scope: "settings",
  summary: "The microphone voice input uses, by name; default is the Mac's own choice",
  schema: { type: "string", minLength: 1, maxLength: 200 },
});

export const VOICE_DOWNLOAD = defineRc({
  name: `${VOICE}download`,
  action: true,
  kind: "write",
  scope: "settings",
  summary: "Download a speech model to this Mac; stop=true stops a running download",
  schema: { type: "object", properties: { model: MODEL, stop: { type: "boolean" } }, required: ["model"], additionalProperties: false },
});

export const UPDATES = defineRc({
  name: "settings.updates",
  kind: "read",
  scope: "settings",
  summary: "This app's version, and whether a newer one is out",
  schema: { type: "object" },
});

export const UPDATES_CHECK = defineRc({
  name: "settings.updates.check",
  action: true,
  kind: "write",
  scope: "settings",
  summary: "Look for an app update now; installing it is always the owner's",
  schema: NO_ARGS,
});

export const INBOX_OPEN = defineRc({
  name: "inbox.open",
  action: true,
  kind: "write",
  scope: "view",
  summary: "Open the Inbox, optionally opening a group (and event) without marking it read until the owner uses the window",
  schema: {
    type: "object",
    properties: {
      group: { type: "string", minLength: 1, maxLength: 200 },
      event: { type: "integer", minimum: 1 },
    },
    additionalProperties: false,
  },
});

export const INBOX_CLOSE = defineRc({
  name: "inbox.close",
  action: true,
  kind: "write",
  scope: "view",
  summary: "Close the Inbox and return to Bots",
  schema: NO_ARGS,
});

export const INBOX_STATE = defineRc({
  name: "inbox.state",
  kind: "read",
  scope: "view",
  private: true,
  summary: "Current state of the Inbox in this window (owner only)",
  schema: {
    type: "object",
    properties: {
      open: { type: "boolean" },
      count: { type: "integer", minimum: 0 },
      archived: { type: "boolean" },
      selected: { type: ["string", "null"] },
      opened: { type: ["string", "null"] },
      unfolded: { type: "array", items: { type: "string" } },
    },
    required: ["open", "count", "archived", "selected", "opened", "unfolded"],
    additionalProperties: false,
  },
});
