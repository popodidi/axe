// @vitest-environment jsdom
/**
 * The rest of the window over remote control (shared/app-rc.ts), end to end in
 * one process: the real RcHost drives the real renderer on a MockApi. What a
 * bot may do, what it is told when it cannot, and what stays the owner's.
 */
import { act, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RcHost } from "../main/rc/rc-host";
import { RcUiChannel } from "../main/rc/rc-ui-channel";
import type { WindowSize } from "../main/rc/window-control";
import { commandList } from "../shared/commands";
import { validate } from "../shared/ipc";
import type { RcResult } from "../shared/rc";
import { setThreadWidth } from "../renderer/thread-width";
import { setVoicePrefs, voicePrefs } from "../renderer/voice-prefs";
import { FakeMic, MockApi, sttModels } from "./mock-api";
import { eventually, mountApp, settle } from "./render";

const bot = { principal: "bot:cos", kind: "bot" as const, run: 1 };

beforeEach(() => {
  // jsdom lays nothing out: every element is on screen, at one place.
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(() => new DOMRect(100, 100, 200, 40));
  localStorage.clear();
  setVoicePrefs({ deviceId: null, language: "auto" });
  setThreadWidth(420);
});
afterEach(() => {
  vi.restoreAllMocks();
  innerWidth = 1024;
});

async function setup(api = new MockApi(), width = 1280) {
  innerWidth = width;
  const channel = new RcUiChannel((id, call) => (api.emitRcCall(id, call), true));
  const window: { fullScreen: boolean; size: WindowSize } = { fullScreen: false, size: { width: 1280, height: 860 } };
  let open = true;
  const host = new RcHost({
    ui: (call) => channel.call(call),
    info: () => ({ client_id: "c1", name: "test-mac", app_version: "0.1.0" }),
    policy: { get: () => ({ ...api.profiles.app.rc, enabled: true, allowedBots: ["cos"] }), set: () => api.profiles.app.rc },
    window: {
      get: () => (open ? structuredClone(window) : null),
      setFullScreen: async (on) => void (window.fullScreen = on),
      setSize: (size) => void (window.size = size),
    },
  });
  // As over IPC: a copy, and only what Main lets through.
  api.rcReply = (id, reply) => {
    const [rid, said] = validate.rcReply(id, structuredClone(reply));
    channel.reply(rid, said);
  };
  api.rcState = (patch) => host.notify(patch);
  const mic = new FakeMic();
  const app = mountApp(api, mic);
  await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
  await settle();
  let rid = 0;
  const run = async (req: object) => {
    let r!: RcResult;
    await act(async () => void (r = await host.handle({ rid: ++rid, actor: bot, ...req } as Parameters<typeof host.handle>[0])));
    return r;
  };
  const set = (body: Record<string, unknown>) => run({ verb: "set", body });
  const go = (path: string, body: unknown = {}) => run({ verb: "do", path, body });
  const state = async (...paths: string[]) => ((await run({ verb: "show", body: { paths } })) as { body: { state: Record<string, unknown> } }).body.state;
  const said = () => host.driveView().lastChange?.summary;
  return { api, host, window, closeWindow: () => (open = false), set, do: go, state, said, ...app };
}
type Setup = Awaited<ReturnType<typeof setup>>;
const no = (code: string, message: string, hint?: string) => ({ ok: false, error: { code, message: expect.stringContaining(message), ...(hint ? { hint: expect.stringContaining(hint) } : {}) } });
const canvas = async (t: Setup) => (await t.state("workspace.layout"))["workspace.layout"];

describe("the window", () => {
  it("goes in and out of full screen, and takes a size", async () => {
    const t = await setup();
    expect(await t.state("window")).toEqual({ "window.fullScreen": false, "window.size": { width: 1280, height: 860 } });
    expect(await t.set({ "window.size": { width: 900, height: 700 } })).toMatchObject({ ok: true });
    expect(t.window.size).toEqual({ width: 900, height: 700 });
    expect(await t.set({ "window.fullScreen": true })).toMatchObject({ ok: true });
    expect(t.window.fullScreen).toBe(true);
    expect(await t.set({ "window.size": { width: 900, height: 700 } })).toMatchObject(no("rc_unavailable", "full-screen window has no size", "window.fullScreen=false"));
    // Leaving it in the same change is fine.
    expect(await t.set({ "window.fullScreen": false, "window.size": { width: 1000, height: 700 } })).toMatchObject({ ok: true });
    expect(t.window).toEqual({ fullScreen: false, size: { width: 1000, height: 700 } });
  });

  it("refuses a size below the smallest, and a window that is not there", async () => {
    const t = await setup();
    expect(await t.set({ "window.size": { width: 100, height: 700 } })).toMatchObject({ ok: false, error: { code: "rc_invalid" } });
    t.closeWindow();
    expect(await t.set({ "window.fullScreen": true, "companion.side": "left" })).toMatchObject(no("rc_unavailable", "no window open"));
    expect(t.hud.getState().side).toBe("right");
  });
});

