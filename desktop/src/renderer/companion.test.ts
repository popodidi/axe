/**
 * The companion store, shared shortcuts, and shell geometry:
 * - Three forms (`hidden`, `side`, `full`), with first-run default `"side"`.
 * - Legacy persisted `"pill"`, `"focus"`, and `"card"` migrate safely to `"hidden"`.
 * - `Cmd+\` / `Ctrl+\`: `side -> hidden`, `hidden -> side`, `full -> side`.
 * - `Cmd+Shift+\` / `Ctrl+Shift+\`: `side -> full`, `full -> side`, `hidden -> full`.
 * - Shifted backslash priority prevents double firing across US/ISO keyboards.
 * - Esc closes topmost layer: `full -> side`, docked/hidden never hide chat.
 */
import { describe, expect, it } from "vitest";
import { companionRect, flipFrom, paletteRect, workspaceInsets, workspaceRect } from "./companion-geometry";
import { chatRailItems } from "./components/chat-rail";
import { createHud, normalizeExpandedForm, normalizeForm } from "./hud-store";
import { matchChatShortcut, shortcutKeycap } from "../shared/shortcuts";
import { botOf, chatOf } from "../test/mock-api";

const WIN = { w: 1440, h: 900 };
const center = (r: { x: number; w: number }) => r.x + r.w / 2;

describe("companion store", () => {
  it("defaults first-run to visible side chat and migrates persisted pill/obsolete modes to hidden without losing selection", () => {
    const def = createHud();
    expect(def.getState()).toMatchObject({ form: "side", lastExpanded: "side" });

    const legacyPill = createHud({ form: "pill", chatId: 5, threadId: 10, side: "left", width: 440 });
    expect(legacyPill.getState()).toMatchObject({ form: "hidden", lastExpanded: "side", chatId: 5, threadId: 10, side: "left", width: 440 });

    const legacyFocus = createHud({ form: "focus", lastFloat: "focus", chatId: 7, threadId: 12, side: "left", width: 440 });
    expect(legacyFocus.getState()).toMatchObject({ form: "hidden", lastExpanded: "side", chatId: 7, threadId: 12, side: "left", width: 440 });

    const legacyCard = createHud({ form: "card", lastFloat: "card", chatId: 9 });
    expect(legacyCard.getState()).toMatchObject({ form: "hidden", lastExpanded: "side", chatId: 9 });

    expect(normalizeForm("pill")).toBe("hidden");
    expect(normalizeForm("focus")).toBe("hidden");
    expect(normalizeForm("card")).toBe("hidden");
    expect(normalizeForm("unknown")).toBe("hidden");
    expect(normalizeForm("hidden")).toBe("hidden");
    expect(normalizeForm("side")).toBe("side");
    expect(normalizeForm("full")).toBe("full");
    expect(normalizeExpandedForm("full")).toBe("full");
    expect(normalizeExpandedForm("side")).toBe("side");
    expect(normalizeExpandedForm("pill")).toBe("side");
    expect(normalizeExpandedForm("unknown")).toBe("side");

    // Runtime setForm("pill" | "focus" | "card") migrates safely to hidden.
    const s = createHud({ form: "side", chatId: 7, threadId: 12 });
    s.getState().setForm("pill");
    expect(s.getState()).toMatchObject({ form: "hidden", lastExpanded: "side", chatId: 7, threadId: 12 });
    s.getState().setForm("full");
    s.getState().setForm("focus");
    expect(s.getState()).toMatchObject({ form: "hidden", lastExpanded: "full", chatId: 7, threadId: 12 });
  });

  it("handles Cmd+B (toggleChatVisibility) and Cmd+Shift+B (toggleFull) from all states", () => {
    const s = createHud({ form: "side", chatId: 2, threadId: 8 });
    // Cmd+B: side -> hidden -> side
    expect(s.getState().toggleChatVisibility()).toBe("hidden");
    expect(s.getState()).toMatchObject({ form: "hidden", lastExpanded: "side", chatId: 2, threadId: 8 });
    expect(s.getState().toggleChatVisibility()).toBe("side");
    expect(s.getState()).toMatchObject({ form: "side", lastExpanded: "side", chatId: 2, threadId: 8 });

    // Cmd+Shift+B: side -> full
    s.getState().toggleFull();
    expect(s.getState()).toMatchObject({ form: "full", lastExpanded: "full", chatId: 2, threadId: 8 });
    // Cmd+B from full -> hidden (preserving lastExpanded: "full") -> full
    expect(s.getState().toggleChatVisibility()).toBe("hidden");
    expect(s.getState()).toMatchObject({ form: "hidden", lastExpanded: "full", chatId: 2, threadId: 8 });
    expect(s.getState().toggleChatVisibility()).toBe("full");
    expect(s.getState()).toMatchObject({ form: "full", lastExpanded: "full", chatId: 2, threadId: 8 });

    // Cmd+Shift+B: full -> side
    s.getState().toggleFull();
    expect(s.getState()).toMatchObject({ form: "side", lastExpanded: "side", chatId: 2, threadId: 8 });

    // Cmd+Shift+B from hidden -> full -> side
    s.getState().hide();
    expect(s.getState().form).toBe("hidden");
    s.getState().toggleFull();
    expect(s.getState()).toMatchObject({ form: "full", lastExpanded: "full", chatId: 2, threadId: 8 });
    s.getState().toggleFull();
    expect(s.getState()).toMatchObject({ form: "side", lastExpanded: "side", chatId: 2, threadId: 8 });
  });

  it("closes the topmost layer on Esc: Full returns to Side; docked/hidden never hide chat", () => {
    const s = createHud({ form: "full", threadId: 4 });
    s.getState().setCmdk(true);
    expect(s.getState().escape()).toBe("cmdk");
    expect(s.getState().escape()).toBe("thread");
    expect(s.getState().escape()).toBe("full");
    expect(s.getState()).toMatchObject({ form: "side", lastExpanded: "side" });
    expect(s.getState().escape()).toBeNull();

    const h = createHud({ form: "hidden", threadId: 4 });
    expect(h.getState().escape()).toBeNull();
    expect(h.getState().form).toBe("hidden");
  });

  it("focuses a thread in Full; Esc, closing it or another chat return to the split (task 4197)", () => {
    const s = createHud({ form: "full", chatId: 2 });
    s.getState().setThreadFocus(true);
    expect(s.getState().threadFocus).toBe(false); // nothing open to focus
    s.getState().openThread(8);
    s.getState().setThreadFocus(true);
    s.getState().openThread(9); // another thread keeps the focus
    expect(s.getState()).toMatchObject({ threadId: 9, threadFocus: true });
    expect(s.getState().escape()).toBe("thread_focus");
    expect(s.getState()).toMatchObject({ form: "full", threadId: 9, threadFocus: false });
    expect(s.getState().escape()).toBe("thread");

    s.getState().openThread(8);
    s.getState().setThreadFocus(true);
    s.getState().closeThread();
    expect(s.getState().threadFocus).toBe(false);

    s.getState().draftThread(31);
    s.getState().setThreadFocus(true);
    s.getState().setChat(3);
    expect(s.getState()).toMatchObject({ threadDraft: null, threadFocus: false });

    // Side: the thread already replaces the chat, so a kept focus is no Esc layer.
    s.getState().openThread(10);
    s.getState().setThreadFocus(true);
    s.getState().toggleFull();
    expect(s.getState()).toMatchObject({ form: "side", threadFocus: true });
    expect(s.getState().escape()).toBe("thread");
  });

  it("clamps the docked width to its drag range and has nothing to take over yet", () => {
    const s = createHud();
    s.getState().setWidth(100);
    expect(s.getState().width).toBe(320);
    s.getState().setWidth(9999);
    expect(s.getState().width).toBe(560);
    expect(s.getState().takeOver()).toBe(false);
  });
});

