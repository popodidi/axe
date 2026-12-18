/**
 * The companion store and the shell geometry: the three forms (`pill`, `full`,
 * `side`) and their keys (⌘B toggles Side and Full, from Pill to Side; ⌘⇧F
 * toggles Full and Side, from Pill to Full; Pill expands to `lastExpanded`,
 * default Side; Esc closes the topmost layer: Full -> Pill, docked only the
 * thread), legacy `"focus"` and `"card"` migrating safely to `"full"`,
 * full-area inset within the shell frame, the workspace yielding to the docked
 * side, ⌘K centered on the window, and the FLIP start frame.
 */
import { describe, expect, it } from "vitest";
import { companionRect, flipFrom, paletteRect, workspaceRect } from "./companion-geometry";
import { chatRailItems } from "./components/chat-rail";
import { createHud, normalizeExpandedForm, normalizeForm } from "./hud-store";
import { botOf, chatOf } from "../test/mock-api";

const WIN = { w: 1440, h: 900 };
const center = (r: { x: number; w: number }) => r.x + r.w / 2;

describe("companion store", () => {
  it("opens directly to full-area chat and migrates legacy focus/card state to full without losing selection", () => {
    const def = createHud();
    expect(def.getState()).toMatchObject({ form: "full", lastExpanded: "full" });

    const legacyFocus = createHud({ form: "focus", lastFloat: "focus", chatId: 7, threadId: 12, side: "left", width: 440 });
    expect(legacyFocus.getState()).toMatchObject({ form: "full", lastExpanded: "full", chatId: 7, threadId: 12, side: "left", width: 440 });

    const legacyCard = createHud({ form: "card", lastFloat: "card", chatId: 9 });
    expect(legacyCard.getState()).toMatchObject({ form: "full", lastExpanded: "full", chatId: 9 });

    expect(normalizeForm("focus")).toBe("full");
    expect(normalizeForm("card")).toBe("full");
    expect(normalizeForm("unknown")).toBe("full");
    expect(normalizeExpandedForm("focus")).toBe("full");
    expect(normalizeExpandedForm("card")).toBe("full");
    expect(normalizeExpandedForm("side")).toBe("side");
    expect(normalizeExpandedForm("unknown")).toBe("side");

    // Runtime setForm("focus" | "card") also migrates safely to full-area chat.
    legacyFocus.getState().collapse();
    expect(legacyFocus.getState().form).toBe("pill");
    legacyFocus.getState().setForm("focus");
    expect(legacyFocus.getState()).toMatchObject({ form: "full", lastExpanded: "full", chatId: 7, threadId: 12 });
    legacyFocus.getState().collapse();
    legacyFocus.getState().setForm("card");
    expect(legacyFocus.getState()).toMatchObject({ form: "full", lastExpanded: "full", chatId: 7, threadId: 12 });
  });

  it("expands HUD pill to last retained expanded mode, defaulting to side chat", () => {
    // Collapsed with no prior expanded mode defaults to side chat.
    const cold = createHud({ form: "pill" });
    expect(cold.getState()).toMatchObject({ form: "pill", lastExpanded: "side" });
    cold.getState().open();
    expect(cold.getState()).toMatchObject({ form: "side", lastExpanded: "side" });

    // Collapsing from full returns to full on open.
    const s = createHud({ form: "full", chatId: 3, threadId: 11 });
    s.getState().collapse();
    expect(s.getState()).toMatchObject({ form: "pill", lastExpanded: "full", chatId: 3, threadId: 11 });
    s.getState().open();
    expect(s.getState()).toMatchObject({ form: "full", lastExpanded: "full", chatId: 3, threadId: 11 });

    // Switching to side and collapsing returns to side on open.
    s.getState().toggleDock();
    expect(s.getState()).toMatchObject({ form: "side", lastExpanded: "side", chatId: 3, threadId: 11 });
    s.getState().collapse();
    expect(s.getState()).toMatchObject({ form: "pill", lastExpanded: "side", chatId: 3, threadId: 11 });
    s.getState().open();
    expect(s.getState()).toMatchObject({ form: "side", lastExpanded: "side", chatId: 3, threadId: 11 });
  });

  it("switches cleanly between Full and Side with ⌘B and ⌘⇧F and never enters a fourth mode", () => {
    const s = createHud({ form: "full", chatId: 2, threadId: 8 });
    s.getState().toggleDock();
    expect(s.getState()).toMatchObject({ form: "side", lastExpanded: "side", chatId: 2, threadId: 8 });
    s.getState().toggleDock();
    expect(s.getState()).toMatchObject({ form: "full", lastExpanded: "full", chatId: 2, threadId: 8 });

    // ⌘⇧F toggles Full <-> Side, and opens Full from Pill.
    s.getState().toggleFull();
    expect(s.getState()).toMatchObject({ form: "side", lastExpanded: "side", chatId: 2, threadId: 8 });
    s.getState().toggleFull();
    expect(s.getState()).toMatchObject({ form: "full", lastExpanded: "full", chatId: 2, threadId: 8 });

    s.getState().collapse();
    s.getState().toggleFull();
    expect(s.getState()).toMatchObject({ form: "full", lastExpanded: "full" });

    s.getState().collapse();
    s.getState().toggleDock();
    expect(s.getState()).toMatchObject({ form: "side", lastExpanded: "side" });
  });

  it("closes the topmost layer on Esc: Full directly to Pill; docked, only the thread", () => {
    const s = createHud({ form: "full", threadId: 4 });
    s.getState().setCmdk(true);
    expect(s.getState().escape()).toBe("cmdk");
    expect(s.getState().escape()).toBe("thread");
    expect(s.getState().escape()).toBe("full");
    expect(s.getState()).toMatchObject({ form: "pill", lastExpanded: "full" });
    expect(s.getState().escape()).toBeNull();

    const d = createHud({ form: "side", threadId: 4 });
    expect(d.getState().escape()).toBe("thread");
    expect(d.getState().escape()).toBeNull();
    expect(d.getState().form).toBe("side");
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

describe("shell geometry", () => {
  it("centers the HUD pill on the workspace and insets full mode within the shell frame", () => {
    const ws = workspaceRect(WIN, "full", "right", 380);
    expect(ws).toEqual({ x: 8, y: 40, w: 1424, h: 852 });
    expect(center(companionRect(WIN, "pill", "right", 380))).toBe(center(ws));
    expect(companionRect(WIN, "pill", "right", 380)).toMatchObject({ w: 430, h: 48, y: 40 + 852 - 26 - 48 });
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
    // Narrowest supported window (560 x 480): stays inside margins, still centered.
    const narrow = paletteRect({ w: 560, h: 480 });
    expect(narrow.w).toBe(560 - 16 - 48);
    expect(narrow.x).toBe(32);
    expect(center(narrow)).toBe(280);
  });

  it("starts the FLIP from the old rect: bottom centers aligned, the clip showing only it", () => {
    const from = companionRect(WIN, "pill", "right", 380);
    const to = companionRect(WIN, "full", "right", 380);
    const k = flipFrom(from, to, 24);
    expect(k.transform).toBe(`translate(0px, ${from.y + from.h - (to.y + to.h)}px)`);
    expect(k.clipPath).toBe(`inset(${to.h - 48}px ${(1424 - 430) / 2}px 0px ${(1424 - 430) / 2}px round 24px)`);
    // Shrinking: nothing to clip outside the smaller box.
    expect(flipFrom(to, from, 16).clipPath).toBe("inset(0px 0px 0px 0px round 16px)");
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
