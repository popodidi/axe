/**
 * Task 4282: app shortcuts from a focused web page. Main claims the app's
 * global chords in a canvas web pane (and the Control Plane, which is one)
 * via `before-input-event`, forwards them to the renderer, and leaves every
 * other key, the page's own shortcuts included, with the page. `Cmd/Ctrl+L`
 * focuses the pane's address field; the `focus` action hands the keyboard
 * back to the page (Escape or Enter there).
 */
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type { BrowserEvent } from "../shared/browser";
import { BrowserViewManager, type BrowserViewLike, type BrowserWebContentsLike } from "./browser-views";
import { isChildViewAppKey, isFocusAddressShortcut, isSettingsShortcut, type BeforeInputLike } from "./close-pane-shortcut";

const down = (key: string, mods: Partial<BeforeInputLike> = {}): BeforeInputLike => ({
  type: "keyDown",
  key,
  meta: false,
  control: false,
  shift: false,
  alt: false,
  ...mods,
});

describe("isChildViewAppKey", () => {
  it("claims Cmd+K, Cmd+., Cmd+,, Cmd+Alt+Arrow and Cmd+Ctrl+Arrow on darwin only", () => {
    const cmd = { meta: true };
    expect(isChildViewAppKey(down("k", cmd), "darwin")).toBe(true);
    expect(isChildViewAppKey(down("K", cmd), "darwin")).toBe(true);
    expect(isChildViewAppKey(down(".", cmd), "darwin")).toBe(true);
    expect(isChildViewAppKey(down(",", cmd), "darwin")).toBe(true);
    for (const arrow of ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"]) {
      expect(isChildViewAppKey(down(arrow, { meta: true, alt: true }), "darwin")).toBe(true);
      expect(isChildViewAppKey(down(arrow, { meta: true, control: true }), "darwin")).toBe(true);
      // Plain Cmd+Arrow is the page's (line start/end, history).
      expect(isChildViewAppKey(down(arrow, cmd), "darwin")).toBe(false);
    }
    // Ctrl+K on macOS is the page's (kill line in text fields).
    expect(isChildViewAppKey(down("k", { control: true }), "darwin")).toBe(false);
    // Shifted, keyUp, and chords the app leaves to text fields stay with the page.
    expect(isChildViewAppKey(down("k", { meta: true, shift: true }), "darwin")).toBe(false);
    expect(isChildViewAppKey({ ...down("k", cmd), type: "keyUp" }, "darwin")).toBe(false);
    for (const key of ["a", "c", "v", "f", "d", "[", "]", "z", "l", "Enter"]) {
      expect(isChildViewAppKey(down(key, cmd), "darwin")).toBe(false);
    }
    expect(isChildViewAppKey(down("z", { meta: true, shift: true }), "darwin")).toBe(false);
    expect(isChildViewAppKey(down("k"), "darwin")).toBe(false);
  });

  it("claims Ctrl+K and Ctrl+. on linux/win32, not Super+K", () => {
    for (const platform of ["linux", "win32"] as const) {
      expect(isChildViewAppKey(down("k", { control: true }), platform)).toBe(true);
      expect(isChildViewAppKey(down(".", { control: true }), platform)).toBe(true);
      expect(isChildViewAppKey(down("ArrowUp", { control: true, alt: true }), platform)).toBe(true);
      expect(isChildViewAppKey(down("k", { meta: true }), platform)).toBe(false);
      expect(isChildViewAppKey(down("c", { control: true }), platform)).toBe(false);
    }
  });
});

describe("isSettingsShortcut", () => {
  it("matches Cmd+, on darwin and Ctrl+, elsewhere, unmodified, on keyDown", () => {
    expect(isSettingsShortcut(down(",", { meta: true }), "darwin")).toBe(true);
    expect(isSettingsShortcut(down(",", { control: true }), "darwin")).toBe(false);
    expect(isSettingsShortcut(down(",", { meta: true, alt: true }), "darwin")).toBe(false);
    expect(isSettingsShortcut(down("<", { meta: true, shift: true }), "darwin")).toBe(false);
    expect(isSettingsShortcut({ ...down(",", { meta: true }), type: "keyUp" }, "darwin")).toBe(false);
    expect(isSettingsShortcut(down(","), "darwin")).toBe(false);
    for (const platform of ["linux", "win32"] as const) {
      expect(isSettingsShortcut(down(",", { control: true }), platform)).toBe(true);
      expect(isSettingsShortcut(down(",", { meta: true }), platform)).toBe(false);
    }
  });
});

describe("isFocusAddressShortcut", () => {
  it("matches Cmd+L on darwin and Ctrl+L elsewhere, unmodified", () => {
    expect(isFocusAddressShortcut(down("l", { meta: true }), "darwin")).toBe(true);
    expect(isFocusAddressShortcut(down("L", { meta: true }), "darwin")).toBe(true);
    expect(isFocusAddressShortcut(down("l", { control: true }), "darwin")).toBe(false);
    expect(isFocusAddressShortcut(down("l", { meta: true, shift: true }), "darwin")).toBe(false);
    expect(isFocusAddressShortcut(down("l", { meta: true, alt: true }), "darwin")).toBe(false);
    expect(isFocusAddressShortcut({ ...down("l", { meta: true }), type: "keyUp" }, "darwin")).toBe(false);
    for (const platform of ["linux", "win32"] as const) {
      expect(isFocusAddressShortcut(down("l", { control: true }), platform)).toBe(true);
      expect(isFocusAddressShortcut(down("l", { meta: true }), platform)).toBe(false);
    }
  });
});