describe("the chat list and the thread", () => {
  it("shows, hides and sizes the list of the full chat, saved with the profile", async () => {
    const t = await setup();
    expect(await t.set({ "sidebar.open": true })).toMatchObject(no("rc_unavailable", "only the full chat", "companion.form=full"));
    expect(await t.set({ "companion.form": "full", "sidebar.open": false, "sidebar.width": 300 })).toMatchObject({ ok: true });
    expect(await t.state("sidebar")).toEqual({ "sidebar.open": false, "sidebar.width": 300 });
    expect(t.hud.getState()).toMatchObject({ form: "full", railCollapsed: true, railWidth: 300 });
    expect(t.api.calls.filter((c) => c.method === "updateProfile").at(-1)?.args).toEqual(["this-mac", ["railWidth"]]);
    await t.set({ "sidebar.open": true });
    expect(t.hud.getState().railCollapsed).toBe(false);
  });

  it("lays the list over a narrow window's chat, and ui.back puts it away", async () => {
    const t = await setup(new MockApi(), 600);
    await t.set({ "companion.form": "full", "sidebar.open": true });
    expect(t.hud.getState().narrowRailOpen).toBe(true);
    expect(await t.do("ui.back")).toMatchObject({ ok: true, body: { closed: "sidebar" } });
    expect(t.hud.getState()).toMatchObject({ form: "full", narrowRailOpen: false });
  });

  it("gives an open thread the whole chat, and only then", async () => {
    const t = await setup();
    expect(await t.set({ "chat.threadFocus": true })).toMatchObject(no("rc_unavailable", "no thread is open"));
    act(() => t.hud.getState().openThread(99));
    expect(await t.set({ "chat.threadFocus": true })).toMatchObject(no("rc_unavailable", "only the full chat"));
    expect(await t.set({ "companion.form": "full", "chat.threadFocus": true, "chat.threadWidth": 500 })).toMatchObject({ ok: true });
    expect(await t.state("chat")).toMatchObject({ "chat.threadFocus": true, "chat.threadWidth": 500 });
    expect(await t.do("ui.back")).toMatchObject({ ok: true, body: { closed: "thread_focus" } });
    expect(await t.do("ui.back")).toMatchObject({ ok: true, body: { closed: "thread" } });
  });
});