describe("shared chat shortcuts", () => {
  it("prioritizes shifted Cmd+Shift+B / Ctrl+Shift+B and maps platform keycaps without double firing", () => {
    // macOS Cmd+B and Cmd+Shift+B
    expect(matchChatShortcut({ key: "b", code: "KeyB", meta: true, control: false, shift: false, alt: false }, { platform: "darwin" })).toBe("toggle_chat_visibility");
    expect(matchChatShortcut({ key: "B", code: "KeyB", meta: true, control: false, shift: true, alt: false }, { platform: "darwin" })).toBe("toggle_chat_layout");
    expect(matchChatShortcut({ key: "b", code: "KeyB", meta: true, control: false, shift: true, alt: false }, { platform: "darwin" })).toBe("toggle_chat_layout");
    // Legacy backslash no longer triggers chat shortcuts
    expect(matchChatShortcut({ key: "\\", code: "Backslash", meta: true, control: false, shift: false, alt: false }, { platform: "darwin" })).toBeNull();
    // Windows/Linux Ctrl equivalents
    expect(matchChatShortcut({ key: "b", code: "KeyB", meta: false, control: true, shift: false, alt: false }, { platform: "linux" })).toBe("toggle_chat_visibility");
    expect(matchChatShortcut({ key: "B", code: "KeyB", meta: false, control: true, shift: true, alt: false }, { platform: "win32" })).toBe("toggle_chat_layout");
    // Alt modifier rejected
    expect(matchChatShortcut({ key: "b", code: "KeyB", meta: true, control: false, shift: false, alt: true }, { platform: "darwin" })).toBeNull();
    // Platform keycaps
    expect(shortcutKeycap("toggleChatVisibility", "darwin")).toBe("⌘B");
    expect(shortcutKeycap("toggleChatLayout", "darwin")).toBe("⌘⇧B");
    expect(shortcutKeycap("search", "darwin")).toBe("⌘K");
    expect(shortcutKeycap("toggleChatVisibility", "linux")).toBe("Ctrl+B");
    expect(shortcutKeycap("toggleChatLayout", "win32")).toBe("Ctrl+Shift+B");
    expect(shortcutKeycap("search", "linux")).toBe("Ctrl+K");
  });
});

