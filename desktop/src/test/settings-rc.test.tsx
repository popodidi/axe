// @vitest-environment jsdom
/**
 * Settings over remote control, end to end in one process: the real RcHost
 * (policy, schemas, attribution, undo) drives the real renderer on a
 * MockApi, whose subscriptions and sinks stand in for the server.
 */
import { act, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { RcHost } from "../main/rc/rc-host";
import { RcUiChannel } from "../main/rc/rc-ui-channel";
import { validate } from "../shared/ipc";
import type { NotificationPrefs } from "../shared/profiles";
import { rcEntries, type RcResult, type RcWatchEvent } from "../shared/rc";
import { SETTINGS_SECTIONS } from "../shared/settings-sections";
import { clickControl } from "../renderer/rc-click";
import { requestRuntimes } from "../renderer/settings-request";
import { MockApi, runtimeOf } from "./mock-api";
import { eventually, mountApp } from "./render";
import { openSettings, rail } from "./settings";

const owner = { principal: "owner", kind: "owner" as const, run: null };
const bot = (run: number) => ({ principal: "bot:cos", kind: "bot" as const, run });

async function setup(api = new MockApi(), mac = true) {
  const channel = new RcUiChannel((id, call) => (api.emitRcCall(id, call), true));
  const setPrefs = (patch: Partial<NotificationPrefs>) => {
    const app = api.profiles.app;
    api.setProfiles({ app: { ...app, notifications: { ...app.notifications, ...patch } } });
  };
  const host = new RcHost({
    ui: (call) => channel.call(call),
    info: () => ({ client_id: "c1", name: "test-mac", app_version: "0.1.0" }),
    notifications: { get: () => api.profiles.app.notifications, set: setPrefs },
    ...(mac && { appIcon: { get: () => api.profiles.app.appIcon, set: (appIcon) => api.setProfiles({ app: { ...api.profiles.app, appIcon } }) } }),
  });
  // As over IPC: a copy, and only what Main lets through.
  api.rcReply = (id, reply) => {
    const [rid, said] = validate.rcReply(id, structuredClone(reply));
    channel.reply(rid, said);
  };
  api.rcState = (patch) => host.notify(patch);
  const app = mountApp(api);
  await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());

  type Actor = typeof owner | ReturnType<typeof bot>;
  const run = async (f: () => Promise<RcResult>) => {
    let r!: RcResult;
    await act(async () => void (r = await f()));
    return r;
  };
  const set = (body: Record<string, unknown>, actor: Actor = owner) => run(() => host.handle({ rid: 1, actor, verb: "set", body }));
  const act_ = (path: string, body: unknown = {}, actor: Actor = owner) => run(() => host.handle({ rid: 1, actor, verb: "do", path, body }));
  const show = (paths: string[], actor: Actor = owner) => run(() => host.handle({ rid: 1, actor, verb: "show", body: { paths } }));
  const state = async (paths: string[]) => ((await show(paths)) as { body: { state: Record<string, unknown> } }).body.state;
  const said = () => host.driveView().lastChange?.summary;
  return { api, host, set, do: act_, show, state, said, ...app };
}
const dialog = () => screen.queryByRole("dialog", { name: "Settings" });
const shown = () => rail(dialog()!).querySelector("[aria-current]")?.textContent;
const rule = (api: MockApi, kind: string, id = "*") => api.subscriptions.find((s) => s.target_kind === kind && s.target_id === id)?.wake;