describe("search, previews and going back", () => {
  it("opens search with a query and a filter, and types a new one over it", async () => {
    const t = await setup();
    const input = () => document.querySelector<HTMLInputElement>('[data-control="cmdk-input"]')!;
    expect(await t.do("search.open", { query: "release", filter: "task" })).toMatchObject({ ok: true });
    expect(input().value).toBe("release");
    expect(screen.getByLabelText("Remove Tasks filter")).toBeTruthy();
    await t.do("search.open", { query: "notes" });
    expect(input().value).toBe("notes");
    expect(screen.queryByLabelText("Remove Tasks filter")).toBeNull();
    expect(await t.do("search.open", { filter: "people" })).toMatchObject({ ok: false, error: { code: "rc_invalid" } });
    expect(await t.do("ui.back")).toMatchObject({ ok: true, body: { closed: "search" } });
    expect(input()).toBeNull();
  });

  it("previews an item, and says what has no preview", async () => {
    const t = await setup();
    expect(await t.do("ui.preview", { target: "task:7" })).toMatchObject({ ok: true });
    expect(t.hud.getState().preview).toBeTruthy();
    expect(await t.do("ui.back")).toMatchObject({ ok: true, body: { closed: "preview" } });
    expect(await t.do("ui.preview", { target: "run:bot/7" })).toMatchObject({ ok: true });
    expect(t.hud.getState().preview).toMatchObject({ kind: "run", source: "bot", runId: 7 });
    await t.do("ui.back");
    expect(await t.do("ui.preview", { target: "chat:7" })).toMatchObject(no("rc_invalid", "a chat has no preview", "chat.open"));
    for (const target of ["mailto:a@example.com", "file:///etc/passwd", "javascript:alert(1)", "nothing"]) expect(await t.do("ui.preview", { target }), target).toMatchObject({ ok: false, error: { code: "rc_invalid" } });
    expect(t.hud.getState().preview).toBeNull();
  });

  it("closes the topmost layer only, and says when there is none", async () => {
    const t = await setup();
    act(() => t.hud.getState().openThread(99));
    await t.do("settings.open", { section: "voice" });
    expect(await t.do("ui.back")).toMatchObject({ ok: true, body: { closed: "settings" } });
    await eventually(() => expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull());
    expect(t.hud.getState().threadId).toBe(99);
    expect(await t.do("ui.back")).toMatchObject({ ok: true, body: { closed: "thread" } });
    expect(await t.do("ui.back")).toMatchObject(no("rc_unavailable", "nothing is open"));
  });

  it("leaves what the owner is in the middle of", async () => {
    const t = await setup();
    const hud = () => t.hud.getState();
    act(() => hud().setRecording(true));
    expect(await t.do("ui.back")).toMatchObject(no("rc_unavailable", "speaking a message"));
    act(() => hud().setRecording(false));
    act(() => t.hud.setState({ reply: { chat: 1 } as never }));
    expect(await t.do("ui.back")).toMatchObject(no("rc_unavailable", "writing a reply"));
    act(() => t.hud.setState({ reply: null, threadDraft: { chat: 1 } as never }));
    expect(await t.do("ui.back")).toMatchObject(no("rc_unavailable", "starting a thread"));
    act(() => t.hud.setState({ threadDraft: null }));
    await t.do("settings.open", { section: "connection" });
    const name = within(screen.getByRole("dialog", { name: "Settings" })).getByRole("textbox", { name: "Profile name" }) as HTMLInputElement;
    await t.user.type(name, " edited");
    for (const [path, body] of [["ui.back", {}], ["search.open", {}], ["ui.preview", { target: "task:7" }]] as const) expect(await t.do(path, body), path).toMatchObject(no("rc_unavailable", "unsaved edits"));
    expect(name.value).toContain(" edited");
  });
});

