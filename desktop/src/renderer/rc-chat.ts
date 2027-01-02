/**
 * Remote control in the chats: opening one, scrolling to a message, and a
 * draft in the message box (shared/chat-rc.ts). A draft never replaces what
 * the owner has there, and nothing here can send it: the API these get
 * (`RcApi`) has no such method.
 */
import type { Chat, InboxEvents } from "../shared/api-types";
import type { InboxListSnapshot } from "@axe-os/data-hub";
import { draftKey, encodeDraftWire } from "@axe-os/client-core";
import type { AxeApi, Result } from "../shared/ipc";
import { rcError, type RcUiReply } from "../shared/rc";
import { type DraftStoreApi } from "./draft-store";
import { hubLoadUntil, hubReadInbox } from "./hub-client";
import type { HudStore } from "./hud-store";
import { showInMainChat } from "./link-router";

const METHODS = ["updateProfile", "widgetLoadManifest", "widgetInspect", "browserAction", "browserNavigate", "getState", "listChats", "getDraft", "setDraft", "blobUrl", "syncWidgetWindow", "getLayouts", "setLayouts", "getLocalStt", "installLocalStt", "cancelLocalStt", "getUpdates", "checkUpdates"] as const;

/**
 * All of the app's API that remote control may use in the window. What is
 * always the owner's (`RC_OWNER_ONLY`) has no method here: sending or
 * pressing as them, sealed forms, remote control's own permissions, privacy,
 * deleting, updates and switching the profile.
 */
export type RcApi = Pick<AxeApi, (typeof METHODS)[number]> & {
  /** Loads chat `chat` back to message `message`; false: it is not there. */
  loadMessage(chat: number, message: number): Promise<boolean>;
  /** Which speech model voice input uses; null: automatic. The app's other settings stay out of reach. */
  setVoiceModel(model: string | null): Promise<Result<unknown>>;
  /** Current Inbox list snapshot from Main's data hub (read-only). */
  getInbox(): Promise<InboxListSnapshot | null>;
  /** Older events for one Inbox group (read-only). */
  listInboxEvents(group: string, before?: number, archived?: boolean): Promise<Result<InboxEvents>>;
};

export function rcApi(api: AxeApi): RcApi {
  const own = Object.fromEntries(METHODS.filter((m) => api[m]).map((m) => [m, (...a: unknown[]) => (api[m] as (...a: unknown[]) => unknown).apply(api, a)]));
  return {
    ...own,
    loadMessage: (chat: number, message: number) => hubLoadUntil(api, chat, message),
    setVoiceModel: (sttModel: string | null) => api.setAppSettings({ sttModel }),
    getInbox: () => hubReadInbox(api),
    listInboxEvents: (group: string, before?: number, archived?: boolean) =>
      api.hubAction
        ? api.hubAction({ type: "listInboxEvents", group, before, archived })
        : Promise.resolve({ ok: false, status: 501, error: "inbox is not supported" }),
  } as unknown as RcApi;
}

/** Whose text a message box holds, in the draft store's `lastTextSourceId`. */
const RC_SOURCE = "rc";

const no = (status: number, code: string, message: string, hint?: string): RcUiReply => ({ ok: false, error: rcError(status, code, message, hint) });

export async function openChat(api: RcApi, hud: HudStore, chat: number, message?: number): Promise<RcUiReply> {
  const r = await api.listChats();
  if (!r.ok) return no(409, "rc_unavailable", `the chats could not be read: ${r.error}`);
  const c = r.value.find((x: Chat) => x.id === chat);
  if (!c) return no(400, "rc_invalid", `no chat ${chat}`, "axe chat list shows them");
  if (message !== undefined && !(await api.loadMessage(chat, message))) return no(400, "rc_invalid", `chat ${chat} has no message ${message}; nothing was changed`);
  const parent = c.parent_chat_id ?? null;
  showInMainChat(hud, parent ?? chat, parent === null ? null : chat);
  if (message !== undefined) hud.getState().jumpTo(chat, message);
  return { ok: true, value: { chat: parent ?? chat, ...(parent === null ? {} : { thread: chat }), ...(message !== undefined ? { message } : {}) } };
}

/** The open chat's (or thread's) message box in the page. */
const boxOf = (thread: boolean) => document.querySelector<HTMLElement>(`[data-testid="hud-card"] [data-pane="${thread ? "thread" : "primary"}"] [data-composer-input]`);

export async function draftMessage(api: RcApi, hud: HudStore, drafts: DraftStoreApi, profile: string, text: string): Promise<RcUiReply> {
  const taken = (why: string) => no(409, "rc_draft_taken", `${why}; it was left as it is`, "ask the owner, or put the text in a message of your own");
  const s = hud.getState();
  if (s.threadDraft !== null) return taken("the owner is starting a thread");
  const id = s.threadId ?? s.chatId;
  if (id === null) return no(409, "rc_unavailable", "no chat is open", "open one: axe rc do chat.open chat=ID");
  if (s.recording) return taken("the owner is speaking a message");
  if (s.reply?.chat === id) return taken("the owner is writing a reply");
  const me = (await api.getState()).principal;
  const key = draftKey(profile, me, id);
  if (!drafts.getState().entries[key]?.initialized) {
    const saved = await api.getDraft(id);
    drafts.getState().hydrateFromDisk(key, profile, saved, api, id);
  }
  // From here to `setText` nothing waits: a key the owner presses comes before or after.
  const now = hud.getState();
  if ((now.threadId ?? now.chatId) !== id) return no(409, "rc_conflict", "the owner opened another chat meanwhile");
  const entry = drafts.getState().entries[key];
  const box = boxOf(now.threadId !== null);
  if (!box) return no(409, "rc_unavailable", "the open chat takes no messages");
  const onScreen = (box.textContent ?? "").trim();
  if (entry?.sending) return taken("the owner is sending a message");
  if (entry?.files.length) return taken("the message box has attachments");
  if (entry?.textWire.trim() && entry.lastTextSourceId !== RC_SOURCE) return taken("the message box has the owner's text");
  // Text not saved yet (an input method's), or the owner is in the box with a draft of ours.
  if (onScreen && (!entry?.textWire.trim() || box.contains(document.activeElement))) return taken("the owner is typing in the message box");
  drafts.getState().setText(key, profile, encodeDraftWire({ text, mentions: [] }), api, id, RC_SOURCE);
  now.open();
  return { ok: true, value: { chat: id } };
}
