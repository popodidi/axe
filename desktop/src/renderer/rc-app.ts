/**
 * Remote control of the rest of the window (shared/app-rc.ts): the chat list,
 * the open thread, search with a query, previews, going back, voice and
 * updates. Each goes through the same store actions as the owner's click.
 */
import { CAP, describeInboxEvent, describeInboxGroup, type InboxOpenTarget } from "@axe-os/client-core";
import { INBOX_CLOSE, INBOX_OPEN, INBOX_STATE, SIDEBAR_OPEN, SIDEBAR_WIDTH, THREAD_FOCUS, THREAD_PANE_WIDTH, UPDATES, VOICE, VOICE_LANGUAGE, VOICE_MICROPHONE, VOICE_MODEL, VOICE_MODELS } from "../shared/app-rc";
import { rcError, type RcError, type RcUiReply } from "../shared/rc";
import type { UpdateState } from "../shared/updates";
import { languageFor, modelFor } from "../shared/stt";
import type { VoiceLanguage } from "../shared/voice";
import { micLabels, type Recorder } from "./recorder";
import { clampRailWidth, narrowFull, type Form, type HudState, type HudStore } from "./hud-store";
import { dispatchAppLink, parseAppLink } from "./link-router";
import { clickControl, controls } from "./rc-click";
import type { RcApi } from "./rc-chat";
import type { RcSettingsUi } from "./rc-ui";
import { setThreadWidth, threadWidth } from "./thread-width";
import { setVoicePrefs, voicePrefs } from "./voice-prefs";
import type { WorkspaceStoreApi } from "./workspace-store";

export type RcAppContext = {
  api: RcApi;
  hud: HudStore;
  workspace?: WorkspaceStoreApi;
  settings?: Pick<RcSettingsUi, "close" | "current">;
  recorder: Recorder;
};

type Answer<T> = { ok: true; value: T } | { ok: false; error: RcError };
const no = (status: number, code: string, message: string, hint?: string): { ok: false; error: RcError } => ({ ok: false, error: rcError(status, code, message, hint) });
const DONE: RcUiReply = { ok: true, value: {} };

const sidebarOpen = (s: HudState) => s.form === "full" && (narrowFull() ? s.narrowRailOpen : !s.railCollapsed);
const hasThread = (s: HudState) => s.threadId !== null || s.threadDraft !== null;

/** What an rc caller reads of the updates: no address, no other profile. */
const updatesView = (u: UpdateState) => ({ channel: u.channel, version: u.current, state: u.phase, newer: u.release?.version ?? null, checkedAt: u.checkedAt, error: u.error });

const OURS = new Set([INBOX_STATE, SIDEBAR_OPEN, SIDEBAR_WIDTH, THREAD_FOCUS, THREAD_PANE_WIDTH, UPDATES, VOICE_LANGUAGE, VOICE_MICROPHONE, VOICE_MODEL, VOICE_MODELS].map((e) => e.name));
export const isAppPath = (path: string) => OURS.has(path);

const inboxOpen = (s: HudState) =>
  s.railTab === "inbox" && (s.form === "side" || (s.form === "full" && sidebarOpen(s)));

const inboxStateView = (s: HudState, count: number) => ({
  open: inboxOpen(s),
  count,
  archived: s.inboxArchivedView,
  selected: s.inboxSelectedGroup,
  opened: s.inboxOpenedGroup,
  unfolded: [...s.inboxUnfoldedGroups].sort(),
});

const DEFAULT_MIC = "default";

/** The paths' values; one that cannot be read now is left out. */
export async function readApp(c: RcAppContext, paths: string[]): Promise<Record<string, unknown>> {
  const s = c.hud.getState();
  const out: Record<string, unknown> = {};
  const wants = (name: string) => paths.includes(name);
  if (wants(INBOX_STATE.name)) {
    const snap = await c.api.getInbox();
    out[INBOX_STATE.name] = inboxStateView(s, snap?.count ?? 0);
  }
  if (wants(SIDEBAR_OPEN.name)) out[SIDEBAR_OPEN.name] = sidebarOpen(s);
  if (wants(SIDEBAR_WIDTH.name)) out[SIDEBAR_WIDTH.name] = s.railWidth;
  if (wants(THREAD_FOCUS.name)) out[THREAD_FOCUS.name] = s.threadFocus;
  if (wants(THREAD_PANE_WIDTH.name)) out[THREAD_PANE_WIDTH.name] = threadWidth();
  if (wants(VOICE_LANGUAGE.name)) out[VOICE_LANGUAGE.name] = voicePrefs().language;
  if (wants(VOICE_MICROPHONE.name)) {
    const { deviceId } = voicePrefs();
    const mics = deviceId ? micLabels(await c.recorder.devices().catch(() => [])) : [];
    out[VOICE_MICROPHONE.name] = mics.find((m) => m.id === deviceId)?.label ?? DEFAULT_MIC;
  }
  if (wants(VOICE_MODEL.name) || wants(VOICE_MODELS.name)) {
    const stt = await c.api.getLocalStt();
    if (stt.ok) {
      if (wants(VOICE_MODEL.name)) out[VOICE_MODEL.name] = stt.value.setting ?? "auto";
      if (wants(VOICE_MODELS.name))
        out[VOICE_MODELS.name] = stt.value.models.map((m) => ({ id: m.id, name: m.label, state: m.status, megabytes: Math.round(m.sizeBytes / 1e6), used: m.id === modelFor(stt.value, voicePrefs().language) }));
    }
  }
  if (wants(UPDATES.name)) out[UPDATES.name] = updatesView(await c.api.getUpdates());
  return out;
}