describe("settings.open and settings.close", () => {
  it("opens every section the dialog has, also over an open one, and closes", async () => {
    const t = await setup();
    for (const [section, title] of SETTINGS_SECTIONS) {
      expect(await t.do("settings.open", { section })).toMatchObject({ ok: true, body: { changed: `opened Settings on ${title}`, window: { over: `settings:${section}` } } });
      expect(shown()).toBe(title);
      expect(t.said()).toBe(`opened Settings on ${title}`);
    }
    expect(within(rail(dialog()!)).getAllByRole("button").map((b) => b.textContent)).toEqual(SETTINGS_SECTIONS.map(([, title]) => title));
    expect(await t.do("settings.close")).toMatchObject({ ok: true, body: { window: { over: null } } });
    await eventually(() => expect(dialog()).toBeNull());
    expect(await t.do("settings.open", { section: "keys" })).toMatchObject({ ok: false, error: { code: "rc_invalid" } });
    expect(await t.do("settings.open")).toMatchObject({ ok: false, error: { code: "rc_invalid" } });
  });

  it("leads the names of the old Local Node and Speech-to-Text tabs to their pages", async () => {
    const t = await setup();
    const page = () => dialog()!.querySelector('[data-testid="nodes"]')?.getAttribute("data-page");
    expect(await t.do("settings.open", { section: "node" })).toMatchObject({ ok: true, body: { changed: "opened Settings on Nodes", window: { over: "settings:nodes" } } });
    expect(shown()).toBe("Nodes");
    expect(page()).toBe("detail");
    expect(await t.do("settings.open", { section: "speech" })).toMatchObject({ ok: true, body: { window: { over: "settings:nodes" } } });
    expect(page()).toBe("part");
    // Its own name starts at the list.
    await t.do("settings.open", { section: "nodes" });
    expect(page()).toBe("list");
  });

  it("leaves the owner's runtime login alone", async () => {
    const api = new MockApi();
    api.nodes = [{ name: "office-mini", state: "active", connected: true }] as typeof api.nodes;
    api.runtimes = [runtimeOf("codex", "codex-1", false)];
    const t = await setup(api);
    await act(async () => requestRuntimes({ k: "login", name: "codex-1", node: "office-mini" }));
    await screen.findByTestId("device-code");
    for (const section of ["runtimes", "general"]) expect(await t.do("settings.open", { section })).toMatchObject({ ok: false, error: { code: "rc_unavailable" } });
    expect(await t.do("settings.close")).toMatchObject({ ok: false, error: { code: "rc_unavailable" } });
    expect(clickControl({ command: "runtime.view", label: "Runtimes" })).toMatchObject({ ok: false });
    // Also with the key shown, a bot's picture has the login blacked out.
    expect(screen.getByTestId("device-code").closest("[data-sealed-form]")).toBeTruthy();
    expect(shown()).toBe("Runtimes");
    await t.user.click(within(screen.getByTestId("runtimes")).getByRole("button", { name: "Runtimes" }));
    expect(await t.do("settings.close")).toMatchObject({ ok: true });
  });

  it("goes back to a section the owner left, and keeps the owner's unsaved edits", async () => {
    const t = await setup();
    await t.do("settings.open", { section: "connection" });
    const name = () => within(dialog()!).getByRole("textbox", { name: "Profile name" }) as HTMLInputElement;
    await t.user.type(name(), " edited");
    const typed = name().value;
    await t.do("settings.open", { section: "voice" });
    expect(shown()).toBe("Voice");
    expect(await t.do("settings.close")).toMatchObject({ ok: false, error: { code: "rc_unavailable", message: "Settings has unsaved edits" } });
    await t.do("settings.open", { section: "connection" });
    expect(name().value).toBe(typed);
    await t.user.click(within(rail(dialog()!)).getByRole("button", { name: "CLI" }));
    await t.do("settings.open", { section: "connection" });
    expect(shown()).toBe("Connection");
  });
});