describe("shell geometry", () => {
  it("gives hidden mode full workspace width with zero gutter and insets full mode within the shell frame", () => {
    expect(workspaceInsets("hidden", "right", 380)).toEqual({ left: 8, right: 8 });
    expect(workspaceInsets("hidden", "left", 380)).toEqual({ left: 8, right: 8 });
    expect(workspaceRect(WIN, "hidden", "right", 380)).toEqual({ x: 8, y: 40, w: 1424, h: 852 });
    expect(companionRect(WIN, "hidden", "right", 380)).toEqual({ x: 1448, y: 40, w: 380, h: 852 });
    expect(companionRect(WIN, "hidden", "left", 380)).toEqual({ x: -388, y: 40, w: 380, h: 852 });
    expect(companionRect(WIN, "full", "right", 380)).toEqual({ x: 8, y: 40, w: 1424, h: 852 });
  });

  it("docks the side outside the workspace, which yields its width and the gap", () => {
    expect(companionRect(WIN, "side", "right", 380)).toEqual({ x: 1440 - 8 - 380, y: 40, w: 380, h: 852 });
    expect(workspaceRect(WIN, "side", "right", 380)).toEqual({ x: 8, y: 40, w: 1440 - 16 - 388, h: 852 });
    expect(companionRect(WIN, "side", "left", 420)).toEqual({ x: 8, y: 40, w: 420, h: 852 });
    expect(workspaceRect(WIN, "side", "left", 420)).toEqual({ x: 8 + 428, y: 40, w: 1440 - 16 - 428, h: 852 });
  });

  it("centers ⌘K on the full window, independent of companion form or side, and fits narrow windows", () => {
    const p = paletteRect(WIN);
    expect(p.w).toBe(600);
    expect(center(p)).toBe(WIN.w / 2);
    expect(p.y).toBe(40 + Math.round(WIN.h * 0.16));
    const narrow = paletteRect({ w: 560, h: 480 });
    expect(narrow.w).toBe(560 - 16 - 48);
    expect(narrow.x).toBe(32);
    expect(center(narrow)).toBe(280);
  });

  it("starts the FLIP from the old rect between side and full", () => {
    const from = companionRect(WIN, "side", "right", 380);
    const to = companionRect(WIN, "full", "right", 380);
    const k = flipFrom(from, to, 16);
    expect(k.clipPath).toContain("round 16px");
    expect(flipFrom(to, from, 16).clipPath).toBe("inset(0px 0px 0px 0px round 16px)");
  });

  it("starts Full's exit clip outside the off-edge box, showing the whole Full face (task 4259)", () => {
    const full = companionRect(WIN, "full", "right", 380);
    const hidden = companionRect(WIN, "hidden", "right", 380);
    const k = flipFrom(full, hidden, 16, { overflow: true });
    const [top, right, bottom, left] = k.clipPath.match(/-?[\d.]+px/g)!.slice(0, 4).map(parseFloat);
    // The clip spans the Full rect: wider than the 380 px box by the difference, split evenly.
    expect(top).toBe(0);
    expect(bottom).toBe(0);
    expect(left).toBe(right);
    expect(-(left + right)).toBe(full.w - hidden.w);
  });
});

describe("full-area chat rail items", () => {
  it("lists writable chats, unchatted bots, then read-only bot-to-bot chats; excludes threads and archived", () => {
    const chats = [
      chatOf(1, ["owner", "bot:cos"], { unread: 2 }),
      chatOf(2, ["owner", "bot:ops"], { archived_at: "2026-12-18T00:00:00Z" }),
      chatOf(3, ["bot:cos", "bot:ops"], { unread: 5 }),
      chatOf(4, ["owner", "bot:cos"], { kind: "thread", parent_chat_id: 1, root_message_id: 10 }),
      chatOf(5, ["owner", "bot:infra"], { unread: 0 }),
    ];
    const items = chatRailItems(chats, "owner", [botOf("research")]);
    expect(items.map((i) => ({ id: i.id, label: i.label, readOnly: i.readOnly, unread: i.unread, bot: i.bot }))).toEqual([
      { id: "c1", label: "cos", readOnly: false, unread: 2, bot: null },
      { id: "c5", label: "infra", readOnly: false, unread: 0, bot: null },
      { id: "bresearch", label: "research", readOnly: false, unread: 0, bot: "research" },
      { id: "c3", label: "cos ↔ ops", readOnly: true, unread: 0, bot: null },
    ]);
  });
});
