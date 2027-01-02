// @vitest-environment jsdom
/**
 * Questions, highlights and the chats over remote control, end to end in one
 * process: the real RcHost drives the real renderer on a MockApi.
 */
import { act, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RcHost } from "../main/rc/rc-host";
import { RcUiChannel } from "../main/rc/rc-ui-channel";
import type { RcResult } from "../shared/rc";
import { rcApi } from "../renderer/rc-chat";
import { validate } from "../shared/ipc";
import { beside } from "../renderer/rc-targets";
import { MockApi } from "./mock-api";
import { eventually, mountApp } from "./render";

const bot = { principal: "bot:cos", kind: "bot" as const, run: 1 };

// jsdom lays nothing out: every element is on screen, at one place.
beforeEach(() => {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(() => new DOMRect(100, 100, 200, 40));
});
afterEach(() => void vi.restoreAllMocks());

async function setup(api = new MockApi()) {
  const channel = new RcUiChannel((id, call) => (api.emitRcCall(id, call), true));
  let rc = { ...api.profiles.app.rc, enabled: true, allowedBots: ["cos"] };
  api.setProfiles({ app: { ...api.profiles.app, rc } });
  const host = new RcHost({
    ui: (call) => channel.call(call),
    info: () => ({ client_id: "c1", name: "test-mac", app_version: "0.1.0" }),
    policy: { get: () => rc, set: (p) => (rc = { ...rc, ...p }) },
    onDriveChange: (v) => api.setRcDrive(v),
  });
  // As over IPC: a copy, and only what Main lets through.
  api.rcReply = (id, reply) => {
    const [rid, said] = validate.rcReply(id, structuredClone(reply));
    channel.reply(rid, said);
  };
  api.rcState = (patch) => host.notify(patch);
  api.rcAnswer = async (id, a) => (host.answerQuestion(id, a) ? { ok: true, value: null } : { ok: false, status: 409, error: "settled" });
  api.rcAnswerTyping = (id) => host.questionTyping(id);
  const app = mountApp(api);
  await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
  await eventually(() => expect(box()).toBeTruthy());
  let rid = 0;
  const call = async (path: string, body: unknown) => {
    let r!: RcResult;
    await act(async () => void (r = await host.handle({ rid: ++rid, actor: bot, verb: "do", path, body })));
    return r;
  };
  const ask = async (body: unknown) => {
    const q: { done: Promise<RcResult> } = { done: null! };
    await act(async () => {
      q.done = host.handle({ rid: ++rid, actor: bot, verb: "ask", body });
      await new Promise((r) => setTimeout(r, 20));
    });
    return q;
  };
  return { api, host, do: call, ask, ...app };
}
const box = (pane = "primary") => document.querySelector<HTMLElement>(`[data-testid="hud-card"] [data-pane="${pane}"] [data-composer-input]`)!;
const card = () => screen.getByTestId("rc-question");
const settled = () => act(() => new Promise((r) => setTimeout(r, 450)));

describe("a question in the window", () => {
  it("is a card, not a dialog, takes no focus, and sends the button with the text", async () => {
    const t = await setup();
    const before = document.activeElement;
    const q = await t.ask({ question: "Name this tab?", buttons: [{ id: "ok", label: "Use it" }, { id: "no", label: "Skip" }], text: { placeholder: "Tab name" } });
    expect(card().getAttribute("role")).toBe("group");
    expect(card().closest('[role="dialog"], [role="alertdialog"]')).toBeNull();
    expect(document.activeElement).toBe(before);
    expect(card().textContent).toContain("cos");
    expect(card().textContent).toContain("Moves to the chat after a minute");
    // A click meant for what was there before does nothing.
    fireEvent.click(within(card()).getByText("Use it"));
    expect(t.host.driveView().questions).toMatchObject([{ state: "open" }]);
    await settled();
    fireEvent.change(within(card()).getByTestId("rc-question-text"), { target: { value: "Ops" } });
    await act(async () => void fireEvent.click(within(card()).getByText("Use it")));
    expect(await q.done).toMatchObject({ body: { answer: { button: "ok", text: "Ops" } } });
    expect(screen.queryByTestId("rc-question")).toBeNull();
  });

  it("is dismissed with × and with Esc", async () => {
    const t = await setup();
    const a = await t.ask({ question: "One?", text: {} });
    await act(async () => void fireEvent.click(within(card()).getByLabelText("Dismiss")));
    expect(await a.done).toMatchObject({ body: { answer: null, dismissed: true } });
    const b = await t.ask({ question: "Two?", text: {} });
    await act(async () => void fireEvent.keyDown(within(card()).getByTestId("rc-question-text"), { key: "Escape" }));
    expect(await b.done).toMatchObject({ body: { dismissed: true } });
  });

  it("runs the button's steps in the window", async () => {
    const t = await setup();
    const q = await t.ask({ question: "Hide the chat?", buttons: [{ id: "y", label: "Hide", steps: [{ set: { "companion.form": "hidden" } }] }] });
    await settled();
    await act(async () => void fireEvent.click(within(card()).getByText("Hide")));
    expect(await q.done).toMatchObject({ body: { steps: { done: 1, of: 1 } } });
    expect(t.hud.getState().form).toBe("hidden");
  });

  it("tells the owner whose press came too late, and does nothing with it", async () => {
    const t = await setup();
    await t.ask({ question: "Hide?", buttons: [{ id: "y", label: "Hide", steps: [{ set: { "companion.form": "hidden" } }] }] });
    await settled();
    t.api.rcAnswer = async () => ({ ok: false, status: 409, error: "settled" });
    await act(async () => void fireEvent.click(within(card()).getByText("Hide")));
    expect(document.body.textContent).toContain("Too late here: answer in the chat");
    expect(t.hud.getState().form).not.toBe("hidden");
  });
});

