// @vitest-environment jsdom
/**
 * A reload (⌘R) brings the companion back as it was (task 4157): the
 * renderer remounts on the same Main, whose `ui-state.json` entry it saved.
 * The companion mounts already in the saved form (no Side flash), and a
 * saved chat or thread that is gone falls back to the default chat.
 */
import { cleanup } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { chatOf, MockApi } from "../test/mock-api";
import { eventually, mountApp, settle } from "../test/render";
import { UI_STATE_VERSION } from "./ui-state";

const card = () => document.querySelector<HTMLElement>('[data-testid="hud-card"]');
const companionForm = () => card()?.closest<HTMLElement>("[data-form]")?.dataset.form;

/** Remounts the app on the same api; returns the form the companion first rendered in. */
async function reload(api: MockApi) {
  cleanup();
  let first: string | undefined;
  const mo = new MutationObserver(() => {
    if (first === undefined && card()) first = companionForm();
  });
  mo.observe(document.body, { childList: true, subtree: true });
  const mounted = mountApp(api);
  await eventually(() => expect(card()).toBeTruthy());
  await settle();
  mo.disconnect();
  return { ...mounted, first: first ?? companionForm() };
}

describe("UI state across reload", () => {
  it("restores Full chat, the chat, the thread and the collapsed chat list", async () => {
    const api = new MockApi();
    const { hud } = mountApp(api);
    await eventually(() => expect(hud.getState().chatId).toBe(1));
    hud.getState().toggleFull();
    hud.getState().setChat(2);
    hud.getState().setRailCollapsed(true);
    await settle();
    expect(api.uiStates.get(api.profiles.activation.activeId!)).toMatchObject({
      version: UI_STATE_VERSION,
      companion: { form: "full", chatId: 2, railCollapsed: true },
    });

    const again = await reload(api);
    expect(again.first).toBe("full");
    expect(again.hud.getState()).toMatchObject({ form: "full", lastExpanded: "full", chatId: 2, railCollapsed: true });
  });

  it("Hidden comes back hidden and ⌘B reopens the last expanded form", async () => {
    const api = new MockApi();
    const { hud } = mountApp(api);
    await eventually(() => expect(hud.getState().chatId).toBe(1));
    hud.getState().toggleFull();
    hud.getState().toggleChatVisibility();
    await settle();
    const again = await reload(api);
    expect(again.hud.getState().form).toBe("hidden");
    expect(again.hud.getState().toggleChatVisibility()).toBe("full");
  });

  it("drops a saved chat or thread that no longer exists", async () => {
    const api = new MockApi();
    api.chats.push(chatOf(50, ["owner", "bot:cos"]));
    api.messages.set(50, []);
    const pid = api.profiles.activation.activeId!;
    api.uiStates.set(pid, { version: UI_STATE_VERSION, companion: { form: "side", lastExpanded: "side", chatId: 999, threadId: null, railCollapsed: false } });
    const a = await reload(api);
    await eventually(() => expect(a.hud.getState().chatId).toBe(1));

    api.uiStates.set(pid, { version: UI_STATE_VERSION, companion: { form: "side", lastExpanded: "side", chatId: 50, threadId: 777, railCollapsed: false } });
    const b = await reload(api);
    await eventually(() => expect(b.hud.getState()).toMatchObject({ chatId: 50, threadId: null }));
  });

  it("ignores saved state of another version", async () => {
    const api = new MockApi();
    api.uiStates.set(api.profiles.activation.activeId!, { version: 0, companion: { form: "full" } });
    const a = await reload(api);
    expect(a.first).toBe("side");
  });
});