describe("voice and updates", () => {
  it("chooses an installed model, a microphone and a language", async () => {
    const api = new MockApi();
    api.localModels = sttModels("sensevoice-small", "whisper-small");
    const t = await setup(api);
    expect(await t.state("settings.voice")).toMatchObject({
      "settings.voice.model": "auto",
      "settings.voice.language": "auto",
      "settings.voice.microphone": "default",
      "settings.voice.models": [{ id: "sensevoice-small", state: "installed", used: true }, { id: "whisper-small", state: "installed" }, { state: "not_installed" }],
    });
    expect(await t.set({ "settings.voice.model": "whisper-small", "settings.voice.microphone": "usb audio interface", "settings.voice.language": "en" })).toMatchObject({ ok: true });
    expect(api.profiles.app.sttModel).toBe("whisper-small");
    expect(voicePrefs()).toMatchObject({ deviceId: "mic-usb", language: "en" });
    expect((await t.state("settings.voice"))["settings.voice.microphone"]).toBe("USB Audio Interface");
    await t.set({ "settings.voice.model": "auto", "settings.voice.microphone": "default" });
    expect(api.profiles.app.sttModel).toBeNull();
    expect(voicePrefs().deviceId).toBeNull();
  });

  it("changes nothing for a model or a microphone that is not there", async () => {
    const t = await setup();
    expect(await t.set({ "settings.voice.language": "en", "settings.voice.model": "whisper-small" })).toMatchObject(no("rc_unavailable", "not on this Mac yet", "settings.voice.download model=whisper-small"));
    expect(await t.set({ "settings.voice.model": "gpt" })).toMatchObject(no("rc_invalid", "no speech model gpt", "sensevoice-small"));
    expect(await t.set({ "settings.voice.language": "en", "settings.voice.microphone": "Phone" })).toMatchObject(no("rc_invalid", "no microphone named Phone", "USB Audio Interface"));
    expect(voicePrefs()).toMatchObject({ deviceId: null, language: "auto" });
  });

  it("downloads a model and stops it, and never removes one", async () => {
    const t = await setup();
    const model = (id: string) => t.api.localModels.find((m) => m.id === id)!.status;
    expect(await t.do("settings.voice.download", { model: "whisper-small", stop: true })).toMatchObject(no("rc_unavailable", "not downloading"));
    expect(await t.do("settings.voice.download", { model: "whisper-small" })).toMatchObject({ ok: true, body: { state: "downloading" } });
    expect(model("whisper-small")).toBe("downloading");
    expect(await t.do("settings.voice.download", { model: "whisper-small", stop: true })).toMatchObject({ ok: true, body: { state: "stopped" } });
    expect(model("whisper-small")).toBe("not_installed");
    expect(await t.do("settings.voice.download", { model: "sensevoice-small" })).toMatchObject({ ok: true, body: { state: "installed" } });
    expect(await t.do("settings.voice.download", { model: "nope" })).toMatchObject(no("rc_invalid", "no speech model nope"));
    expect(await t.do("settings.voice.remove", { model: "sensevoice-small" })).toMatchObject(no("rc_denied", "deleting"));
  });

  it("looks for an update and tells of a newer one, without installing it", async () => {
    const t = await setup();
    expect(await t.do("settings.updates.check")).toMatchObject({ ok: true, body: { version: "0.12.0", state: "up_to_date", newer: null } });
    expect((await t.state("settings.updates"))["settings.updates"]).toMatchObject({ version: "0.12.0", state: "up_to_date" });
    vi.spyOn(t.api, "checkUpdates").mockResolvedValue({ ok: false, status: 409, error: "Updates are off in this build" } as never);
    expect(await t.do("settings.updates.check")).toMatchObject(no("rc_unavailable", "Updates are off"));
    const installs = t.api.calls.filter((c) => /install|download/i.test(c.method));
    expect(installs).toEqual([]);
  });
});

describe("the canvas: undo, redo and layouts", () => {
  it("takes a change back and makes it again, whoever made it", async () => {
    const t = await setup();
    expect(await t.do("workspace.undo")).toMatchObject(no("rc_unavailable", "no canvas change to undo"));
    const empty = await canvas(t);
    await t.do("workspace.pane.open", { widget: "axe.pulse" });
    const pulse = await canvas(t);
    expect(await t.do("workspace.undo")).toMatchObject({ ok: true, body: { undo: 0, redo: 1 } });
    expect(await canvas(t)).toEqual(empty);
    expect(await t.do("workspace.redo")).toMatchObject({ ok: true, body: { undo: 1, redo: 0 } });
    expect(await canvas(t)).toEqual(pulse);
    expect(await t.do("workspace.redo")).toMatchObject(no("rc_unavailable", "no canvas change to redo"));
  });

  it("counts a batch as one step, and leaves no step of one that failed", async () => {
    const t = await setup();
    const open = (widget: string) => ({ op: "pane.open", widget });
    expect(await t.do("workspace.batch", { ops: [open("axe.pulse"), open("axe.tasks"), open("axe.fleet")] })).toMatchObject({ ok: true });
    expect(await t.do("workspace.batch", { ops: [open("axe.cost"), { op: "pane.close", paneId: "gone" }] })).toMatchObject({ ok: false });
    expect(await t.do("workspace.undo")).toMatchObject({ ok: true, body: { undo: 0, redo: 1 } });
  });

  it("saves the canvas, opens it later and lists it, but replaces and deletes none", async () => {
    const t = await setup();
    expect(await t.do("workspace.layouts.save", { name: "Morning" })).toMatchObject(no("rc_unavailable", "the canvas is empty"));
    await t.do("workspace.pane.open", { widget: "axe.pulse" });
    const pulse = await canvas(t);
    expect(await t.do("workspace.layouts.save", { name: " Morning " })).toMatchObject({ ok: true, body: { name: "Morning" } });
    expect(await t.do("workspace.layouts.save", { name: "morning" })).toMatchObject(no("rc_conflict", "a layout named Morning already", "the owner's"));
    expect((await t.state("workspace.layouts"))["workspace.layouts"]).toMatchObject([{ name: "Morning", tabs: 1 }]);
    await t.do("workspace.pane.open", { widget: "axe.tasks" });
    expect(await t.do("workspace.layouts.open", { name: "MORNING" })).toMatchObject({ ok: true, body: { name: "Morning" } });
    expect(await canvas(t)).toEqual(pulse);
    expect(await t.do("workspace.layouts.open", { name: "Evening" })).toMatchObject(no("rc_invalid", "no layout named Evening", "Morning"));
    expect(await t.do("workspace.layouts.delete", { name: "Morning" })).toMatchObject(no("rc_denied", "deleting"));
  });

  it("does not take back what the owner did after the bot", async () => {
    const t = await setup();
    const empty = await canvas(t);
    const undo = async () => {
      let r!: { ok: boolean };
      await act(async () => void (r = await t.host.undo()));
      return r;
    };
    await t.do("workspace.pane.open", { widget: "axe.pulse" });
    expect(await undo()).toMatchObject({ ok: true });
    expect(await canvas(t)).toEqual(empty);
    await t.do("workspace.pane.open", { widget: "axe.pulse" });
    await t.do("workspace.pane.open", { widget: "axe.tasks" });
    act(() => void fireEvent.click(document.querySelector<HTMLElement>('button[data-command="pane.close"]')!));
    const after = await canvas(t);
    expect(after).not.toEqual(empty);
    await undo();
    expect(await canvas(t)).toEqual(after);
    expect(document.body.textContent).toContain("You changed the canvas after that, so it was left as it is");
  });
});

