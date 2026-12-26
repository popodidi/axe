import { describe, expect, it } from "vitest";
import { FRESH_UI_STATE } from "../shared/fresh-ui-state";
import { createHud } from "./hud-store";
import { companionPatch, parseUiState, pickUiState, UI_STATE_VERSION } from "./ui-state";

describe("ui-state (persisted companion and view state)", () => {
  it("round-trips the companion form, chat, thread, chat list and Settings section", () => {
    const a = createHud({ chatId: 7 });
    a.getState().toggleFull();
    a.getState().openThread(9);
    a.getState().setThreadFocus(true);
    a.getState().setRailCollapsed(true);
    const saved = JSON.parse(JSON.stringify(pickUiState(a.getState(), "general")));
    const parsed = parseUiState(saved);
    expect(parsed).toEqual({
      companion: { form: "full", lastExpanded: "full", chatId: 7, threadId: 9, threadFocus: true, railCollapsed: true, fresh: false },
      settingsSection: "general",
    });
    const b = createHud();
    b.setState(companionPatch(parsed!));
    expect(pickUiState(b.getState(), "general")).toEqual(saved);
  });

  it("keeps lastExpanded when hidden (Cmd+B from Full comes back Full)", () => {
    const a = createHud({ form: "full" });
    a.getState().toggleChatVisibility();
    const b = createHud();
    b.setState(companionPatch(parseUiState(pickUiState(a.getState(), null))!));
    expect(b.getState().form).toBe("hidden");
    expect(b.getState().toggleChatVisibility()).toBe("full");
  });

  it("never stores transient layers or a draft thread", () => {
    const a = createHud({ chatId: 3 });
    a.getState().draftThread(11);
    a.getState().setThreadFocus(true);
    a.getState().setCmdk(true);
    a.getState().setPreview({ kind: "task", taskId: 1, target: "x" });
    a.getState().setTitlePopoverOpen(true);
    a.getState().setNarrowRailOpen(true);
    const saved = pickUiState(a.getState(), null);
    expect(saved.companion.threadId).toBeNull();
    expect(saved.companion.threadFocus).toBe(false);
    expect(Object.keys(saved.companion).sort()).toEqual(["chatId", "form", "lastExpanded", "railCollapsed", "threadFocus", "threadId"]);
    expect(JSON.stringify(saved)).not.toMatch(/cmdk|preview|popover|narrow|reply|recording|resizing/i);
  });

  it("reads what Main seeds a new profile with, and stores the mark only while it holds", () => {
    const hud = createHud();
    hud.setState(companionPatch(parseUiState(FRESH_UI_STATE)!));
    expect(hud.getState()).toMatchObject({ form: "full", railCollapsed: true, fresh: true, chatId: null });
    expect(pickUiState(hud.getState(), null)).toEqual(FRESH_UI_STATE);
    hud.setState({ fresh: false });
    expect(pickUiState(hud.getState(), null).companion).not.toHaveProperty("fresh");
  });

  it("ignores another schema version", () => {
    const saved = { ...pickUiState(createHud({ form: "full" }).getState(), null), version: UI_STATE_VERSION + 1 };
    expect(parseUiState(saved)).toBeNull();
    expect(parseUiState({ companion: { form: "full" } })).toBeNull();
  });

  it("falls back to defaults on missing or corrupt data", () => {
    for (const raw of [null, undefined, "full", 42, [], { version: "1" }]) expect(parseUiState(raw)).toBeNull();
    expect(
      parseUiState({
        version: UI_STATE_VERSION,
        companion: { form: "pill", lastExpanded: 3, chatId: -1, threadId: 5, threadFocus: true, railCollapsed: "yes" },
        settingsSection: "nope",
      }),
    ).toEqual({
      companion: { form: "side", lastExpanded: "side", chatId: null, threadId: null, threadFocus: false, railCollapsed: false, fresh: false },
      settingsSection: null,
    });
    // A save from before thread focus (task 4197) reads as not focused.
    expect(parseUiState({ version: UI_STATE_VERSION, companion: { form: "full", chatId: 2, threadId: 4 } })?.companion.threadFocus).toBe(false);
    expect(parseUiState({ version: UI_STATE_VERSION, companion: "x" })?.companion.form).toBe("side");
  });
});
