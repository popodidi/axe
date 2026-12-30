// @vitest-environment jsdom
/**
 * Task 4040: Discoverable ⌘K search filters (Bots, Threads, Tasks + More: Docs, Blobs),
 * atomic filter pills, plural aliases, caret-position Backspace removal, paste/IME/unknown
 * prefix preservation, keyboard More menu, and Enter/Cmd-Enter/click/Cmd-click routing.
 */
import { CMDK_DEBOUNCE_MS } from "@axe-os/client-core";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { botOf, chatOf, FakeMic, MockApi, withMockHub } from "../test/mock-api";
import { eventually } from "../test/render";
import { normalizeCmdkBrowserUrl } from "../shared/browser";
import { App } from "./app";
import { AxeContext } from "./api";
import { Cmdk, type CmdkItem } from "./components/cmdk";
import type { LinkPlace } from "./link-router";
import { createHud } from "./hud-store";
import { createWorkspaceStore } from "./workspace-store";

const SEEDED_BLOB_SHA = "a1b2c3d4e5f60718293a4b5c6d7e8f90112233445566778899aabbccddeeff00";

function seedApi() {
  const api = new MockApi(new Map(), false);
  api.chats = [
    chatOf(1, ["owner", "bot:alex"], { updated_at: "2026-12-18T12:00:00Z" }),
    chatOf(2, ["owner", "bot:ops"], { updated_at: "2026-12-18T11:00:00Z" }),
    chatOf(3, ["owner", "bot:alex"], {
      kind: "thread",
      title: "Canvas rollout checklist",
      parent_chat_id: 1,
      root_message_id: 9,
      last_message: 10,
      updated_at: "2026-12-18T12:05:00Z",
    }),
  ];
  api.searchCatalog = [
    {
      ref: "task:501",
      kind: "task",
      id: "501",
      title: "Quantum telemetry rollout",
      subtitle: "#501 · in_progress",
      path_or_id: "501",
      owner: "bot:cos",
      archived: false,
      updated_at: "2026-12-18T12:00:00Z",
    },
    {
      ref: "task:502",
      kind: "task",
      id: "502",
      title: "Archive old snapshots",
      subtitle: "#502 · pending",
      path_or_id: "502",
      owner: "bot:ops",
      archived: false,
      updated_at: "2026-12-18T11:45:00Z",
    },
    {
      ref: "doc:guides/quantum-manual.md",
      kind: "doc",
      id: "guides/quantum-manual.md",
      title: "Quantum Manual",
      subtitle: "",
      path_or_id: "guides/quantum-manual.md",
      owner: "",
      archived: false,
      updated_at: "2026-12-18T11:30:00Z",
    },
    {
      ref: `blob:${SEEDED_BLOB_SHA}`,
      kind: "blob",
      id: SEEDED_BLOB_SHA,
      title: "quantum-trace.log",
      subtitle: "text/plain · 18 KB",
      path_or_id: SEEDED_BLOB_SHA,
      owner: "",
      archived: false,
      updated_at: "2026-12-18T11:00:00Z",
    },
  ];
  return api;
}

const flush = () => act(async () => {});
const optionKinds = () => screen.queryAllByRole("option").map((o) => o.getAttribute("data-kind"));
const optionLabels = () => screen.queryAllByRole("option").map((o) => o.querySelector("[data-label]")?.textContent ?? "");

function setCaret(input: HTMLInputElement, start: number, end = start) {
  input.focus();
  input.setSelectionRange(start, end);
}