describe("settings.appIcon", () => {
  it("is set like the theme: the bot asks once, the change is told and Undo puts it back", async () => {
    const t = await setup();
    expect(await t.set({ "settings.appIcon": "dark" }, bot(9))).toMatchObject({ ok: false, error: { code: "rc_consent_pending" } });
    expect(t.api.profiles.app.appIcon).toBe("light");
    act(() => void t.host.respondConsent(t.host.driveView().prompt!.id, "allow_run"));
    expect(await t.set({ "settings.appIcon": "dark" }, bot(9))).toMatchObject({ ok: true });
    expect(t.api.profiles.app.appIcon).toBe("dark");
    expect(t.said()).toBe("switched to the dark app icon");
    await act(async () => void (await t.host.undo(t.host.driveView().lastChange!.id)));
    expect(t.api.profiles.app.appIcon).toBe("light");
    expect(await t.set({ "settings.appIcon": "blue" })).toMatchObject({ ok: false, error: { code: "rc_invalid" } });
  });

  it("is refused where there is no Dock, and nothing else of the change applies", async () => {
    const t = await setup(new MockApi(), false);
    expect(await t.set({ "settings.notifications.sound": "subtle", "settings.appIcon": "dark" })).toMatchObject({ ok: false, error: { code: "rc_unavailable" } });
    expect(t.api.profiles.app).toMatchObject({ appIcon: "light", notifications: { sound: "silent" } });
  });
});

