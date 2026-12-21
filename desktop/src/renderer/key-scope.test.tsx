// @vitest-environment jsdom
/**
 * Layered key routing (`key-scope.ts`): Esc and other surface keys go only to
 * the focused surface. With a thread open in Side chat and a canvas pane
 * focused (a web pane, its address bar, or a non-web pane), Esc never changes
 * chat state; with the chat focused it closes the thread as before; layers
 * (⌘K) close first from either surface; ⌘K and ⌘B stay global.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { FakeMic, MockApi, chatOf } from "../test/mock-api";
import "../test/render";
import { App } from "./app";
import { createHud, type HudStore } from "./hud-store";
import { chatOwnsKey, keySurface, resetKeySurface } from "./key-scope";
import { createWorkspaceStore } from "./workspace-store";

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  resetKeySurface();
});

function seed(form: "side" | "full" = "side") {
  const api = new MockApi();
  const root = api.messages.get(1)![0]!;
  api.chats.push(
    chatOf(50, ["owner", "bot:cos"], {
      kind: "thread",
      parent_chat_id: 1,
      root_message_id: root.id,
      title: "Canvas rollout",
      last_message: 500,
      updated_at: "2026-12-18T12:00:00Z",
    }),
  );
  api.messages.set(50, [
    {
      id: 500,
      chat_id: 50,
      sender: "bot:cos",
      kind: "text",
      text: "Thread reply",
      reply_to: null,
      attachments: [],
      refs: [],
      flags: {},
      edit_of: null,
      cause: null,
      hops: 0,
      client: "headless_cli",
      at: "2026-12-18T12:00:00Z",
    },
  ]);
  root.thread = { chat_id: 50, reply_count: 1, last_at: "2026-12-18T12:00:00Z", unread: 0 };
  api.docs.set("notes/a.md", { path: "notes/a.md", kind: "file", content: "# Doc A", version: "v1", updated_at: "2026-12-19T00:00:00Z" });
  const hud = createHud({ form, chatId: 1 });
  hud.getState().openThread(50);
  const workspace = createWorkspaceStore();
  render(<App api={api} hud={hud} workspace={workspace} recorder={new FakeMic()} />);
  return { api, hud, workspace };
}

async function openPanes(workspace: ReturnType<typeof createWorkspaceStore>) {
  await screen.findByTestId("chrome-search");
  await act(async () => {
    await new Promise((r) => setTimeout(r, 10));
  });
  let web = "";
  let doc = "";
  act(() => {
    const w = workspace.getState().splitPaneManual({
      componentId: "axe.browser",
      bindings: { url: "https://example.com/" },
      position: "replace",
      focus: true,
    });
    if (!w.ok) throw new Error(w.error.message);
    web = w.value.pane.paneId;
    const d = workspace.getState().splitPaneManual({
      componentId: "axe.doc",
      bindings: { path: "notes/a.md" },
      position: "right",
      focus: true,
    });
    if (!d.ok) throw new Error(d.error.message);
    doc = d.value.pane.paneId;
  });
  await screen.findByTestId(`canvas-pane-${web}`);
  await screen.findByTestId(`canvas-pane-${doc}`);
  return { web, doc };
}

async function threadComposer() {
  const pane = await screen.findByRole("region", { name: "Thread" });
  await waitFor(() => expect(pane.querySelector("[data-composer-input]")).toBeTruthy());
  return pane.querySelector<HTMLElement>("[data-composer-input]")!;
}

function chatState(hud: HudStore) {
  const s = hud.getState();
  return { form: s.form, chatId: s.chatId, threadId: s.threadId, threadFocus: s.threadFocus, reply: s.reply };
}

describe("key routing: Esc goes to the focused surface", () => {
  it("keeps the side chat's open thread when Esc is pressed in a focused web pane", async () => {
    const { api, hud, workspace } = seed();
    const { web } = await openPanes(workspace);
    const composer = await threadComposer();
    // The owner was typing in the thread, then clicked into the web page:
    // Main reports the child view's focus.
    composer.focus();
    act(() => api.emitBrowserEvent({ type: "focus", paneId: web }));
    expect(workspace.getState().focusedPaneId).toBe(web);
    expect(document.activeElement).not.toBe(composer);
    const before = chatState(hud);

    // The host takes focus back with nothing focused (the view hid or was
    // detached): Esc still belongs to the canvas.
    fireEvent.keyDown(document.body, { key: "Escape" });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(chatState(hud)).toEqual(before);
    expect(hud.getState().threadId).toBe(50);
  });

  it("keeps the thread when Esc cancels the web pane's address bar and is pressed again", async () => {
    const { hud, workspace } = seed();
    const { web } = await openPanes(workspace);
    await threadComposer();
    const address = within(screen.getByTestId(`canvas-pane-${web}`)).getByRole("textbox", { name: "Address" });
    fireEvent.pointerDown(address);
    address.focus();
    const before = chatState(hud);
    fireEvent.keyDown(address, { key: "Escape" });
    expect(document.activeElement).not.toBe(address);
    // The second Esc lands on the body the address bar left.
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(chatState(hud)).toEqual(before);
  });

  it("keeps the thread when Esc is pressed in a focused non-web pane", async () => {
    const { hud, workspace } = seed();
    const { doc } = await openPanes(workspace);
    await threadComposer();
    const pane = screen.getByTestId(`canvas-pane-${doc}`);
    fireEvent.pointerDown(pane);
    expect(workspace.getState().focusedPaneId).toBe(doc);
    const before = chatState(hud);
    fireEvent.keyDown(pane, { key: "Escape" });
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(chatState(hud)).toEqual(before);
  });

  it("closes the thread on Esc once the side chat has focus again", async () => {
    const { api, hud, workspace } = seed();
    const { web } = await openPanes(workspace);
    const composer = await threadComposer();
    act(() => api.emitBrowserEvent({ type: "focus", paneId: web }));
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(hud.getState().threadId).toBe(50);

    fireEvent.pointerDown(composer);
    composer.focus();
    fireEvent.keyDown(composer, { key: "Escape" });
    await waitFor(() => expect(hud.getState().threadId).toBeNull());
    expect(hud.getState().form).toBe("side");
  });

  it("keeps ⌘K and ⌘B global, and closes ⌘K (a layer) on Esc from the canvas", async () => {
    const { api, hud, workspace } = seed();
    const { web, doc } = await openPanes(workspace);
    const composer = await threadComposer();

    // From a focused web pane.
    act(() => api.emitBrowserEvent({ type: "focus", paneId: web }));
    fireEvent.keyDown(document.body, { key: "k", metaKey: true });
    expect(hud.getState().cmdk).toBe(true);
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(hud.getState().cmdk).toBe(false);
    expect(hud.getState().threadId).toBe(50);
    fireEvent.keyDown(document.body, { key: "b", code: "KeyB", metaKey: true });
    expect(hud.getState().form).toBe("hidden");
    fireEvent.keyDown(document.body, { key: "b", code: "KeyB", metaKey: true });
    expect(hud.getState().form).toBe("side");

    // From a focused non-web pane.
    const pane = screen.getByTestId(`canvas-pane-${doc}`);
    fireEvent.pointerDown(pane);
    fireEvent.keyDown(pane, { key: "k", metaKey: true });
    expect(hud.getState().cmdk).toBe(true);
    fireEvent.keyDown(pane, { key: "Escape" });
    expect(hud.getState().cmdk).toBe(false);
    fireEvent.keyDown(pane, { key: "b", code: "KeyB", metaKey: true, shiftKey: true });
    expect(hud.getState().form).toBe("full");
    fireEvent.keyDown(document.body, { key: "b", code: "KeyB", metaKey: true, shiftKey: true });
    expect(hud.getState().form).toBe("side");

    // From the chat.
    fireEvent.pointerDown(composer);
    composer.focus();
    fireEvent.keyDown(composer, { key: "k", metaKey: true });
    expect(hud.getState().cmdk).toBe(true);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(hud.getState().cmdk).toBe(false);
    expect(hud.getState().threadId).toBe(50);
    fireEvent.keyDown(composer, { key: "b", code: "KeyB", metaKey: true });
    expect(hud.getState().form).toBe("hidden");
  });

  it("acts on app chords Main forwards from a focused web page, and ⌘L focuses that pane's address field (task 4282)", async () => {
    const { api, hud, workspace } = seed();
    const { web } = await openPanes(workspace);
    const composer = await threadComposer();
    // Typed in the chat before, then the user clicked into the page: the
    // stale composer focus must not swallow the forwarded keys.
    composer.focus();
    act(() => api.emitBrowserEvent({ type: "focus", paneId: web }));
    const key = (k: string, extra: Partial<{ shift: boolean; alt: boolean; control: boolean }> = {}) =>
      act(() => api.emitAppKey({ key: k, code: "", meta: true, control: false, shift: false, alt: false, repeat: false, ...extra }));

    key("k");
    expect(hud.getState().cmdk).toBe(true);
    key("k");
    expect(hud.getState().cmdk).toBe(false);
    expect(hud.getState().threadId).toBe(50);

    // ⌘L: the pane's address field takes focus with its text selected.
    const address = within(screen.getByTestId(`canvas-pane-${web}`)).getByRole("textbox", { name: "Address" });
    act(() => api.emitBrowserEvent({ type: "focus_address", paneId: web }));
    expect(document.activeElement).toBe(address);
    // Esc hands the keyboard back to the page and leaves the chat alone.
    api.calls.length = 0;
    fireEvent.keyDown(address, { key: "Escape" });
    expect(document.activeElement).not.toBe(address);
    expect(api.calls).toContainEqual({ method: "browserAction", args: [web, "focus"] });
    expect(hud.getState().threadId).toBe(50);
  });

  it("still returns Full chat to Side on Esc after the canvas was focused (Full covers the canvas)", async () => {
    const { api, hud, workspace } = seed("side");
    const { web } = await openPanes(workspace);
    await threadComposer();
    act(() => api.emitBrowserEvent({ type: "focus", paneId: web }));
    act(() => hud.getState().closeThread());
    act(() => hud.getState().setForm("full"));
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(hud.getState().form).toBe("side");
  });
});

describe("keySurface", () => {
  it("resolves the target's surface first, then the last engaged one, defaulting to the chat", () => {
    document.body.innerHTML = '<div data-testid="hud"><input id="c" /></div><main data-testid="workspace"><button id="p"></button></main>';
    const chat = document.getElementById("c")!;
    const canvas = document.getElementById("p")!;
    expect(keySurface({ target: document.body })).toBeNull();
    expect(chatOwnsKey({ target: document.body }, "side")).toBe(true);
    expect(keySurface({ target: chat })).toBe("chat");
    expect(keySurface({ target: canvas })).toBe("canvas");
    expect(chatOwnsKey({ target: canvas }, "side")).toBe(false);
    expect(chatOwnsKey({ target: canvas }, "full")).toBe(true);
    document.body.innerHTML = "";
  });
});