describe("the owner's own way to the same commands", () => {
  const find = async (t: Setup, text: string) => {
    act(() => t.hud.getState().setCmdk(true));
    const input = document.querySelector<HTMLInputElement>('[data-control="cmdk-input"]')!;
    fireEvent.change(input, { target: { value: text } });
    await settle();
    return [...document.querySelectorAll<HTMLElement>('[data-command="search.pick"][role="option"]')];
  };
  const row = async (t: Setup, text: string, name: string) => (await find(t, text)).find((r) => r.textContent?.includes(name));

  it("saves, opens, replaces and deletes layouts in the dialog, and Undo brings the canvas back", async () => {
    const t = await setup();
    await t.do("workspace.pane.open", { widget: "axe.pulse" });
    const pulse = await canvas(t);
    fireEvent.click((await row(t, "layouts", "Canvas layouts"))!);
    const dialog = await screen.findByRole("dialog", { name: "Canvas layouts" });
    await eventually(() => expect(dialog.textContent).toContain("No layouts yet"));
    await t.user.type(within(dialog).getByRole("textbox", { name: "Layout name" }), "Morning{Enter}");
    await eventually(() => expect(within(dialog).getByRole("list", { name: "Saved layouts" }).textContent).toContain("1 tab, 1 pane"));
    // The same name again says Replace, so nothing is lost by surprise.
    await t.user.type(within(dialog).getByRole("textbox", { name: "Layout name" }), "morning");
    expect(within(dialog).getByRole("button", { name: "Replace" })).toBeTruthy();
    act(() => t.hud.getState().setLayouts(false));

    await t.do("workspace.pane.open", { widget: "axe.tasks" });
    const both = await canvas(t);
    fireEvent.click((await row(t, "morning", "Morning"))!);
    await settle();
    expect(await canvas(t)).toEqual(pulse);
    fireEvent.click((await row(t, "undo", "Undo canvas change"))!);
    await settle();
    expect(await canvas(t)).toEqual(both);

    act(() => t.hud.getState().setLayouts(true));
    const again = await screen.findByRole("dialog", { name: "Canvas layouts" });
    // The right-click menu of the row has what its buttons do.
    t.api.menuPick = { act: "delete" };
    fireEvent.contextMenu(await within(again).findByRole("button", { name: "Delete Morning" }));
    expect(t.api.calls.findLast((c) => c.method === "linkMenu")?.args).toEqual([{ does: ["open", "delete"] }]);
    const sure = await screen.findByRole("alertdialog", { name: "Delete Morning?" });
    await act(async () => void fireEvent.click(within(sure).getByRole("button", { name: "Delete" })));
    await eventually(() => expect(again.textContent).toContain("No layouts yet"));
  });

  it("says so when a layout cannot be saved", async () => {
    const t = await setup();
    act(() => t.hud.getState().setLayouts(true));
    const dialog = await screen.findByRole("dialog", { name: "Canvas layouts" });
    expect((within(dialog).getByRole("textbox", { name: "Layout name" }) as HTMLInputElement).disabled).toBe(true);
    act(() => t.hud.getState().setLayouts(false));
    await t.do("workspace.pane.open", { widget: "axe.pulse" });
    vi.spyOn(t.api, "setLayouts").mockResolvedValue({ ok: false, status: 400, error: "Saved layouts can take 512 KiB in all: delete one first" });
    act(() => t.hud.getState().setLayouts(true));
    await t.user.type(await screen.findByRole("textbox", { name: "Layout name" }), "Big{Enter}");
    expect((await screen.findByRole("alert")).textContent).toContain("delete one first");
    expect(await t.do("workspace.layouts.save", { name: "Big" })).toMatchObject(no("rc_unavailable", "delete one first"));
  });

  it("offers Undo in search only when there is something to undo", async () => {
    const t = await setup();
    expect(await row(t, "undo", "Undo canvas change")).toBeUndefined();
    act(() => t.hud.getState().setCmdk(false));
    await t.do("workspace.pane.open", { widget: "axe.pulse" });
    expect(await row(t, "undo", "Undo canvas change")).toBeTruthy();
  });
});