/** What `patch` would do to these paths, all checked: nothing changes until `apply` is called. */
export async function planApp(c: RcAppContext, patch: Record<string, unknown>): Promise<Answer<(saveRail: (width: number) => void) => Promise<RcError | null>>> {
  const s = c.hud.getState();
  const form = (patch["companion.form"] as Form | undefined) ?? s.form;
  if (patch[SIDEBAR_OPEN.name] === true && form !== "full") return no(409, "rc_unavailable", "only the full chat has a chat list", "set companion.form=full with it");
  if (patch[THREAD_FOCUS.name] === true) {
    if (!hasThread(s)) return no(409, "rc_unavailable", "no thread is open", "open one: axe rc do chat.open chat=<thread id>");
    if (form !== "full") return no(409, "rc_unavailable", "only the full chat shows a thread beside the chat", "set companion.form=full with it");
  }
  const model = patch[VOICE_MODEL.name] as string | undefined;
  let language = patch[VOICE_LANGUAGE.name] as VoiceLanguage | undefined;
  if (model !== undefined && model !== "auto") {
    const stt = await c.api.getLocalStt();
    if (!stt.ok) return no(409, "rc_unavailable", `the speech models could not be read: ${stt.error}`);
    const m = stt.value.models.find((x) => x.id === model);
    if (!m) return no(400, "rc_invalid", `no speech model ${model}`, `there are: ${stt.value.models.map((x) => x.id).join(", ")}, auto`);
    if (m.status !== "installed") return no(409, "rc_unavailable", `${m.label} is not on this Mac yet`, `download it first: axe rc do settings.voice.download model=${model}`);
    language ??= languageFor(stt.value, model, voicePrefs().language);
  }
  let deviceId: string | null | undefined;
  const mic = patch[VOICE_MICROPHONE.name] as string | undefined;
  if (mic !== undefined) {
    if (mic.toLowerCase() === DEFAULT_MIC) deviceId = null;
    else {
      const mics = micLabels(await c.recorder.devices().catch(() => []));
      deviceId = mics.find((m) => m.label.toLowerCase() === mic.toLowerCase())?.id;
      if (!deviceId) return no(400, "rc_invalid", `no microphone named ${mic}`, `there are: ${[DEFAULT_MIC, ...mics.map((m) => m.label)].join(", ")}`);
    }
  }
  return {
    ok: true,
    value: async (saveRail) => {
      if (model !== undefined) {
        const r = await c.api.setVoiceModel(model === "auto" ? null : model);
        if (!r.ok) return rcError(409, "rc_unavailable", `the speech model was not changed: ${r.error}`);
      }
      if (deviceId !== undefined) setVoicePrefs({ deviceId });
      if (language !== undefined) setVoicePrefs({ language });
      const open = patch[SIDEBAR_OPEN.name] as boolean | undefined;
      const now = c.hud.getState();
      if (open !== undefined && now.form === "full") {
        if (narrowFull()) now.setNarrowRailOpen(open);
        else now.setRailCollapsed(!open);
      }
      if (patch[SIDEBAR_WIDTH.name] !== undefined) {
        const width = clampRailWidth(patch[SIDEBAR_WIDTH.name] as number);
        now.setRailWidth(width);
        saveRail(width);
      }
      if (patch[THREAD_FOCUS.name] !== undefined) now.setThreadFocus(patch[THREAD_FOCUS.name] as boolean);
      if (patch[THREAD_PANE_WIDTH.name] !== undefined) setThreadWidth(patch[THREAD_PANE_WIDTH.name] as number);
      return null;
    },
  };
}