describe("settings.rules", () => {
  it("reads and sets each control of the section, told with its new value", async () => {
    const t = await setup();
    const names = t.api.bots.filter((b) => !b.archived).map((b) => b.name);
    expect(await t.state(["settings.rules"])).toEqual({
      "settings.rules.chats": "mute",
      "settings.rules.botChats": false,
      "settings.rules.bots": Object.fromEntries(names.map((n) => [n, "default"])),
      "settings.rules.escalations": false,
      "settings.rules.doneTasks": false,
      "settings.rules.newTasks": false,
      "settings.rules.serviceFailures": false,
      "settings.rules.routineFailures": false,
      "settings.rules.axe": true,
      "settings.rules.serverNotices": "telegram",
      "settings.rules.telegram": false,
      "settings.rules.telegramBot": names[0],
      "settings.rules.telegramDelay": 300,
    });
    const cases: [string, unknown, string][] = [
      ["chats", "mentions", "set notifications for every chat to @ Mentions"],
      ["botChats", true, "turned bot-to-bot chat notifications on"],
      ["escalations", true, "turned escalation notifications on"],
      ["doneTasks", true, "turned done task notifications on"],
      ["newTasks", true, "turned new task notifications on"],
      ["serviceFailures", true, "turned service failure notifications on"],
      ["routineFailures", true, "turned routine failure notifications on"],
      ["serverNotices", "both", "set server notices to Axe Desktop and Telegram"],
      ["axe", false, "turned notifications in Axe off"],
      ["telegram", true, "turned the Telegram fallback on"],
      ["telegramBot", names[1], `set the Telegram fallback to send through ${names[1]}`],
      ["telegramDelay", 900, "set the Telegram fallback to send after 15 min unread"],
    ];
    for (const [name, value, text] of cases) {
      const path = `settings.rules.${name}`;
      expect(await t.set({ [path]: value }), name).toMatchObject({ ok: true, body: { state: { [path]: value } } });
      expect((await t.state([path]))[path], name).toEqual(value);
      expect(t.said()).toBe(text);
    }
    expect(rule(t.api, "chat")).toEqual(["mention", "observed"]);
    expect(rule(t.api, "all")).toEqual(["escalated", "done", "new"]);
    expect(rule(t.api, "service")).toEqual(["failed", "crash_loop"]);
    expect(rule(t.api, "routine")).toEqual(["failed"]);
    expect(t.api.sinks).toEqual([
      { sink: "desktop", enabled: false, config: { server_notices: "both" } },
      { sink: "telegram", enabled: true, config: { bot: names[1], delay_seconds: 900 } },
    ]);
    // A bot's own rule: named alone, the others keep theirs; default drops it.
    await t.set({ "settings.rules.bots": { [names[0]]: "mute" } });
    expect(t.said()).toBe(`set notifications from ${names[0]} to Mute`);
    await t.set({ "settings.rules.bots": { [names[1]]: "mentions" } });
    expect(rule(t.api, "bot", names[0])).toEqual([]);
    expect(rule(t.api, "bot", names[1])).toEqual(["mention"]);
    await t.set({ "settings.rules.bots": { [names[0]]: "default" } });
    expect(rule(t.api, "bot", names[0])).toBeUndefined();
    expect(rule(t.api, "bot", names[1])).toEqual(["mention"]);
  });

  it("keeps rules and events set elsewhere", async () => {
    const api = new MockApi();
    const elsewhere = [
      { principal: "owner", target_kind: "label", target_id: "infra", wake: ["escalated"] },
      { principal: "owner", target_kind: "service", target_id: "web", wake: [] },
    ];
    api.subscriptions = [
      ...elsewhere,
      { principal: "owner", target_kind: "all", target_id: "*", wake: ["pending", "done"] },
      { principal: "owner", target_kind: "service", target_id: "*", wake: ["started", "failed"] },
    ];
    const t = await setup(api);
    await t.set({ "settings.rules.newTasks": true, "settings.rules.doneTasks": false, "settings.rules.serviceFailures": false, "settings.rules.chats": "all" });
    expect(api.subscriptions).toEqual(expect.arrayContaining(elsewhere));
    expect(rule(api, "all")).toEqual(["pending", "new"]);
    expect(rule(api, "service")).toEqual(["started"]);
    // Each value is told, however many a call has.
    expect(t.said()).toContain("turned new task notifications on; turned done task notifications off; turned service failure notifications off");
  });

  it("refuses a bad value with a clear error, and changes nothing then", async () => {
    const t = await setup();
    const invalid = async (body: Record<string, unknown>, message: string) => {
      expect(await t.set(body)).toMatchObject({ ok: false, error: { status: 400, code: "rc_invalid", message: expect.stringContaining(message) } });
    };
    const before = structuredClone([t.api.subscriptions, t.api.sinks]);
    await invalid({ "settings.rules.telegramBot": "nobody", "settings.rules.chats": "all" }, "unknown bot nobody");
    await invalid({ "settings.rules.bots": { nobody: "mute" }, "settings.rules.axe": false }, "unknown bot nobody");
    await invalid({ "settings.rules.bots": { cos: "loud" } }, "default, all, mentions, mute");
    await invalid({ "settings.rules.bots": {} }, "settings.rules.bots");
    await invalid({ "settings.rules.telegramDelay": 90_000 }, "0, 300, 900, 3600");
    await invalid({ "settings.rules.telegramDelay": -1 }, "0, 300, 900, 3600");
    await invalid({ "settings.rules.telegram": "off" }, "boolean");
    await invalid({ "settings.rules.chats": "mute", "workspace.focus": "gone" }, "gone");
    t.api.bots = [];
    await invalid({ "settings.rules.telegram": true }, "needs a bot");
    expect([t.api.subscriptions, t.api.sinks]).toEqual(before);
    expect(t.host.driveView().lastChange).toBeNull();
  });

  it("updates an open section at once, and a watcher hears the owner's change there", async () => {
    const t = await setup();
    const d = await openSettings(t.user, "Notification Rules");
    const telegram = (await within(d).findByRole("switch", { name: "Telegram fallback" })) as HTMLInputElement;
    await t.set({ "settings.rules.telegram": true });
    expect(telegram.checked).toBe(true);
    const events: RcWatchEvent[] = [];
    await act(() => t.host.watch({ sid: 1, actor: owner, paths: ["settings.rules.telegram"] }, (e) => events.push(e)));
    await t.user.click(telegram);
    await eventually(() => expect(events.at(-1)).toMatchObject({ type: "patch", patch: { "settings.rules.telegram": false } }));
  });

  it("puts the rules back with Undo, unless the owner changed them since", async () => {
    const t = await setup();
    await t.set({ "settings.rules.bots": { cos: "mute" }, "settings.rules.escalations": true });
    await act(async () => void (await t.host.undo(t.host.driveView().lastChange!.id)));
    expect(t.api.subscriptions).toEqual([]);
    await t.set({ "settings.rules.chats": "all" });
    const { id } = t.host.driveView().lastChange!;
    t.api.subscriptions = [{ principal: "owner", target_kind: "chat", target_id: "*", wake: ["mention"] }];
    await act(async () => void (await t.host.undo(id)));
    expect(rule(t.api, "chat")).toEqual(["mention"]);
  });

  it("tells the owner what did change when the server fails halfway", async () => {
    const t = await setup();
    t.api.setNotificationSink = vi.fn(async () => ({ ok: false as const, status: 503, error: "down" }));
    const r = await t.set({ "settings.rules.escalations": true, "settings.rules.axe": false });
    expect(r).toMatchObject({ ok: false, error: { code: "rc_unavailable", message: expect.stringContaining("down") } });
    expect(rule(t.api, "all")).toEqual(["escalated"]);
    expect(t.said()).toBe("turned escalation notifications on");
  });

  it("leaves the rules out of a whole read when the server does not give them", async () => {
    const t = await setup();
    t.api.getNotificationRules = async () => ({ ok: false, status: 403, error: "not the owner" });
    const all = await t.state([]);
    expect(all).toHaveProperty(["companion.form"]);
    expect(Object.keys(all).filter((k) => k.startsWith("settings.rules"))).toEqual([]);
    expect(await t.show(["settings.rules.chats"])).toMatchObject({ ok: false, error: { code: "rc_unavailable" } });
  });
});

