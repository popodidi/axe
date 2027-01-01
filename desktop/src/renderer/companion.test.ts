/**
 * The companion store, shared shortcuts, and shell geometry:
 * - Three forms (`hidden`, `side`, `full`), with first-run default `"side"`.
 * - `Cmd+\` / `Ctrl+\`: `side -> hidden`, `hidden -> side`, `full -> side`.
 * - `Cmd+Shift+\` / `Ctrl+Shift+\`: `side -> full`, `full -> side`, `hidden -> full`.
 * - Shifted backslash priority prevents double firing across US/ISO keyboards.
 * - Esc closes topmost layer: `full -> side`, docked/hidden never hide chat.
 */
import { chatRailItems } from "@axe-os/client-core";
import { describe, expect, it } from "vitest";
import { companionRect, flipFrom, workspaceInsets } from "./companion-geometry";
import { createHud } from "./hud-store";
import { matchChatShortcut, shortcutKeycap } from "../shared/shortcuts";
import type { ChatMessage } from "../shared/api-types";
import { botOf, chatOf } from "../test/mock-api";

const WIN = { w: 1440, h: 900 };

describe("companion store", () => {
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
    expect(companionRect(WIN, "hidden", "right", 380)).toEqual({ x: 1448, y: 40, w: 380, h: 852 });
    expect(companionRect(WIN, "hidden", "left", 380)).toEqual({ x: -388, y: 40, w: 380, h: 852 });
    expect(companionRect(WIN, "full", "right", 380)).toEqual({ x: 8, y: 40, w: 1424, h: 852 });
  });

  it("docks the side outside the workspace, which yields its width and the gap", () => {
    expect(companionRect(WIN, "side", "right", 380)).toEqual({ x: 1440 - 8 - 380, y: 40, w: 380, h: 852 });
    expect(workspaceInsets("side", "right", 380)).toEqual({ left: 8, right: 8 + 388 });
    expect(companionRect(WIN, "side", "left", 420)).toEqual({ x: 8, y: 40, w: 420, h: 852 });
    expect(workspaceInsets("side", "left", 420)).toEqual({ left: 8 + 428, right: 8 });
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