/** The paths of this file that moved with the companion's store. */
export function appChanges(s: HudState, prev: HudState, inboxCount = 0): Record<string, unknown> {
  const inboxChanged =
    inboxOpen(s) !== inboxOpen(prev) ||
    s.inboxArchivedView !== prev.inboxArchivedView ||
    s.inboxSelectedGroup !== prev.inboxSelectedGroup ||
    s.inboxOpenedGroup !== prev.inboxOpenedGroup ||
    s.inboxUnfoldedGroups !== prev.inboxUnfoldedGroups;
  return {
    ...(sidebarOpen(s) !== sidebarOpen(prev) ? { [SIDEBAR_OPEN.name]: sidebarOpen(s) } : {}),
    ...(s.railWidth !== prev.railWidth ? { [SIDEBAR_WIDTH.name]: s.railWidth } : {}),
    ...(s.threadFocus !== prev.threadFocus ? { [THREAD_FOCUS.name]: s.threadFocus } : {}),
    ...(inboxChanged ? { [INBOX_STATE.name]: inboxStateView(s, inboxCount) } : {}),
  };
}

/** Clears Settings out of the way; an error when the owner has unsaved edits there. */
function closeSettings(c: RcAppContext): RcUiReply | null {
  if (c.settings?.current?.() === null || !c.settings) return null;
  return c.settings.close() ? null : no(409, "rc_unavailable", "Settings has unsaved edits", "the owner saves or discards them first");
}

async function preview(c: RcAppContext, target: string): Promise<RcUiReply> {
  const { host, serverUrl } = await c.api.getState();
  const link = parseAppLink(target, host, serverUrl);
  const chat = link.kind === "preset" && link.widgetId === "axe.chat";
  if (chat) return no(400, "rc_invalid", "a chat has no preview", "open it: axe rc do chat.open chat=ID");
  const shows = link.kind === "preset" || link.kind === "widget" || (link.kind === "external" && /^https?:/.test(link.url));
  if (!shows || !c.workspace) return no(400, "rc_invalid", `${target} has no preview`, "target is doc:<path>, task:<id>, run:task/<id>, run:bot/<id>, blob:<sha256>, widget:<id>, tunnel:<id> or a web address");
  const held = closeSettings(c);
  if (held) return held;
  c.hud.getState().setCmdk(false);
  // A preview needs nothing of the app's API: what leaves Axe was refused above.
  const r = await dispatchAppLink(target, { api: {} as never, workspace: c.workspace, hud: c.hud, serverHost: host, serverUrl });
  return r.ok ? { ok: true, value: { target } } : no(400, "rc_invalid", `${target} has no preview`);
}

/** Closes the topmost layer as Esc does, but never what the owner is in the middle of. */
function back(c: RcAppContext): RcUiReply {
  const taken = (what: string) => no(409, "rc_unavailable", `the owner is ${what}; it was left as it is`);
  if (c.settings && c.settings.current?.() !== null) return closeSettings(c) ?? { ok: true, value: { closed: "settings" } };
  const s = c.hud.getState();
  if (s.layouts) return s.setLayouts(false), { ok: true, value: { closed: "layouts" } };
  if (!s.preview && !s.cmdk) {
    if (s.recording) return taken("speaking a message");
    if (!s.titlePopoverOpen && s.form !== "hidden") {
      if (sidebarOpen(s) && narrowFull()) return s.setNarrowRailOpen(false), { ok: true, value: { closed: "sidebar" } };
      if (s.reply) return taken("writing a reply");
      if (s.threadDraft !== null) return taken("starting a thread");
    }
  }
  const closed = s.escape();
  if (!closed) return no(409, "rc_unavailable", "nothing is open to go back from");
  return { ok: true, value: { closed: closed === "cmdk" ? "search" : closed } };
}

