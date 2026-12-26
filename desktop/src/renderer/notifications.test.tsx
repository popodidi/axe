// @vitest-environment jsdom
/**
 * Notifications in the real renderer on a MockApi: the opt-in card (Main
 * decides when; Enable writes the defaults, Not now hides it on this
 * Mac), the chats the window reports as viewed (none collapsed), a
 * clicked notification opening its chat, and reading marking read only
 * while the window has focus.
 */
import { act, fireEvent, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { MockApi } from "../test/mock-api";
import { eventually, mountApp } from "../test/render";
import { openSettings } from "../test/settings";

describe("notifications", () => {
  it("offers to turn them on; Enable writes the defaults through Main", async () => {
    const api = new MockApi();
    api.notifyOffer = true;
    const { user } = mountApp(api);
    const card = await screen.findByTestId("notify-offer");
    await user.click(within(card).getByRole("button", { name: "Enable notifications" }));
    expect(api.notifyEnabled).toBe(true);
    await eventually(() => expect(screen.queryByTestId("notify-offer")).toBeNull());
  });

  it("waits for the first answer: a bot's message asks Main again, the owner's does not", async () => {
    const api = new MockApi();
    api.notifyLater = true;
    mountApp(api);
    const asked = () => api.calls.filter((c) => c.method === "notificationOffer").length;
    await eventually(() => expect(asked()).toBeGreaterThan(0));
    const before = asked();
    await act(async () => void api.say(1, "owner", "hello"));
    expect(asked()).toBe(before);
    expect(screen.queryByTestId("notify-offer")).toBeNull();
    api.notifyOffer = true;
    await act(async () => void api.say(1, "bot:cos", "Hello."));
    expect(await screen.findByTestId("notify-offer")).toBeTruthy();
    expect(asked()).toBe(before + 1);
  });

  it("Not now hides it on this Mac", async () => {
    const api = new MockApi();
    api.notifyOffer = true;
    const { user } = mountApp(api);
    const card = await screen.findByTestId("notify-offer");
    await user.click(within(card).getByRole("button", { name: "Not now" }));
    expect(api.profiles.app.notifications.offerDismissed).toBe(true);
    expect(screen.queryByTestId("notify-offer")).toBeNull();
    mountApp(api);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    expect(screen.queryByTestId("notify-offer")).toBeNull();
  });

  it("sits in the chat's own layout in full chat, over the canvas in side chat", async () => {
    const api = new MockApi();
    api.notifyOffer = true;
    const { hud } = mountApp(api);
    const card = await screen.findByTestId("notify-offer");
    expect(card.closest('[data-testid="chat-surface"]')).toBeNull();
    act(() => hud.getState().setForm("full"));
    await eventually(() => expect(screen.getByTestId("notify-offer").closest('[data-testid="chat-surface"]')).toBeTruthy());
    expect(screen.getAllByTestId("notify-offer")).toHaveLength(1);
  });

  it("reports the chat it shows, none hidden; a click in Main opens the chat", async () => {
    const api = new MockApi();
    const { hud } = mountApp(api);
    await eventually(() => expect(api.viewing).toEqual([1]));
    act(() => hud.getState().hide());
    await eventually(() => expect(api.viewing).toEqual([]));
    act(() => api.clickNotification({ kind: "chat", chatId: 1, threadId: null }));
    await eventually(() => expect(hud.getState().form).toBe("side"));
    expect(api.viewing).toEqual([1]);
  });

  it("opens Runtimes from a runtime notice", async () => {
    const api = new MockApi();
    mountApp(api);
    await eventually(() => expect(api.viewing).toEqual([1]));
    act(() => api.clickNotification({ kind: "ref", ref: "page:runtimes" }));
    await eventually(() => expect(api.calls.find((c) => c.method === "browserMount")?.args[1]).toMatchObject({ url: "http://127.0.0.1:8790/settings?section=runtimes" }));
  });

  it("marks read only while the window has focus", async () => {
    const api = new MockApi();
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    mountApp(api);
    await eventually(() => expect(document.querySelector("article")).toBeTruthy());
    act(() => void api.say(1, "bot:cos", "while away"));
    await eventually(() => expect(document.body.textContent).toContain("while away"));
    expect(api.calls.filter((c) => c.method === "markRead")).toEqual([]);
    focus.mockReturnValue(true);
    act(() => void window.dispatchEvent(new Event("focus")));
    await eventually(() => expect(api.calls.some((c) => c.method === "markRead")).toBe(true));
    focus.mockRestore();
  });
});

describe("Settings: notifications", () => {
  it("routes server notices independently of the Telegram fallback", async () => {
    const api = new MockApi();
    const { user } = mountApp(api);
    const dialog = await openSettings(user, "Notification Rules");
    const group = await within(dialog).findByRole("radiogroup", { name: "Server notices" });
    const choice = (name: string) => within(group).getByRole("radio", { name }) as HTMLInputElement;
    expect(choice("Telegram").checked).toBe(true);
    for (const [label, value] of [["Axe Desktop", "desktop"], ["Both", "both"], ["Telegram", "telegram"]]) {
      await user.click(choice(label));
      await eventually(() => expect(choice(label).checked && !choice(label).disabled).toBe(true));
      expect(api.sinks[0].config.server_notices).toBe(value);
      expect(api.sinks[1].enabled).toBe(false);
    }
  });

  it("Notification Rules edits the owner's subscriptions on the server", async () => {
    const api = new MockApi();
    api.subscriptions = [
      { principal: "owner", target_kind: "chat", target_id: "*", wake: ["message", "mention"] },
      { principal: "owner", target_kind: "label", target_id: "infra", wake: ["escalated"] },
    ];
    const { user } = mountApp(api);
    const dialog = await openSettings(user, "Notification Rules");
    const chats = await within(dialog).findByRole("radiogroup", { name: "Every chat" });
    expect((within(chats).getByRole("radio", { name: "All" }) as HTMLInputElement).checked).toBe(true);
    expect(within(dialog).getByText("label infra: escalated")).toBeTruthy();
    await user.click(within(chats).getByRole("radio", { name: "@ Mentions" }));
    await eventually(() => expect(api.subscriptions.find((s) => s.target_kind === "chat")?.wake).toEqual(["mention"]));
    // One bot muted; Default drops its rule again.
    const radio = (group: string, name: string) => within(within(dialog).getByRole("radiogroup", { name: group })).getByRole("radio", { name }) as HTMLInputElement;
    const sw = (name: string) => within(dialog).getByRole("switch", { name }) as HTMLInputElement;
    // Each change reloads the rules; the next waits for the section to show it.
    await eventually(() => expect(radio("Every chat", "@ Mentions").checked).toBe(true));
    await user.click(radio("Bot cos", "Mute"));
    await eventually(() => expect(api.subscriptions.find((s) => s.target_kind === "bot")).toMatchObject({ target_id: "cos", wake: [] }));
    await eventually(() => expect(radio("Bot cos", "Mute").checked && !radio("Bot cos", "Mute").disabled).toBe(true));
    await user.click(radio("Bot cos", "Default"));
    await eventually(() => expect(api.subscriptions.some((s) => s.target_kind === "bot")).toBe(false));
    // Work: escalations on, then off removes the rule.
    await eventually(() => expect(radio("Bot cos", "Default").checked).toBe(true));
    await user.click(sw("Escalations and decisions"));
    await eventually(() => expect(api.subscriptions.find((s) => s.target_kind === "all")?.wake).toEqual(["escalated"]));
    await eventually(() => expect(sw("Escalations and decisions").checked).toBe(true));
    await user.click(sw("Escalations and decisions"));
    await eventually(() => expect(api.subscriptions.some((s) => s.target_kind === "all")).toBe(false));
    await eventually(() => expect(sw("Escalations and decisions").checked).toBe(false));
    await user.click(sw("Service failures"));
    await eventually(() => expect(api.subscriptions.find((s) => s.target_kind === "service")?.wake).toEqual(["failed", "crash_loop"]));
    // Telegram fallback through the first bot, after 5 minutes.
    await eventually(() => expect(sw("Service failures").checked).toBe(true));
    await user.click(sw("Telegram fallback"));
    await eventually(() => expect(api.sinks[1]).toEqual({ sink: "telegram", enabled: true, config: { bot: "cos", delay_seconds: 300 } }));
    expect(await within(dialog).findByRole("combobox", { name: "Telegram delay" })).toBeTruthy();
  });

  it("switches done and new tasks apart, keeping the rule's other events", async () => {
    const api = new MockApi();
    const rule = () => api.subscriptions.find((s) => s.target_kind === "all")?.wake;
    api.subscriptions = [{ principal: "owner", target_kind: "all", target_id: "*", wake: ["escalated", "blocked"] }];
    const { user } = mountApp(api);
    const dialog = await openSettings(user, "Notification Rules");
    const work = await within(dialog).findByRole("region", { name: "Work" });
    const sw = (name: string) => within(work).getByRole("switch", { name }) as HTMLInputElement;
    const shown = () => ["Escalations and decisions", "Done tasks", "New tasks"].map((n) => sw(n).checked);
    expect(within(work).getAllByRole("switch").map((s) => document.getElementById(s.getAttribute("aria-labelledby")!)?.textContent)).toEqual([
      "Escalations and decisions",
      "Done tasks",
      "New tasks",
      "Service failures",
      "Routine failures",
    ]);
    expect(shown()).toEqual([true, false, false]);
    await user.click(sw("Done tasks"));
    await eventually(() => expect(shown()).toEqual([true, true, false]));
    expect(rule()).toEqual(["escalated", "blocked", "done"]);
    await user.click(sw("New tasks"));
    await eventually(() => expect(shown()).toEqual([true, true, true]));
    await user.click(sw("Done tasks"));
    await eventually(() => expect(shown()).toEqual([true, false, true]));
    expect(rule()).toEqual(["escalated", "blocked", "new"]);
    // Set from the CLI since the section loaded, and two switches at once: nothing is lost.
    api.subscriptions = [{ principal: "owner", target_kind: "all", target_id: "*", wake: ["pending", "new"] }];
    fireEvent.click(sw("New tasks"));
    fireEvent.click(sw("Done tasks"));
    await eventually(() => expect(rule()).toEqual(["pending", "done"]));
    // The last event takes the rule with it.
    api.subscriptions = [{ principal: "owner", target_kind: "all", target_id: "*", wake: ["done"] }];
    await eventually(() => expect(shown()).toEqual([false, true, false]));
    await user.click(sw("Done tasks"));
    await eventually(() => expect(rule()).toBeUndefined());
  });

  it("Axe Desktop → Notifications sets how this Mac shows them", async () => {
    const api = new MockApi();
    const { user } = mountApp(api);
    const dialog = await openSettings(user, "Notifications");
    await user.click(within(dialog).getByRole("radio", { name: "Subtle" }));
    await user.click(within(dialog).getByRole("switch", { name: "Show message preview" }));
    await eventually(() => expect(api.profiles.app.notifications).toMatchObject({ sound: "subtle", preview: false }));
    await user.click(within(dialog).getByRole("button", { name: "1 hour" }));
    await eventually(() => expect(api.profiles.app.notifications.mutedUntil).toBeGreaterThan(Date.now()));
    await user.click(await within(dialog).findByRole("button", { name: "Unmute" }));
    await eventually(() => expect(api.profiles.app.notifications.mutedUntil).toBeNull());
    await user.click(within(dialog).getByRole("button", { name: "Open System Settings ↗" }));
    expect(api.calls.map((c) => c.method)).toContain("openNotificationSettings");
  });
});
