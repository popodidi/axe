/**
 * The companion store and the shell geometry: the four forms (`pill`, `focus`,
 * `full`, `side`) and their keys (⌘B docks and floats back to the last floating
 * form, ⌘⇧F toggles Focus and Full, Esc closes the topmost layer and docked
 * only the thread), legacy `"card"` mapping safely to `"focus"`, floating forms
 * centered on the workspace, full-area filling the app content area below the
 * chrome strip, the workspace yielding to the docked side, ⌘K centered on the
 * window, and the FLIP start frame.
 */
import { describe, expect, it } from "vitest";
import { companionRect, flipFrom, paletteRect, workspaceRect } from "./companion-geometry";
import { chatRailItems } from "./components/chat-rail";
import { createHud, normalizeFloatForm, normalizeForm } from "./hud-store";
import { botOf, chatOf } from "../test/mock-api";

const WIN = { w: 1440, h: 900 };
const center = (r: { x: number; w: number }) => r.x + r.w / 2;

describe("companion store", () => {
  it("opens directly to wide (focus) and maps legacy saved small-modal card state safely to focus", () => {
    const def = createHud();
    expect(def.getState()).toMatchObject({ form: "focus", lastFloat: "focus" });

    const legacy = createHud({ form: "card", lastFloat: "card" });
    expect(legacy.getState()).toMatchObject({ form: "focus", lastFloat: "focus" });
    expect(normalizeForm("card")).toBe("focus");
    expect(normalizeFloatForm("card")).toBe("focus");

    // Runtime setForm("card") also maps safely to wide (focus).
    legacy.getState().collapse();
    expect(legacy.getState().form).toBe("pill");
    legacy.getState().setForm("card");
    expect(legacy.getState()).toMatchObject({ form: "focus", lastFloat: "focus" });

    // Opening from pill goes directly to wide (focus).
    legacy.getState().collapse();
    legacy.getState().open();
    expect(legacy.getState()).toMatchObject({ form: "focus", lastFloat: "focus" });
  });

  it("docks from any floating form and floats back to Focus, or Full if it was Full", () => {
    const s = createHud();
    expect(s.getState().form).toBe("focus");
    s.getState().toggleDock();
    expect(s.getState()).toMatchObject({ form: "side", lastFloat: "focus" });
    s.getState().toggleDock();
    expect(s.getState().form).toBe("focus");
    s.getState().toggleFocus();
    expect(s.getState().form).toBe("full");
    s.getState().toggleDock();
    expect(s.getState()).toMatchObject({ form: "side", lastFloat: "full" });
    s.getState().toggleDock();
    expect(s.getState().form).toBe("full");
    s.getState().collapse();
    s.getState().toggleDock();
    expect(s.getState()).toMatchObject({ form: "side", lastFloat: "focus" });
  });

  it("toggles Focus and Full with ⌘⇧F, opens Full from the Pill, and leaves the side alone", () => {
    const s = createHud({ form: "pill" });
    s.getState().toggleFocus();
    expect(s.getState().form).toBe("full");
    s.getState().toggleFocus();
    expect(s.getState().form).toBe("focus");
    s.getState().toggleDock();
    s.getState().toggleFocus();
    expect(s.getState().form).toBe("side");
  });

  it("closes the topmost layer on Esc: Full to Focus to Pill; docked, only the thread", () => {
    const s = createHud({ form: "full", threadId: 4 });
    s.getState().setCmdk(true);
    expect(s.getState().escape()).toBe("cmdk");
    expect(s.getState().escape()).toBe("thread");
    expect(s.getState().escape()).toBe("full");
    expect(s.getState().form).toBe("focus");
    expect(s.getState().escape()).toBe("focus");
    expect(s.getState().form).toBe("pill");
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
  it("centers floating forms on the workspace and fills the app content area in full mode", () => {
    const ws = workspaceRect(WIN, "focus", "right", 380);
    expect(ws).toEqual({ x: 8, y: 40, w: 1424, h: 852 });
    for (const f of ["pill", "focus"] as const) expect(center(companionRect(WIN, f, "right", 380))).toBe(center(ws));
    expect(companionRect(WIN, "pill", "right", 380)).toMatchObject({ w: 430, h: 48, y: 40 + 852 - 26 - 48 });
    expect(companionRect(WIN, "focus", "right", 380)).toMatchObject({ w: 1120, h: Math.round(852 * 0.89) });
    expect(companionRect(WIN, "full", "right", 380)).toEqual({ x: 0, y: 40, w: 1440, h: 860 });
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
    const to = companionRect(WIN, "focus", "right", 380);
    const k = flipFrom(from, to, 24);
    expect(k.transform).toBe(`translate(0px, ${from.y + from.h - (to.y + to.h)}px)`);
    expect(k.clipPath).toBe(`inset(${to.h - 48}px ${(1120 - 430) / 2}px 0px ${(1120 - 430) / 2}px round 24px)`);
    // Shrinking: nothing to clip outside the smaller box.
    expect(flipFrom(to, from, 22).clipPath).toBe("inset(0px 0px 0px 0px round 22px)");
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