async function openInboxAction(c: RcAppContext, args: Record<string, unknown>): Promise<RcUiReply> {
  const conn = await c.api.getState();
  if (!conn.capabilities.includes(CAP.inbox)) {
    return no(409, "rc_unavailable", "Inbox is not available on this server");
  }
  const held = closeSettings(c);
  if (held) return held;
  const s = c.hud.getState();
  s.setCmdk(false);
  const groupArg = typeof args.group === "string" ? args.group : undefined;
  const eventArg = typeof args.event === "number" ? args.event : undefined;
  if (eventArg !== undefined && !groupArg) {
    return no(400, "rc_invalid", "event requires group");
  }
  if (!groupArg) {
    s.openInbox();
    return { ok: true, value: { open: true } };
  }
  const snap = await c.api.getInbox();
  const grp = snap?.groups?.find((g) => g.group === groupArg);
  if (!grp) {
    return no(400, "rc_invalid", `no Inbox group ${groupArg}`, "axe inbox list shows them");
  }
  const row = describeInboxGroup(grp);
  let target: InboxOpenTarget = row.openTarget;
  if (eventArg !== undefined) {
    let ev = grp.events.find((e) => e.id === eventArg);
    if (!ev) {
      const more = await c.api.listInboxEvents(groupArg, grp.events[grp.events.length - 1]?.id);
      if (more.ok) ev = more.value.events.find((e) => e.id === eventArg);
    }
    if (!ev) {
      return no(400, "rc_invalid", `group ${groupArg} has no event ${eventArg}`);
    }
    target = describeInboxEvent(grp, ev).openTarget;
  }

  s.openInbox();
  s.setInboxSelectedGroup(row.group);
  if (eventArg !== undefined && row.isStack) {
    s.setInboxUnfolded(row.group, true);
  }

  // An item opened by remote control is NOT marked read until the owner uses the window.
  const chatIdToSuppress = target.kind === "chat" || target.kind === "thread" ? target.chatId : null;
  if (target.kind === "thread") {
    if (s.preview) s.setPreview(null);
    const parentId = target.parentChatId;
    if (parentId !== null) s.showChat(parentId, target.chatId);
    else s.setChat(target.chatId);
    if (target.messageId) s.jumpTo(target.chatId, target.messageId);
    if (c.hud.getState().form === "side") s.setRailTab("bots");
    s.setInboxOpenedGroup(row.group);
  } else if (target.kind === "chat") {
    if (s.preview) s.setPreview(null);
    s.setChat(target.chatId);
    if (target.messageId) s.jumpTo(target.chatId, target.messageId);
    if (c.hud.getState().form === "side") s.setRailTab("bots");
    s.setInboxOpenedGroup(row.group);
  } else if (target.kind === "ref") {
    if (c.workspace) {
      await dispatchAppLink(target.ref, {
        api: {} as never,
        workspace: c.workspace,
        hud: c.hud,
        serverHost: conn.host,
        serverUrl: conn.serverUrl,
        ...(target.view ? { view: target.view } : {}),
      });
    }
    s.setInboxOpenedGroup(row.group);
  } else {
    s.setPreview({ kind: "notice", title: row.title, notices: target.notices });
    s.setInboxOpenedGroup(row.group);
  }

  if (row.isUnread && row.latestEventId > 0) {
    if (chatIdToSuppress !== null) c.hud.getState().setSuppressAutoReadChatId(chatIdToSuppress);
    c.hud.getState().setPendingRcRead({ group: row.group, upto: row.latestEventId, chatId: chatIdToSuppress });
  }

  return {
    ok: true,
    value: {
      open: c.hud.getState().railTab === "inbox",
      group: row.group,
      ...(eventArg !== undefined ? { event: eventArg } : {}),
    },
  };
}

export async function actApp(c: RcAppContext, name: string, args: Record<string, unknown>): Promise<RcUiReply | null> {
  const s = c.hud.getState();
  switch (name) {
    case INBOX_OPEN.name:
      return openInboxAction(c, args);
    case INBOX_CLOSE.name: {
      s.setRailTab("bots");
      return { ok: true, value: { open: false } };
    }
    case "search.open": {
      const held = closeSettings(c);
      if (held) return held;
      s.searchFor((args.query as string | undefined) ?? "", (args.filter as Parameters<HudState["searchFor"]>[1] | undefined) ?? null);
      return DONE;
    }
    case "ui.preview":
      return preview(c, String(args.target));
    case "ui.back":
      return back(c);
    case "ui.controls":
      return { ok: true, value: { controls: controls() } };
    case "ui.click":
      return clickControl(args as { command: string; pane?: string; label?: string });
    case `${VOICE}download`: {
      const model = String(args.model);
      const stt = await c.api.getLocalStt();
      if (!stt.ok) return no(409, "rc_unavailable", `the speech models could not be read: ${stt.error}`);
      const m = stt.value.models.find((x) => x.id === model);
      if (!m) return no(400, "rc_invalid", `no speech model ${model}`, `there are: ${stt.value.models.map((x) => x.id).join(", ")}`);
      if (args.stop === true ? m.status !== "downloading" : m.status === "installed" || m.status === "downloading")
        return args.stop === true ? no(409, "rc_unavailable", `${m.label} is not downloading`) : { ok: true, value: { model, state: m.status } };
      const r = await (args.stop === true ? c.api.cancelLocalStt(model) : c.api.installLocalStt(model));
      return r.ok ? { ok: true, value: { model, state: args.stop === true ? "stopped" : "downloading" } } : no(409, "rc_unavailable", r.error);
    }
    case "settings.updates.check": {
      const r = await c.api.checkUpdates();
      return r.ok ? { ok: true, value: updatesView(r.value) } : no(409, "rc_unavailable", r.error);
    }
    default:
      return null;
  }
}