describe("clicking what has no entry of its own", () => {
  it("lists the buttons on screen and clicks the one that is meant", async () => {
    const t = await setup();
    await t.do("workspace.pane.open", { widget: "axe.pulse" });
    await settle();
    const { controls } = ((await t.do("ui.controls")) as { body: { controls: { command: string; label: string; disabled?: boolean }[] } }).body;
    expect(controls.length).toBeGreaterThan(0);
    // Never one that is the owner's, or that has an entry.
    const clickable = new Set(commandList().filter(([, c]) => c.rc?.includes("ui.click")).map(([id]) => id as string));
    expect(controls.filter((c) => !clickable.has(c.command))).toEqual([]);
    expect(controls.some((c) => /send|delete|allow|attach/i.test(c.label))).toBe(false);
  });

  it("refuses the owner's, the unknown, what has an entry and what is not on screen", async () => {
    const t = await setup();
    expect(await t.do("ui.click", { command: "message.send" })).toMatchObject(no("rc_denied", "always the owner's", "ask the owner"));
    expect(await t.do("ui.click", { command: "nope" })).toMatchObject(no("rc_invalid", "no command nope", "ui.controls"));
    expect(await t.do("ui.click", { command: "theme.toggle" })).toMatchObject(no("rc_invalid", "is not clicked", "settings.theme"));
    expect(await t.do("ui.click", { command: "preview.fit" })).toMatchObject(no("rc_occluded", "on screen"));
  });

  it("asks which of several, and leaves one that is off or under a dialog", async () => {
    const t = await setup();
    const clicked: string[] = [];
    const add = (label: string, off = false) => {
      const b = document.createElement("button");
      b.dataset.command = "preview.fit";
      b.textContent = label;
      b.disabled = off;
      b.onclick = () => clicked.push(label);
      document.body.append(b);
      return b;
    };
    const all = [add("Actual size"), add("Fit"), add("Off", true)];
    expect(await t.do("ui.click", { command: "preview.fit" })).toMatchObject(no("rc_invalid", "3 controls match", 'add label: "Actual size", "Fit", "Off"'));
    expect(await t.do("ui.click", { command: "preview.fit", label: "off" })).toMatchObject(no("rc_unavailable", "is off right now"));
    expect(await t.do("ui.click", { command: "preview.fit", label: "None" })).toMatchObject(no("rc_occluded", '"None"', '"Fit"'));
    expect(await t.do("ui.click", { command: "preview.fit", label: " fit " })).toMatchObject({ ok: true, body: { clicked: "Fit" } });
    await t.do("search.open");
    expect(await t.do("ui.click", { command: "preview.fit", label: "Fit" })).toMatchObject(no("rc_occluded", "on screen"));
    expect(clicked).toEqual(["Fit"]);
    all.forEach((b) => b.remove());
  });
});