describe("settings.notifications", () => {
  it("reads and sets each control of the panel, which follows at once", async () => {
    const t = await setup();
    const P = "settings.notifications.";
    expect(await t.state(["settings.notifications"])).toEqual({ [`${P}sound`]: "silent", [`${P}quietWhenViewing`]: true, [`${P}preview`]: true, [`${P}badge`]: true, [`${P}mute`]: "off" });
    await t.do("settings.open", { section: "notifications" });
    const cases: [string, unknown, string][] = [
      ["sound", "subtle", "set the notification sound to Subtle"],
      ["quietWhenViewing", false, "turned quiet when viewing the chat off"],
      ["preview", false, "turned message previews off"],
      ["badge", false, "turned the unread count off"],
    ];
    for (const [name, value, text] of cases) {
      expect(await t.set({ [P + name]: value })).toMatchObject({ ok: true, body: { state: { [P + name]: value } } });
      expect(t.said()).toBe(text);
    }
    expect(t.api.profiles.app.notifications).toMatchObject({ sound: "subtle", quietWhenViewing: false, preview: false, badge: false });
    expect((within(dialog()!).getByRole("switch", { name: "Show message preview" }) as HTMLInputElement).checked).toBe(false);

    await t.set({ [`${P}mute`]: "hour" });
    const until = t.api.profiles.app.notifications.mutedUntil!;
    expect(Math.abs(until - Date.now() - 3600_000)).toBeLessThan(60_000);
    expect((await t.state([`${P}mute`]))[`${P}mute`]).toBe(new Date(until).toISOString());
    expect(t.said()).toMatch(/^muted this Mac until /);
    expect(within(dialog()!).getByRole("button", { name: "Unmute" })).toBeTruthy();
    await t.set({ [`${P}mute`]: "off" });
    expect(t.api.profiles.app.notifications.mutedUntil).toBeNull();
    expect(t.said()).toBe("unmuted this Mac");
    // Undo puts the earlier mute back, to the millisecond.
    await act(async () => void (await t.host.undo(t.host.driveView().lastChange!.id)));
    expect(t.api.profiles.app.notifications.mutedUntil).toBe(until);

    for (const bad of [{ mute: "year" }, { mute: 1 }, { sound: "loud" }, { badge: 1 }]) {
      const [[k, v]] = Object.entries(bad);
      expect(await t.set({ [P + k]: v })).toMatchObject({ ok: false, error: { code: "rc_invalid" } });
    }
  });
});