function makeView() {
  const emitter = new EventEmitter();
  const wc: BrowserWebContentsLike = {
    loadURL: vi.fn(async () => {}),
    getURL: () => "https://example.com/",
    getTitle: () => "Example",
    isLoading: () => false,
    setZoomFactor: vi.fn(),
    getZoomFactor: () => 1,
    reload: vi.fn(),
    stop: vi.fn(),
    isDestroyed: () => false,
    isFocused: () => true,
    focus: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    on: (ev, fn) => emitter.on(ev, fn),
    removeAllListeners: (ev) => emitter.removeAllListeners(ev),
  };
  const view: BrowserViewLike = { webContents: wc, setBounds: vi.fn(), setVisible: vi.fn() };
  return { view, wc, emitter };
}

const mod = process.platform === "darwin" ? { meta: true } : { control: true };

async function setup(overlay = false) {
  const fake = makeView();
  const events: BrowserEvent[] = [];
  const appKeys: BeforeInputLike[] = [];
  const focusHost = vi.fn();
  const mgr = new BrowserViewManager({
    getActiveProfileId: () => "p1",
    getServerUrl: () => "http://127.0.0.1:8790",
    requestTunnelAuthHandoff: async () => ({ ok: false, status: 404, error: "none" }),
    emit: (ev) => events.push(ev),
    onAppKey: (input) => appKeys.push(input),
    focusHost,
    createView: () => fake.view,
    configurePartition: vi.fn(),
  });
  await mgr.mount("pane_web", { url: "https://example.com/", visible: true, overlay, bounds: { x: 0, y: 0, width: 400, height: 300 } });
  const press = (input: BeforeInputLike) => {
    const e = { preventDefault: vi.fn() };
    fake.emitter.emit("before-input-event", e, input);
    return e.preventDefault.mock.calls.length > 0;
  };
  return { mgr, fake, events, appKeys, focusHost, press };
}

describe("BrowserViewManager app key routing (task 4282)", () => {
  it("claims Cmd/Ctrl+K and the other app chords from the page and forwards them", async () => {
    const { appKeys, press } = await setup();
    expect(press(down("k", mod))).toBe(true);
    expect(press(down(".", mod))).toBe(true);
    expect(press(down(",", mod))).toBe(true);
    expect(press(down("ArrowRight", { ...mod, alt: true }))).toBe(true);
    expect(appKeys.map((k) => k.key)).toEqual(["k", ".", ",", "ArrowRight"]);
  });

  it("leaves the page's own shortcuts and typing alone", async () => {
    const { appKeys, events, press } = await setup();
    for (const key of ["a", "c", "v", "g", "d", "[", "z", "Enter"]) expect(press(down(key, mod))).toBe(false);
    expect(press(down("z", { ...mod, shift: true }))).toBe(false);
    expect(press(down("k"))).toBe(false);
    expect(press(down("l"))).toBe(false);
    expect(appKeys).toEqual([]);
    expect(events.some((e) => e.type === "focus_address")).toBe(false);
  });

  it("claims Cmd/Ctrl+F always, Cmd/Ctrl+G and Escape only while find is open on the page", async () => {
    for (const overlay of [false, true]) {
      const { mgr, appKeys, events, press } = await setup(overlay);
      expect(press(down("f", mod))).toBe(true);
      expect(press(down("f", { ...mod, shift: true }))).toBe(false);
      expect(press(down("g", mod))).toBe(false);
      mgr.find("pane_web")!.search({ text: "a", step: 0 });
      expect(press(down("g", mod))).toBe(true);
      expect(press(down("G", { ...mod, shift: true }))).toBe(true);
      expect(press(down("Escape"))).toBe(true);
      expect(appKeys.map((k) => k.key)).toEqual(["f", "g", "G", "Escape"]);
      expect(events.some((e) => e.type === "escape")).toBe(false);
      mgr.find("pane_web")!.close(false);
      expect(press(down("Escape"))).toBe(overlay);
    }
  });

  it("Cmd/Ctrl+L moves keyboard focus to the host and asks the pane to focus its address field", async () => {
    const { appKeys, events, focusHost, press } = await setup();
    expect(press(down("l", mod))).toBe(true);
    expect(focusHost).toHaveBeenCalledTimes(1);
    expect(events).toContainEqual({ type: "focus_address", paneId: "pane_web" });
    expect(appKeys).toEqual([]);
    // Held down: claimed, but acted on once.
    expect(press({ ...down("l", mod), isAutoRepeat: true })).toBe(true);
    expect(focusHost).toHaveBeenCalledTimes(1);
  });

  it("the focus action gives keyboard focus back to the page", async () => {
    const { mgr, fake } = await setup();
    const r = await mgr.action("pane_web", "focus");
    expect(r.ok).toBe(true);
    expect(fake.wc.focus).toHaveBeenCalledTimes(1);
  });

  it("a preview overlay view keeps Cmd/Ctrl+K and Cmd/Ctrl+L (it paints above the app's layers)", async () => {
    const { appKeys, events, press } = await setup(true);
    expect(press(down("k", mod))).toBe(false);
    expect(press(down("l", mod))).toBe(false);
    expect(appKeys).toEqual([]);
    expect(events.some((e) => e.type === "focus_address")).toBe(false);
  });
});