describe("always the owner's", () => {
  // One name a bot might try for each, and the plain reason it gets.
  it.each([
    ["message.send", "sending a message as the owner"],
    ["chat.reply", "sending a message as the owner"],
    ["form.sealed.fill", "passwords and sealed forms"],
    ["settings.password", "passwords and sealed forms"],
    ["rc.allow", "remote control's own permissions"],
    ["settings.remote.enabled", "remote control's own permissions"],
    ["settings.privacy.usage", "privacy choices"],
    ["chat.delete", "deleting"],
    ["workspace.layouts.delete", "deleting"],
    ["settings.updates.install", "installing updates"],
    ["settings.updates.download", "installing updates"],
    ["profile.switch", "switching the profile"],
  ])("%s is refused: %s", async (path, reason) => {
    const t = await setup();
    const before = t.api.calls.length;
    expect(await t.do(path, {})).toMatchObject(no("rc_denied", reason));
    expect(await t.set({ [path]: true })).toMatchObject(no("rc_denied", reason));
    expect(t.api.calls.slice(before).filter((c) => !/^(get|list)/.test(c.method))).toEqual([]);
  });

  it.each(commandList().flatMap(([id, c]) => (c.owner ? [[id, c.owner] as const] : [])))("no click reaches %s", async (command, reason) => {
    const { clickControl } = await import("../renderer/rc-click");
    const b = document.createElement("button");
    b.dataset.command = command;
    b.onclick = () => expect.unreachable();
    document.body.append(b);
    expect(clickControl({ command })).toMatchObject(no("rc_denied", `${reason} is always the owner's`));
    b.remove();
  });
});

describe("Inbox remote control", () => {
  it("supports inbox.open, inbox.close, owner-only inbox.state, and keeps RC-opened items unread until used", async () => {
    const api = new MockApi();
    const now = new Date().toISOString();
    api.state = { ...api.state, capabilities: ["chat_ws_user", "chat_ws_topics", "chat_threads", "inbox"] };
    api.inbox = {
      count: 1,
      next: null,
      groups: [
        {
          group: "task:42",
          kind: "task",
          name: "January price list",
          new: 1,
          state: "escalated",
          waiting: true,
          more: false,
          events: [
            {
              id: 201,
              principal: "owner",
              kind: "task.escalated",
              origin_channel: "",
              source_ref: "task:42",
              title: "January price list",
              body: "Keep old rate?",
              severity: "high",
              data: { task_id: 42, question: "Keep old rate?" },
              created_at: now,
              read_at: null,
            },
          ],
        },
      ],
    };
    const t = await setup(api);

    // inbox.state is private (owner-only): bot gets rc_denied
    const botShow = await t.host.handle({
      rid: 900,
      actor: bot,
      verb: "show",
      body: { paths: ["inbox.state"] },
    });
    expect(botShow).toMatchObject({ ok: false, error: { code: "rc_denied" } });

    // Owner can read inbox.state
    let ownerShow!: RcResult;
    await act(async () => {
      ownerShow = await t.host.handle({
        rid: 901,
        actor: { principal: "owner", kind: "owner" },
        verb: "show",
        body: { paths: ["inbox.state"] },
      });
    });
    expect(ownerShow).toMatchObject({
      ok: true,
      body: { state: { "inbox.state": { open: false, count: 1, archived: false, selected: null, opened: null, unfolded: [] } } },
    });

    // Bot can open Inbox and open group task:42 without marking it read
    expect(await t.do("inbox.open", { group: "task:42" })).toMatchObject({ ok: true, body: { open: true, group: "task:42" } });
    expect(t.hud.getState().railTab).toBe("inbox");
    expect(t.hud.getState().inboxSelectedGroup).toBe("task:42");
    expect(t.hud.getState().preview).toMatchObject({ kind: "task", taskId: 42 });
    // Still unread! Pending RC read is armed, readInbox was NOT called.
    expect(t.hud.getState().pendingRcRead).toMatchObject({ group: "task:42", upto: 201 });
    expect(api.calls.filter((c) => c.method === "hubAction" && (c.args[0] as { type?: string })?.type === "readInbox")).toHaveLength(0);

    // inbox.close returns to Bots and clears pendingRcRead
    expect(await t.do("inbox.close", {})).toMatchObject({ ok: true, body: { open: false } });
    expect(t.hud.getState().railTab).toBe("bots");
    expect(t.hud.getState().pendingRcRead).toBeNull();
  });
});