describe("pointing", () => {
  it("rings a control with its caption until the owner uses it or takes over", async () => {
    const t = await setup();
    expect(await t.do("ui.highlight", { at: "search", caption: "Find anything here" })).toMatchObject({ ok: true, body: { at: "search", changed: "pointed at the Search button" } });
    expect(screen.getByTestId("rc-highlight")).toBeTruthy();
    expect(screen.getByTestId("rc-highlight-caption").textContent).toBe("Find anything here");
    act(() => void fireEvent.pointerDown(screen.getByTestId("chrome-theme")));
    expect(screen.queryByTestId("rc-highlight")).toBeTruthy();
    act(() => void fireEvent.pointerDown(screen.getByTestId("chrome-search")));
    expect(screen.queryByTestId("rc-highlight")).toBeNull();
    t.host.resumeDriver();
    await t.do("ui.highlight", { at: "message-box" });
    expect(screen.getByTestId("rc-highlight")).toBeTruthy();
    act(() => void t.host.takeOver());
    expect(screen.queryByTestId("rc-highlight")).toBeNull();
  });

  it("refuses what is not on screen, for a highlight and a question", async () => {
    const t = await setup();
    act(() => t.hud.getState().hide());
    expect(await t.do("ui.highlight", { at: "message-box" })).toMatchObject({ ok: false, error: { code: "rc_occluded", hint: expect.stringContaining("companion.form=side") } });
    expect(await (await t.ask({ question: "?", text: {}, at: "thread" })).done).toMatchObject({ ok: false, error: { code: "rc_occluded" } });
    expect(await t.do("ui.highlight", { at: "dock" })).toMatchObject({ ok: false, error: { code: "rc_invalid" } });
  });

  it("puts a card beside its target, inside the window", () => {
    const win = { width: 1000, height: 700 };
    const size = { width: 300, height: 150 };
    expect(beside({ left: 10, top: 10, right: 40, bottom: 40 }, size, win)).toEqual({ left: 16, top: 52 });
    expect(beside({ left: 600, top: 640, right: 990, bottom: 690 }, size, win)).toEqual({ left: 645, top: 478 });
    expect(beside({ left: 600, top: 50, right: 990, bottom: 690 }, size, win)).toEqual({ left: 288, top: 295 });
    expect(beside({ left: 5, top: 50, right: 995, bottom: 690 }, size, win)).toBeNull();
  });
});