describe("a bot's grant", () => {
  const off = { "settings.rules.axe": false };
  const on = { "settings.rules.axe": true };
  const pending = { ok: false, error: { code: "rc_consent_pending" } };
  const answer = (host: RcHost, decision: "allow_once" | "allow_run" | "deny") => act(async () => void host.respondConsent(host.driveView().prompt!.id, decision));

  it("changes nothing without one; Allow once covers exactly one change", async () => {
    const t = await setup();
    expect(await t.set(off, bot(1))).toMatchObject(pending);
    expect(t.host.driveView().prompt).toMatchObject({ kind: "request", detail: "settings.rules.axe = false" });
    expect(t.api.sinks[0].enabled).toBe(true);
    await answer(t.host, "allow_once");
    expect(await t.set(on, bot(1))).toMatchObject(pending);
    await answer(t.host, "deny");
    expect(await t.set(off, bot(1))).toMatchObject({ ok: false, error: { code: "rc_ended" } });
    expect(t.api.sinks[0].enabled).toBe(true);

    expect(await t.set(off, bot(2))).toMatchObject(pending);
    await answer(t.host, "allow_once");
    expect(await t.set(off, bot(2))).toMatchObject({ ok: true });
    expect(t.api.sinks[0].enabled).toBe(false);
    expect(t.host.driveView().lastChange).toMatchObject({ actor: "cos", summary: "turned notifications in Axe off", oneShot: true, canUndo: true });
    expect(await t.set(on, bot(2))).toMatchObject(pending);
    expect(t.api.sinks[0].enabled).toBe(false);
  });

  it("Allow this run covers opening Settings and several changes", async () => {
    const t = await setup();
    expect(await t.do("settings.open", { section: "rules" }, bot(3))).toMatchObject(pending);
    await answer(t.host, "allow_run");
    expect(await t.do("settings.open", { section: "rules" }, bot(3))).toMatchObject({ ok: true });
    for (const body of [off, on, { "settings.rules.chats": "all" }, { "settings.notifications.sound": "subtle" }]) expect(await t.set(body, bot(3))).toMatchObject({ ok: true });
    expect(await t.do("settings.close", {}, bot(3))).toMatchObject({ ok: true });
    expect(t.host.driveView()).toMatchObject({ prompt: null, driver: { bot: "cos", changes: 6 } });
  });

  it("reaches no other setting: remote control, connection, keys, node, CLI and installing updates have no path", async () => {
    const t = await setup();
    await t.set(off, bot(4));
    await answer(t.host, "allow_run");
    const settable = rcEntries().filter((e) => e.scope === "settings" && !e.action && e.kind !== "read").map((e) => e.name);
    expect(settable.filter((n) => !/^settings\.(rules|notifications)\./.test(n))).toEqual(["companion.side", "settings.appIcon", "settings.theme", "settings.voice.language", "settings.voice.microphone", "settings.voice.model"]);
    const rc = structuredClone(t.api.profiles.app.rc);
    for (const path of ["settings.remote.enabled", "settings.rc.allowedBots", "rc.enabled", "settings.connection.apiKey", "settings.connection.url", "settings.node.enabled", "settings.cli.path", "settings.updates.channel", "settings.notifications.offerDismissed"]) {
      // The owner's own things say so; the rest are just not there.
      const code = /^(settings\.(remote|rc)|rc)\./.test(path) ? "rc_denied" : "rc_unknown";
      expect(await t.set({ [path]: true }, bot(4)), path).toMatchObject({ ok: false, error: { code } });
      expect(await t.show([path], bot(4)), path).toMatchObject({ ok: false, error: { code } });
    }
    expect(await t.set({ "rc.leases": [] }, bot(4))).toMatchObject({ ok: false, error: { code: "rc_denied" } });
    expect(t.api.profiles.app.rc).toEqual(rc);
  });
});