describe("⌘K discoverable filters and atomic filter pills", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("renders compact primary suggestions (Bots, Threads, Tasks) plus keyboard-accessible More (Docs, Blobs, Widgets)", async () => {
    const api = seedApi();
    const onClose = vi.fn();
    render(
      <AxeContext.Provider value={withMockHub(api)}>
        <Cmdk me="owner" fresh={[botOf("newbie")]} onPick={() => {}} onClose={onClose} />
      </AxeContext.Provider>,
    );
    await flush();

    const filterBar = screen.getByTestId("cmdk-filter-bar");
    expect(filterBar.querySelectorAll("[data-filter-suggestion]")).toHaveLength(3);
    const botsBtn = screen.getByRole("button", { name: "Bots" });
    const threadsBtn = screen.getByRole("button", { name: "Threads" });
    const tasksBtn = screen.getByRole("button", { name: "Tasks" });
    const moreBtn = screen.getByTestId("cmdk-filter-more");
    expect(botsBtn.getAttribute("aria-pressed")).toBe("false");
    expect(threadsBtn.getAttribute("aria-pressed")).toBe("false");
    expect(tasksBtn.getAttribute("aria-pressed")).toBe("false");
    expect(moreBtn.getAttribute("aria-expanded")).toBe("false");

    // Keyboard open More menu via ArrowDown -> shows Docs & Blobs.
    fireEvent.keyDown(moreBtn, { key: "ArrowDown" });
    expect(moreBtn.getAttribute("aria-expanded")).toBe("true");
    const menu = screen.getByTestId("cmdk-more-menu");
    const menuItems = menu.querySelectorAll('[role="menuitemradio"]');
    expect(menuItems).toHaveLength(3);
    expect(menu.textContent).toContain("Docs");
    expect(menu.textContent).toContain("Blobs");
    expect(menu.textContent).toContain("Widgets");

    // Escape closes ONLY the More menu, not ⌘K.
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(screen.queryByTestId("cmdk-more-menu")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // Open More and select Docs -> commits Docs pill and fetches only docs.
    fireEvent.click(moreBtn);
    fireEvent.click(screen.getByRole("menuitemradio", { name: /Docs/ }));
    await flush();
    expect(screen.queryByTestId("cmdk-more-menu")).toBeNull();
    expect(screen.getByTestId("cmdk-active-filter").getAttribute("data-filter")).toBe("doc");
    expect(screen.getByTestId("cmdk-active-filter").textContent).toContain("Docs");
    expect(moreBtn.getAttribute("data-active")).toBe("true");
    expect(optionKinds()).toEqual(["doc"]);
    expect(optionLabels()).toEqual(["Quantum Manual"]);

    // Selecting Blobs from More replaces Docs pill (single active filter).
    fireEvent.click(moreBtn);
    expect(screen.getByRole("menuitemradio", { name: /Docs/ }).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByRole("menuitemradio", { name: /Blobs/ }));
    await flush();
    expect(screen.getByTestId("cmdk-active-filter").getAttribute("data-filter")).toBe("blob");
    expect(optionKinds()).toEqual(["blob"]);
    expect(optionLabels()).toEqual(["quantum-trace.log"]);
  });

  it("commits pills for singular and plural prefixes (including task:/tasks:) and replaces active filter cleanly", async () => {
    const api = seedApi();
    render(
      <AxeContext.Provider value={withMockHub(api)}>
        <Cmdk me="owner" fresh={[]} onPick={() => {}} onClose={() => {}} />
      </AxeContext.Provider>,
    );
    await flush();

    const box = screen.getByRole("combobox") as HTMLInputElement;

    // Plural alias `tasks:` commits Tasks pill with empty query and lists tasks immediately.
    fireEvent.change(box, { target: { value: "tasks:" } });
    await flush();
    expect(box.value).toBe("");
    expect(screen.getByTestId("cmdk-active-filter").getAttribute("data-filter")).toBe("task");
    expect(screen.getByTestId("cmdk-active-filter").textContent).toContain("Tasks");
    expect(screen.getByRole("button", { name: "Tasks" }).getAttribute("aria-pressed")).toBe("true");
    expect(optionKinds()).toEqual(["task", "task"]);
    expect(optionLabels()).toEqual(["Quantum telemetry rollout", "Archive old snapshots"]);

    // Free-text query narrows within Tasks pill.
    fireEvent.change(box, { target: { value: "quantum" } });
    await act(async () => void vi.advanceTimersByTime(CMDK_DEBOUNCE_MS));
    await flush();
    expect(optionKinds()).toEqual(["task"]);
    expect(optionLabels()).toEqual(["Quantum telemetry rollout"]);

    // Clicking Docs via More replaces Tasks pill while preserving the query "quantum".
    fireEvent.click(screen.getByTestId("cmdk-filter-more"));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /Docs/ }));
    await act(async () => void vi.advanceTimersByTime(CMDK_DEBOUNCE_MS));
    await flush();
    expect(screen.getByTestId("cmdk-active-filter").getAttribute("data-filter")).toBe("doc");
    expect(box.value).toBe("quantum");
    expect(optionKinds()).toEqual(["doc"]);
    expect(optionLabels()).toEqual(["Quantum Manual"]);

    // Clicking Bots replaces Docs pill and preserves query.
    fireEvent.click(screen.getByRole("button", { name: "Bots" }));
    await act(async () => void vi.advanceTimersByTime(CMDK_DEBOUNCE_MS));
    await flush();
    expect(screen.getByTestId("cmdk-active-filter").getAttribute("data-filter")).toBe("bot");
    expect(box.value).toBe("quantum");
    expect(screen.getByTestId("cmdk-empty").textContent).toContain("No bots matching");
  });

  it("removes preceding filter pill atomically with Backspace only at caret 0 without selection", async () => {
    const api = seedApi();
    render(
      <AxeContext.Provider value={withMockHub(api)}>
        <Cmdk me="owner" fresh={[]} onPick={() => {}} onClose={() => {}} />
      </AxeContext.Provider>,
    );
    await flush();

    const box = screen.getByRole("combobox") as HTMLInputElement;

    // Commit Tasks pill with empty query -> Backspace at caret 0 removes pill in one press.
    fireEvent.change(box, { target: { value: "task:" } });
    await flush();
    expect(screen.getByTestId("cmdk-active-filter").getAttribute("data-filter")).toBe("task");
    setCaret(box, 0, 0);
    fireEvent.keyDown(box, { key: "Backspace" });
    expect(screen.queryByTestId("cmdk-active-filter")).toBeNull();
    expect(box.value).toBe("");

    // Commit Tasks pill + non-empty query "quantum".
    fireEvent.change(box, { target: { value: "tasks: quantum" } });
    await act(async () => void vi.advanceTimersByTime(CMDK_DEBOUNCE_MS));
    await flush();
    expect(screen.getByTestId("cmdk-active-filter").getAttribute("data-filter")).toBe("task");
    expect(box.value).toBe("quantum");

    // Caret at end (pos 7): Backspace does NOT remove the pill.
    setCaret(box, 7, 7);
    const endBackspace = fireEvent.keyDown(box, { key: "Backspace" });
    expect(endBackspace).toBe(true); // not prevented
    expect(screen.getByTestId("cmdk-active-filter").getAttribute("data-filter")).toBe("task");

    // Caret in middle (pos 3): Backspace does NOT remove the pill.
    setCaret(box, 3, 3);
    const midBackspace = fireEvent.keyDown(box, { key: "Backspace" });
    expect(midBackspace).toBe(true);
    expect(screen.getByTestId("cmdk-active-filter").getAttribute("data-filter")).toBe("task");

    // Non-collapsed selection (0..7): Backspace does NOT remove the pill.
    setCaret(box, 0, 7);
    const selBackspace = fireEvent.keyDown(box, { key: "Backspace" });
    expect(selBackspace).toBe(true);
    expect(screen.getByTestId("cmdk-active-filter").getAttribute("data-filter")).toBe("task");

    // Caret at start (0..0): Backspace removes pill in one press and preserves "quantum".
    setCaret(box, 0, 0);
    fireEvent.keyDown(box, { key: "Backspace" });
    expect(screen.queryByTestId("cmdk-active-filter")).toBeNull();
    expect(box.value).toBe("quantum");

    // Accessible remove button (`×`) also removes pill and preserves query.
    fireEvent.click(screen.getByRole("button", { name: "Tasks" }));
    expect(screen.getByTestId("cmdk-active-filter").getAttribute("data-filter")).toBe("task");
    fireEvent.click(screen.getByRole("button", { name: "Remove Tasks filter" }));
    expect(screen.queryByTestId("cmdk-active-filter")).toBeNull();
    expect(box.value).toBe("quantum");
    expect(document.activeElement).toBe(box);
  });

  it("preserves paste, IME composition, URLs, mid-query tokens, and unknown prefixes as literal text", async () => {
    const api = seedApi();
    render(
      <AxeContext.Provider value={withMockHub(api)}>
        <Cmdk me="owner" fresh={[]} onPick={() => {}} onClose={() => {}} />
      </AxeContext.Provider>,
    );
    await flush();

    const box = screen.getByRole("combobox") as HTMLInputElement;

    // URL and unknown prefixes never become pills.
    fireEvent.change(box, { target: { value: "https://axe.example.com/d/spec" } });
    expect(screen.queryByTestId("cmdk-active-filter")).toBeNull();
    expect(box.value).toBe("https://axe.example.com/d/spec");

    fireEvent.change(box, { target: { value: "unknown:123" } });
    expect(screen.queryByTestId("cmdk-active-filter")).toBeNull();
    expect(box.value).toBe("unknown:123");

    // Mid-query token never becomes a pill.
    fireEvent.change(box, { target: { value: "find task:501" } });
    expect(screen.queryByTestId("cmdk-active-filter")).toBeNull();
    expect(box.value).toBe("find task:501");

    // Pasting combined prefixes commits only the leading filter and preserves remainder literally even on further edits.
    fireEvent.change(box, { target: { value: "bot: thread:canvas" } });
    expect(screen.getByTestId("cmdk-active-filter").getAttribute("data-filter")).toBe("bot");
    expect(box.value).toBe("thread:canvas");
    fireEvent.change(box, { target: { value: "thread:canvas plan" } });
    expect(screen.getByTestId("cmdk-active-filter").getAttribute("data-filter")).toBe("bot");
    expect(box.value).toBe("thread:canvas plan");

    // Clear filter and reset.
    fireEvent.click(screen.getByRole("button", { name: "Remove Bots filter" }));
    fireEvent.change(box, { target: { value: "" } });

    // IME composition does not commit mid-composition, then commits cleanly on compositionEnd.
    fireEvent.compositionStart(box);
    fireEvent.change(box, { target: { value: "tasks:" } });
    expect(screen.queryByTestId("cmdk-active-filter")).toBeNull();
    expect(box.value).toBe("tasks:");
    fireEvent.compositionEnd(box, { currentTarget: { value: "tasks:" } });
    expect(screen.getByTestId("cmdk-active-filter").getAttribute("data-filter")).toBe("task");
    expect(box.value).toBe("");

    // Backspace during IME composition does not remove the pill.
    fireEvent.compositionStart(box);
    setCaret(box, 0, 0);
    fireEvent.keyDown(box, { key: "Backspace" });
    expect(screen.getByTestId("cmdk-active-filter").getAttribute("data-filter")).toBe("task");
    fireEvent.compositionEnd(box, { currentTarget: { value: "" } });
  });

  it("forwards the Enter, Cmd-Enter, Cmd-Shift-Enter and click modifier intent and never bypasses DataHub with fetch", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const api = seedApi();
    const picks: Array<{ item: CmdkItem; opts?: LinkPlace }> = [];
    render(
      <AxeContext.Provider value={withMockHub(api)}>
        <Cmdk me="owner" fresh={[]} onPick={(item, opts) => picks.push({ item, opts })} onClose={() => {}} />
      </AxeContext.Provider>,
    );
    await flush();

    const box = screen.getByRole("combobox");
    // Plain Enter on first item (thread).
    fireEvent.keyDown(box, { key: "Enter" });
    // Cmd-Enter on first item.
    fireEvent.keyDown(box, { key: "Enter", metaKey: true });

    // Filter to Tasks and click / Cmd-click.
    fireEvent.click(screen.getByRole("button", { name: "Tasks" }));
    await flush();
    const taskOpt = screen.getAllByRole("option")[0];
    fireEvent.click(taskOpt);
    fireEvent.click(taskOpt, { metaKey: true });
    // ⌘⇧ asks for a tab, by key and by click.
    fireEvent.keyDown(box, { key: "Enter", metaKey: true, shiftKey: true });
    fireEvent.click(taskOpt, { metaKey: true, shiftKey: true });

    expect(picks.slice(0, 2).map((p) => p.item)).toEqual([expect.objectContaining({ kind: "thread", thread: 3 }), expect.objectContaining({ kind: "thread", thread: 3 })]);
    for (const p of picks.slice(2)) expect(p.item).toMatchObject({ kind: "task", resource: { ref: "task:501" } });
    expect(picks.map((p) => p.opts)).toEqual([
      { userGesture: true }, { userGesture: true, pane: true },
      { userGesture: true }, { userGesture: true, pane: true },
      { userGesture: true, newTab: true }, { userGesture: true, newTab: true },
    ]);
    // Zero direct renderer network calls.
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("shows filter-specific empty states and offers Clear filter recovery", async () => {
    const api = seedApi();
    render(
      <AxeContext.Provider value={withMockHub(api)}>
        <Cmdk me="owner" fresh={[]} onPick={() => {}} onClose={() => {}} />
      </AxeContext.Provider>,
    );
    await flush();

    const box = screen.getByRole("combobox") as HTMLInputElement;
    fireEvent.change(box, { target: { value: "tasks: nonexistent-xyz" } });
    await act(async () => void vi.advanceTimersByTime(CMDK_DEBOUNCE_MS));
    await flush();
    const empty = screen.getByTestId("cmdk-empty");
    expect(empty.textContent).toContain("No tasks matching “nonexistent-xyz”");
    fireEvent.click(empty.querySelector("button")!);
    expect(screen.queryByTestId("cmdk-active-filter")).toBeNull();
    expect(box.value).toBe("nonexistent-xyz");
  });
});