describe("the chats", () => {
  it("opens a chat, a thread by its own id, and refuses unknown ones with nothing changed", async () => {
    const t = await setup();
    const { chatId } = t.hud.getState();
    const other = t.api.chats.find((c) => c.id !== chatId && !c.parent_chat_id)!;
    act(() => t.hud.getState().hide());
    expect(await t.do("chat.open", { chat: other.id })).toMatchObject({ ok: true, body: { chat: other.id } });
    expect(t.hud.getState()).toMatchObject({ chatId: other.id, threadId: null });
    expect(t.hud.getState().form).not.toBe("hidden");
    const was = t.hud.getState();
    expect(await t.do("chat.open", { chat: 99_999 })).toMatchObject({ ok: false, error: { code: "rc_invalid", message: "no chat 99999" } });
    expect(await t.do("chat.open", { chat: other.id, message: 99_999 })).toMatchObject({ ok: false, error: { code: "rc_invalid" } });
    expect(t.hud.getState()).toBe(was);
  });

  it("keeps a focused thread focused when it opens a thread of another chat, not when it opens a chat", async () => {
    const api = new MockApi();
    const threadIn = async (chat: number) => {
      const r = await api.openThread(chat, api.say(chat, "bot:cos", "A topic").id);
      if (!r.ok) throw new Error(r.error);
      return r.value.id;
    };
    const [ours, theirs] = [await threadIn(1), await threadIn(2)];
    const t = await setup(api);
    act(() => {
      t.hud.getState().setForm("full");
      t.hud.getState().showChat(1, ours);
      t.hud.getState().setThreadFocus(true);
    });
    expect(await t.do("chat.open", { chat: theirs })).toMatchObject({ ok: true, body: { chat: 2, thread: theirs } });
    expect(t.hud.getState()).toMatchObject({ chatId: 2, threadId: theirs, threadFocus: true });
    expect(await t.do("chat.open", { chat: 1 })).toMatchObject({ ok: true });
    expect(t.hud.getState()).toMatchObject({ chatId: 1, threadId: null, threadFocus: false });
  });

  it("puts a draft in the message box and never sends it", async () => {
    const t = await setup();
    const sent = t.api.calls.length;
    const focus = document.activeElement;
    expect(await t.do("chat.draft", { text: "Plan my week" })).toMatchObject({ ok: true, body: { chat: t.hud.getState().chatId } });
    await eventually(() => expect(box().textContent).toBe("Plan my week"));
    expect(document.activeElement).toBe(focus);
    // Its own untouched draft it may change.
    expect(await t.do("chat.draft", { text: "Plan my day" })).toMatchObject({ ok: true });
    await eventually(() => expect(box().textContent).toBe("Plan my day"));
    expect(t.api.calls.slice(sent).map((c) => JSON.stringify(c)).join()).not.toMatch(/sendMessage|pressButton/);
  });

  it("never replaces what the owner has there", async () => {
    const t = await setup();
    const refused = { ok: false, error: { code: "rc_draft_taken" } };
    await t.user.click(box());
    await t.user.keyboard("mine");
    expect(await t.do("chat.draft", { text: "bot" })).toMatchObject(refused);
    expect(box().textContent).toBe("mine");
    // Our draft, which the owner has gone into.
    await t.user.clear(box());
    act(() => box().blur());
    t.host.resumeDriver();
    expect(await t.do("chat.draft", { text: "bot" })).toMatchObject({ ok: true });
    await eventually(() => expect(box().textContent).toBe("bot"));
    act(() => box().focus());
    expect(await t.do("chat.draft", { text: "bot 2" })).toMatchObject(refused);
    // A thread not started yet, and a voice message.
    act(() => box().blur());
    act(() => t.hud.getState().setRecording(true));
    expect(await t.do("chat.draft", { text: "x" })).toMatchObject(refused);
    act(() => t.hud.getState().setRecording(false));
    act(() => t.hud.getState().draftThread(1));
    expect(await t.do("chat.draft", { text: "x" })).toMatchObject(refused);
  });

  it("keeps a draft saved before, also one not loaded yet", async () => {
    const api = new MockApi();
    api.getDraft = async () => "saved text";
    const t = await setup(api);
    expect(await t.do("chat.draft", { text: "bot" })).toMatchObject({ ok: false, error: { code: "rc_draft_taken" } });
  });
});

it("gives remote control in the window none of the owner's own methods", () => {
  const api = new MockApi();
  const own = Object.keys(rcApi(api)).sort();
  expect(own).toEqual(["blobUrl", "browserAction", "browserNavigate", "cancelLocalStt", "checkUpdates", "getDraft", "getInbox", "getLayouts", "getLocalStt", "getState", "getUpdates", "installLocalStt", "listChats", "listInboxEvents", "loadMessage", "setDraft", "setLayouts", "setVoiceModel", "syncWidgetWindow", "updateProfile", "widgetInspect", "widgetLoadManifest"].filter((k) => k === "getInbox" || k === "listInboxEvents" || k === "loadMessage" || k === "setVoiceModel" || k in api));
  for (const name of ["sendMessage", "pressButton", "hubAction", "submitForm", "rcRespondConsent", "rcAnswer", "privacy", "deleteProfile", "switchProfile", "installUpdate", "downloadUpdate", "removeLocalStt", "deleteLayout", "setAppSettings", "removeNotificationRule"]) expect(own).not.toContain(name);
});
