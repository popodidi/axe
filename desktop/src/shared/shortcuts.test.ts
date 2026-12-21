import { describe, expect, it } from "vitest";
import { matchChatShortcut, matchTabNumberShortcut, tabNumberKeycap } from "./shortcuts";

const key = (k: string, code: string, mods: Partial<{ meta: boolean; control: boolean; shift: boolean; alt: boolean }> = {}) => ({
  key: k,
  code,
  meta: false,
  control: false,
  shift: false,
  alt: false,
  ...mods,
});

describe("canvas tab number shortcut (Cmd/Ctrl+1..9)", () => {
  it("matches Cmd+1..9 on macOS and Ctrl+1..9 elsewhere", () => {
    for (let n = 1; n <= 9; n++) {
      expect(matchTabNumberShortcut(key(String(n), `Digit${n}`, { meta: true }), { platform: "darwin" })).toBe(n);
      expect(matchTabNumberShortcut(key(String(n), `Digit${n}`, { control: true }), { platform: "linux" })).toBe(n);
      expect(matchTabNumberShortcut(key(String(n), `Digit${n}`, { control: true }), { platform: "darwin" })).toBeNull();
      expect(matchTabNumberShortcut(key(String(n), `Digit${n}`, { meta: true }), { platform: "win32" })).toBeNull();
    }
  });

  it("matches by physical digit row (non-US layouts) or by key (numpad)", () => {
    expect(matchTabNumberShortcut(key("&", "Digit1", { meta: true }), { platform: "darwin" })).toBe(1);
    expect(matchTabNumberShortcut(key("3", "Numpad3", { meta: true }), { platform: "darwin" })).toBe(3);
  });

  it("ignores 0, other keys, Shift, Alt and both primary modifiers", () => {
    const mac = { platform: "darwin" };
    expect(matchTabNumberShortcut(key("0", "Digit0", { meta: true }), mac)).toBeNull();
    expect(matchTabNumberShortcut(key("b", "KeyB", { meta: true }), mac)).toBeNull();
    expect(matchTabNumberShortcut(key("1", "Digit1"), mac)).toBeNull();
    expect(matchTabNumberShortcut(key("!", "Digit1", { meta: true, shift: true }), mac)).toBeNull();
    expect(matchTabNumberShortcut(key("1", "Digit1", { meta: true, alt: true }), mac)).toBeNull();
    expect(matchTabNumberShortcut(key("1", "Digit1", { meta: true, control: true }), { allowEitherPrimaryMod: true })).toBeNull();
    expect(matchTabNumberShortcut(key("1", "Digit1", { control: true }), { allowEitherPrimaryMod: true })).toBe(1);
  });

  it("never collides with the chat shortcuts", () => {
    for (let n = 1; n <= 9; n++) {
      expect(matchChatShortcut(key(String(n), `Digit${n}`, { meta: true }), { platform: "darwin" })).toBeNull();
    }
    expect(matchTabNumberShortcut(key("b", "KeyB", { meta: true }), { platform: "darwin" })).toBeNull();
  });

  it("labels keycaps per platform", () => {
    expect(tabNumberKeycap(1, "darwin")).toBe("⌘1");
    expect(tabNumberKeycap(9, "linux")).toBe("Ctrl+9");
  });
});