describe("⌘K URL entry", () => {
  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("normalizes explicit http/https URLs and unambiguous bare domains while rejecting unsafe schemes and ordinary queries", () => {
    expect(normalizeCmdkBrowserUrl("http://example.com/status?tab=all&limit=20#top")).toEqual({
      url: "http://example.com/status?tab=all&limit=20#top",
      display: "example.com/status?tab=all&limit=20#top",
    });
    expect(normalizeCmdkBrowserUrl("https://docs.example.org:8443/guide?v=2")).toEqual({
      url: "https://docs.example.org:8443/guide?v=2",
      display: "docs.example.org:8443/guide?v=2",
    });
    expect(normalizeCmdkBrowserUrl("http://devbox.local:5173/app?mode=preview")).toEqual({
      url: "http://devbox.local:5173/app?mode=preview",
      display: "devbox.local:5173/app?mode=preview",
    });
    expect(normalizeCmdkBrowserUrl("http://127.0.0.1:4173/demo")).toEqual({
      url: "http://127.0.0.1:4173/demo",
      display: "127.0.0.1:4173/demo",
    });
    expect(normalizeCmdkBrowserUrl("example.com/docs?q=1")).toEqual({
      url: "https://example.com/docs?q=1",
      display: "example.com/docs?q=1",
    });
    expect(normalizeCmdkBrowserUrl("localhost:3000/health")).toEqual({
      url: "http://localhost:3000/health",
      display: "localhost:3000/health",
    });
    expect(normalizeCmdkBrowserUrl("127.0.0.1:8080/metrics")).toEqual({
      url: "http://127.0.0.1:8080/metrics",
      display: "127.0.0.1:8080/metrics",
    });

    // Reject unsafe/unsupported schemes and embedded credentials.
    expect(normalizeCmdkBrowserUrl("javascript:alert(1)")).toBeNull();
    expect(normalizeCmdkBrowserUrl("data:text/html,<h1>x</h1>")).toBeNull();
    expect(normalizeCmdkBrowserUrl("file:///etc/passwd")).toBeNull();
    expect(normalizeCmdkBrowserUrl("vbscript:msgbox(1)")).toBeNull();
    expect(normalizeCmdkBrowserUrl("ftp://example.com/pub")).toBeNull();
    expect(normalizeCmdkBrowserUrl("mailto:user@example.com")).toBeNull();
    expect(normalizeCmdkBrowserUrl("https://user:pass@example.com/")).toBeNull();

    // Never hijack ordinary searches, filenames, or filter prefixes.
    expect(normalizeCmdkBrowserUrl("quantum")).toBeNull();
    expect(normalizeCmdkBrowserUrl("deploy plan")).toBeNull();
    expect(normalizeCmdkBrowserUrl("localhost")).toBeNull();
    expect(normalizeCmdkBrowserUrl("quantum-trace.log")).toBeNull();
    expect(normalizeCmdkBrowserUrl("guides/quantum-manual.md")).toBeNull();
    expect(normalizeCmdkBrowserUrl("package.json")).toBeNull();
    expect(normalizeCmdkBrowserUrl("bot:alex")).toBeNull();
    expect(normalizeCmdkBrowserUrl("task:501")).toBeNull();
    expect(normalizeCmdkBrowserUrl("error: timeout")).toBeNull();
  });

  it("offers a web page row for pasted/typed URLs, never navigates on keystrokes, forwards Cmd modifier, and rejects invalid schemes", async () => {
    vi.useFakeTimers();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const api = seedApi();
    const picks: Array<{ item: CmdkItem; opts?: LinkPlace }> = [];
    render(
      <AxeContext.Provider value={withMockHub(api)}>
        <Cmdk me="owner" fresh={[]} onPick={(item, opts) => picks.push({ item, opts })} onClose={() => {}} />
      </AxeContext.Provider>,
    );
    await flush();

    const box = screen.getByRole("combobox") as HTMLInputElement;
    const testUrl = "http://example.com/status?tab=all&limit=20";
    fireEvent.change(box, { target: { value: testUrl } });
    await act(async () => void vi.advanceTimersByTime(CMDK_DEBOUNCE_MS));
    await flush();

    // Offers the page instead of No matches, and does not navigate on keystrokes.
    expect(screen.queryByTestId("cmdk-empty")).toBeNull();
    const browserOpt = screen.getByRole("option", { name: /example\.com\/status\?tab=all&limit=20/ });
    expect(browserOpt.getAttribute("data-kind")).toBe("browser");
    expect(browserOpt.getAttribute("data-url")).toBe(testUrl);
    expect(browserOpt.textContent).toContain("Web page");
    expect(picks).toHaveLength(0);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Plain Enter and Cmd-Enter forward the exact URL and place.
    fireEvent.keyDown(box, { key: "Enter" });
    fireEvent.keyDown(box, { key: "Enter", metaKey: true });
    // Plain click and Cmd-click also work identically.
    fireEvent.click(browserOpt);
    fireEvent.click(browserOpt, { metaKey: true });

    for (const p of picks) expect(p.item).toMatchObject({ kind: "browser", url: testUrl });
    expect(picks.map((p) => p.opts)).toEqual([
      { userGesture: true }, { userGesture: true, pane: true },
      { userGesture: true }, { userGesture: true, pane: true },
    ]);

    // Option-Enter and Option-click forward Option for the default browser; the footer says so.
    fireEvent.keyDown(box, { key: "Enter", altKey: true });
    fireEvent.click(browserOpt, { altKey: true, metaKey: true });
    expect(picks.slice(4).map((p) => p.opts)).toEqual([
      { userGesture: true, altKey: true },
      { userGesture: true, pane: true, altKey: true },
    ]);
    expect(screen.getByTestId("cmdk-footer").textContent).toContain("⌥↵ Default browser");

    // Switching to a kind filter suppresses the URL action.
    fireEvent.click(screen.getByRole("button", { name: "Tasks" }));
    await act(async () => void vi.advanceTimersByTime(CMDK_DEBOUNCE_MS));
    await flush();
    expect(screen.queryByRole("option", { name: /example\.com/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Remove Tasks filter" }));

    // Dangerous scheme is never offered and never navigates on Enter.
    fireEvent.change(box, { target: { value: "javascript:alert(1)" } });
    await act(async () => void vi.advanceTimersByTime(CMDK_DEBOUNCE_MS));
    await flush();
    expect(screen.getByTestId("cmdk-empty")).toBeTruthy();
    fireEvent.keyDown(box, { key: "Enter" });
    expect(picks).toHaveLength(6);
  });

  it("previews a ⌘K URL result on Enter and opens an axe.browser pane on ⌘↵, through the shared link router", async () => {
    const api = seedApi();
    const hud = createHud({ form: "side" });
    const workspace = createWorkspaceStore();
    render(<App api={api} hud={hud} workspace={workspace} recorder={new FakeMic()} />);
    await eventually(() => expect(document.querySelector("[data-composer-input]")).toBeTruthy());

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    await eventually(() => expect(screen.getByRole("combobox")).toBeTruthy());
    const box = screen.getByRole("combobox");
    const targetUrl = "https://example.com/workspace?view=grid#panel";
    fireEvent.change(box, { target: { value: targetUrl } });

    await eventually(() => expect(screen.getByRole("option", { name: /example\.com\/workspace\?view=grid#panel/ })).toBeTruthy());
    const browserOpt = screen.getByRole("option", { name: /example\.com\/workspace\?view=grid#panel/ });
    expect(browserOpt.getAttribute("data-kind")).toBe("browser");
    // No pane created on keystrokes.
    expect(workspace.getState().root).toBeNull();

    // Enter previews it with the exact URL and leaves the canvas alone.
    fireEvent.keyDown(box, { key: "Enter" });
    await eventually(() => expect(hud.getState().preview).toMatchObject({ kind: "browser", url: targetUrl }));
    expect(hud.getState().cmdk).toBe(false);
    expect(workspace.getState().root).toBeNull();
    fireEvent.keyDown(document.body, { key: "Escape" });
    await eventually(() => expect(screen.queryByTestId("preview-modal")).toBeNull());

    // ⌘↵ opens an `axe.browser` canvas pane instead.
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const again = await screen.findByRole("combobox");
    fireEvent.change(again, { target: { value: targetUrl } });
    await screen.findByRole("option", { name: /example\.com\/workspace/ });
    fireEvent.keyDown(again, { key: "Enter", metaKey: true });
    await eventually(() => {
      const ws = workspace.getState();
      expect(ws.root?.type).toBe("leaf");
      if (ws.root?.type === "leaf") {
        const pane = ws.panes[ws.root.paneId];
        expect(pane?.widgetId).toBe("axe.browser");
        expect(pane?.bindings).toEqual({ url: targetUrl });
      }
    });
  });
});
