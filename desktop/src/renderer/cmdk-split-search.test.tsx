// @vitest-environment jsdom
/**
 * Task 4003: Global task/doc/blob discovery in ⌘K, quiet empty-canvas ⌘K hint,
 * and split-to-⌘K placement intent lifecycle.
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SearchQuery, SearchResponse } from "../shared/api-types";
import type { Result } from "../shared/ipc";
import { botOf, chatOf, FakeMic, MockApi, withMockHub } from "../test/mock-api";
import { composerValue, eventually } from "../test/render";
import { App } from "./app";
import { AxeContext } from "./api";
import { CMDK_DEBOUNCE_MS, Cmdk, parseResourceSearchQuery, type CmdkItem } from "./components/cmdk";
import { createHud } from "./hud-store";
import { createWorkspaceStore } from "./workspace-store";

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

const SEEDED_BLOB_SHA = "f1e2d3c4b5a69788796a5b4c3d2e1f00112233445566778899aabbccddeeff00";

function seedAbsentResources(api: MockApi) {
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
  api.tasks.set(501, {
    id: 501,
    title: "Quantum telemetry rollout",
    detail: "Synthetic task absent from recent chats.",
    state: "in_progress",
    agent: "antigravity-1",
    claimed_by: "node-1",
    runs: 1,
    created_at: "2026-12-18T09:00:00Z",
    updated_at: "2026-12-18T12:00:00Z",
    owner: "bot:cos",
    labels: ["telemetry"],
    repos: ["axe"],
    not_before: null,
    status: "in_progress",
    waiting_on: [],
    deps: { blocked_by: [], blocks: [] },
  });
  api.docs.set("guides/quantum-manual.md", {
    path: "guides/quantum-manual.md",
    version: "aaaa1111bbbb2222cccc3333dddd4444eeee5555",
    kind: "file",
    updated_at: "2026-12-18T11:30:00Z",
    content: "# Quantum Manual\n\nSynthetic doc absent from recent chats.\n",
  });
  api.blobMetas.set(SEEDED_BLOB_SHA, {
    sha256: SEEDED_BLOB_SHA,
    name: "quantum-trace.log",
    content_type: "text/plain",
    size: 18432,
  });
  api.blobs.set(SEEDED_BLOB_SHA, new TextEncoder().encode("trace_ok=true\n"));
}

function mountAppWorkspace(api: MockApi, initForm: "side" | "focus" | "full" | "pill" = "side") {
  cleanup();
  document.body.innerHTML = "";
  const hud = createHud({ form: initForm });
  const workspace = createWorkspaceStore();
  const user = userEvent.setup({ delay: null });
  const view = render(<App api={api} hud={hud} workspace={workspace} recorder={new FakeMic()} />);
  return { user, hud, workspace, ...view };
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("parseResourceSearchQuery", () => {
  it("parses unprefixed queries and identifier lookups cleanly", () => {
    expect(parseResourceSearchQuery("quantum")).toEqual({
      q: "quantum",
      kinds: ["task", "doc", "blob"],
      exactPrefix: null,
    });
    expect(parseResourceSearchQuery("task:501")).toEqual({ q: "501", kinds: ["task"], exactPrefix: "task" });
    expect(parseResourceSearchQuery("#501")).toEqual({ q: "501", kinds: ["task"], exactPrefix: "task" });
    expect(parseResourceSearchQuery("doc: guides/quantum-manual.md")).toEqual({
      q: "guides/quantum-manual.md",
      kinds: ["doc"],
      exactPrefix: "doc",
    });
    expect(parseResourceSearchQuery(`blob:${SEEDED_BLOB_SHA}`)).toEqual({
      q: SEEDED_BLOB_SHA,
      kinds: ["blob"],
      exactPrefix: "blob",
    });
  });
});

describe("⌘K global search for tasks, docs, and blobs", () => {
  it("discovers seeded tasks, docs, and blobs absent from recent chats, supports identifier lookup, and never downloads blob contents", async () => {
    vi.useFakeTimers();
    const api = new MockApi(new Map(), false);
    api.chats = [chatOf(1, ["owner", "bot:cos"])];
    seedAbsentResources(api);
    const picked: CmdkItem[] = [];
    render(
      <AxeContext.Provider value={withMockHub(api)}>
        <Cmdk me="owner" fresh={[]} onPick={(i) => picked.push(i)} onClose={() => {}} />
      </AxeContext.Provider>,
    );
    await act(async () => {});

    const box = screen.getByRole("combobox");
    fireEvent.change(box, { target: { value: "quantum" } });
    await act(async () => void vi.advanceTimersByTime(CMDK_DEBOUNCE_MS));
    await act(async () => {});

    const opts = screen.getAllByRole("option");
    expect(opts.map((o) => o.getAttribute("data-kind"))).toEqual(["task", "doc", "blob"]);
    expect(opts[0].textContent).toContain("Quantum telemetry rollout");
    expect(opts[0].textContent).toContain("Task · #501 · in_progress");
    expect(opts[1].textContent).toContain("Quantum Manual");
    expect(opts[1].textContent).toContain("Doc · guides/quantum-manual.md");
    expect(opts[2].textContent).toContain("quantum-trace.log");
    expect(opts[2].textContent).toContain("Blob · text/plain · 18 KB");
    // Searching blobs must never download blob bodies.
    expect(api.calls.filter((c) => c.method === "getBlob")).toHaveLength(0);

    // Identifier lookup `#501` finds task:501 directly.
    fireEvent.change(box, { target: { value: "#501" } });
    await act(async () => void vi.advanceTimersByTime(CMDK_DEBOUNCE_MS));
    await act(async () => {});
    const idOpts = screen.getAllByRole("option");
    expect(idOpts).toHaveLength(1);
    expect(idOpts[0].getAttribute("data-resource-ref")).toBe("task:501");

    // `bot:` filter excludes tasks/docs/blobs.
    fireEvent.change(box, { target: { value: "bot: cos" } });
    await act(async () => void vi.advanceTimersByTime(CMDK_DEBOUNCE_MS));
    await act(async () => {});
    expect(screen.getAllByRole("option").every((o) => o.getAttribute("data-kind") === "bot")).toBe(true);
  });

  it("paginates search.resources on scroll near end and suppresses stale out-of-order replies", async () => {
    vi.useFakeTimers();
    const api = new MockApi(new Map(), false);
    api.chats = [];
    api.searchCatalog = Array.from({ length: 8 }, (_, idx) => ({
      ref: `task:${700 + idx}`,
      kind: "task" as const,
      id: String(700 + idx),
      title: `Canary batch ${idx + 1}`,
      subtitle: `#${700 + idx} · pending`,
      path_or_id: String(700 + idx),
      owner: "bot:cos",
      archived: false,
      updated_at: "2026-12-18T12:00:00Z",
    }));

    render(
      <AxeContext.Provider value={withMockHub(api)}>
        <Cmdk me="owner" fresh={[]} onPick={() => {}} onClose={() => {}} />
      </AxeContext.Provider>,
    );
    await act(async () => {});

    const ul = screen.getByRole("listbox");
    Object.defineProperty(ul, "clientHeight", { configurable: true, get: () => 100 });
    Object.defineProperty(ul, "scrollHeight", { configurable: true, get: () => ul.querySelectorAll("li").length * 50 });
    Object.defineProperty(ul, "scrollTop", { configurable: true, writable: true, value: 0 });

    const box = screen.getByRole("combobox");
    fireEvent.change(box, { target: { value: "canary" } });
    await act(async () => void vi.advanceTimersByTime(CMDK_DEBOUNCE_MS));
    await act(async () => {});
    // Multi-kind default limit is 5 per kind.
    expect(screen.getAllByRole("option")).toHaveLength(5);

    // Scroll to bottom -> loadMoreResources fetches remaining 3 tasks.
    ul.scrollTop = 200;
    fireEvent.scroll(ul);
    await act(async () => {});
    await act(async () => {});
    expect(screen.getAllByRole("option")).toHaveLength(8);
  });

  it("suppresses stale resource search responses when typing rapidly", async () => {
    vi.useFakeTimers();
    const resolvers: Array<{ q: string; resolve: (r: Result<SearchResponse>) => void }> = [];
    const api = new MockApi(new Map(), false);
    api.chats = [];
    const customHub = withMockHub({
      pageChats: (q) => api.pageChats(q),
      searchResources: (q: SearchQuery) =>
        new Promise<Result<SearchResponse>>((resolve) => {
          resolvers.push({ q: q.q ?? "", resolve });
        }),
    });

    render(
      <AxeContext.Provider value={customHub}>
        <Cmdk me="owner" fresh={[]} onPick={() => {}} onClose={() => {}} />
      </AxeContext.Provider>,
    );
    await act(async () => {});

    const box = screen.getByRole("combobox");
    fireEvent.change(box, { target: { value: "alpha" } });
    await act(async () => void vi.advanceTimersByTime(CMDK_DEBOUNCE_MS));
    fireEvent.change(box, { target: { value: "beta" } });
    await act(async () => void vi.advanceTimersByTime(CMDK_DEBOUNCE_MS));

    expect(resolvers.map((r) => r.q)).toEqual(["alpha", "beta"]);
    // Resolve beta first.
    await act(async () => {
      resolvers[1].resolve({
        ok: true,
        value: {
          q: "beta",
          items: [
            {
              ref: "task:2",
              kind: "task",
              id: "2",
              title: "Beta target",
              subtitle: "#2 · pending",
              path_or_id: "2",
              owner: "bot:cos",
              archived: false,
              updated_at: "2026-12-18T12:00:00Z",
            },
          ],
          facets: { task: { status: "ok", has_more: false, next_cursor: null, hint: null } },
          next_cursor: null,
        },
      });
    });
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual([expect.stringContaining("Beta target")]);

    // Late alpha reply arrives -> must not replace beta!
    await act(async () => {
      resolvers[0].resolve({
        ok: true,
        value: {
          q: "alpha",
          items: [
            {
              ref: "task:1",
              kind: "task",
              id: "1",
              title: "Alpha stale",
              subtitle: "#1 · pending",
              path_or_id: "1",
              owner: "bot:cos",
              archived: false,
              updated_at: "2026-12-18T12:00:00Z",
            },
          ],
          facets: { task: { status: "ok", has_more: false, next_cursor: null, hint: null } },
          next_cursor: null,
        },
      });
    });
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual([expect.stringContaining("Beta target")]);
  });

  it("handles inaccessible (denied) facets and older servers (404) honestly", async () => {
    vi.useFakeTimers();
    const api = new MockApi(new Map(), false);
    api.chats = [];
    seedAbsentResources(api);
    api.deniedSearchKinds.add("task");
    api.deniedSearchKinds.add("doc");
    api.deniedSearchKinds.add("blob");

    render(
      <AxeContext.Provider value={withMockHub(api)}>
        <Cmdk me="owner" fresh={[]} onPick={() => {}} onClose={() => {}} />
      </AxeContext.Provider>,
    );
    await act(async () => {});
    const box = screen.getByRole("combobox");
    fireEvent.change(box, { target: { value: "quantum" } });
    await act(async () => void vi.advanceTimersByTime(CMDK_DEBOUNCE_MS));
    await act(async () => {});
    expect(screen.getByTestId("cmdk-empty").textContent).toBe("No accessible matches");

    // Older server 404 fallback.
    cleanup();
    const oldApi = new MockApi(new Map(), false);
    oldApi.chats = [];
    oldApi.searchUnsupported = true;
    render(
      <AxeContext.Provider value={withMockHub(oldApi)}>
        <Cmdk me="owner" fresh={[]} onPick={() => {}} onClose={() => {}} />
      </AxeContext.Provider>,
    );
    await act(async () => {});
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "quantum" } });
    await act(async () => void vi.advanceTimersByTime(CMDK_DEBOUNCE_MS));
    await act(async () => {});
    expect(screen.getByTestId("cmdk-empty").textContent).toContain("requires a newer server");
  });
});

describe("Empty canvas ⌘K hint and split-to-⌘K placement lifecycle", () => {
  it("shows chat shortcut hints and search hint when empty (never in full chat), opens ⌘K, fills first pane, and returns after closing last pane", async () => {
    const api = new MockApi();
    seedAbsentResources(api);
    const app = mountAppWorkspace(api, "full");

    // Never shown over full chat.
    await eventually(() => expect(screen.getByTestId("canvas-empty")).toBeTruthy());
    expect(screen.queryByTestId("canvas-empty-hint")).toBeNull();
    expect(screen.queryByTestId("canvas-empty-hint-toggle-chat")).toBeNull();
    expect(screen.queryByTestId("canvas-empty-hint-toggle-layout")).toBeNull();

    // Switch to side chat -> prominent chat shortcuts + discoverable search hint appear.
    act(() => app.hud.getState().setForm("side"));
    const toggleChatHint = await screen.findByTestId("canvas-empty-hint-toggle-chat");
    const toggleLayoutHint = await screen.findByTestId("canvas-empty-hint-toggle-layout");
    const hint = await screen.findByTestId("canvas-empty-hint");
    expect(toggleChatHint.textContent).toContain("Show / hide chat");
    expect(toggleLayoutHint.textContent).toContain("Side / full chat");
    expect(hint.textContent).toContain("Search");

    // Interactive chat shortcut hint hides chat, and hints remain visible when chat is hidden and canvas empty.
    await app.user.click(toggleChatHint);
    expect(app.hud.getState().form).toBe("hidden");
    expect(screen.getByTestId("canvas-empty-hint-toggle-chat")).toBeTruthy();
    expect(screen.getByTestId("canvas-empty-hint-toggle-layout")).toBeTruthy();
    expect(screen.getByTestId("canvas-empty-hint")).toBeTruthy();

    // Click opens global ⌘K with input focused; pick seeded task -> fills first pane.
    await app.user.click(hint);
    const input = await screen.findByRole("combobox");
    expect(document.activeElement).toBe(input);
    await app.user.type(input, "quantum");
    const taskOpt = await screen.findByRole("option", { name: /Quantum telemetry rollout/ });
    await app.user.click(taskOpt);

    await eventually(() => expect(document.querySelector('[data-component-id="axe.task"]')).toBeTruthy());
    expect(screen.queryByTestId("canvas-empty-hint")).toBeNull();
    expect(screen.queryByTestId("canvas-empty-hint-toggle-chat")).toBeNull();

    // Close last pane -> hints reappear.
    const paneId = app.workspace.getState().focusedPaneId!;
    act(() => {
      app.workspace.getState().closePane(paneId);
    });
    expect(await screen.findByTestId("canvas-empty-hint")).toBeTruthy();
    expect(screen.getByTestId("canvas-empty-hint-toggle-chat")).toBeTruthy();
  });

  it("supports split buttons and ⌘D/⌘⇧D on a nontrivial tree, unfocused anchor, consistent right-hand default opens, cancel, stale anchor, permission denial, and commands", async () => {
    const api = new MockApi();
    api.bots.push(botOf("nova"));
    seedAbsentResources(api);
    const app = mountAppWorkspace(api, "side");

    await eventually(() => expect(document.querySelector('[data-pane="primary"] [data-composer="primary"]')).toBeTruthy());
    const comp = document.querySelector<HTMLElement>('[data-pane="primary"] [data-composer="primary"]')!;
    await app.user.click(comp);
    await app.user.type(comp, "Keep this draft intact");

    // 1. Fill first pane via empty hint -> task:501.
    await app.user.click(await screen.findByTestId("canvas-empty-hint"));
    await app.user.type(await screen.findByRole("combobox"), "quantum");
    await app.user.click(await screen.findByRole("option", { name: /Quantum telemetry rollout/ }));
    await eventually(() => expect(Object.keys(app.workspace.getState().panes)).toHaveLength(1));
    const pane1 = app.workspace.getState().focusedPaneId!;

    // 2. Ordinary ⌘K open -> splits RIGHT.
    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
    await app.user.type(await screen.findByRole("combobox"), "quantum");
    await app.user.click(await screen.findByRole("option", { name: /Quantum Manual/ }));
    await eventually(() => expect(Object.keys(app.workspace.getState().panes)).toHaveLength(2));
    const pane2 = app.workspace.getState().focusedPaneId!;
    expect(app.workspace.getState().root).toMatchObject({
      type: "split",
      direction: "horizontal",
      first: { type: "leaf", paneId: pane1 },
      second: { type: "leaf", paneId: pane2 },
    });

    // 3. Manual split RIGHT on the UNFOCUSED anchor (pane1) via header button -> picks blob!
    expect(app.workspace.getState().focusedPaneId).toBe(pane2);
    const pane1El = screen.getByTestId(`canvas-pane-${pane1}`);
    const splitRightBtn = pane1El.querySelector<HTMLButtonElement>('button[aria-label*="right"]')!;
    await app.user.click(splitRightBtn);
    expect(app.hud.getState().cmdkIntent).toMatchObject({ anchorPaneId: pane1, position: "right" });
    // Before picking, no clone or layout shift happened and focusedPaneId is still pane2.
    expect(Object.keys(app.workspace.getState().panes)).toHaveLength(2);
    expect(app.workspace.getState().focusedPaneId).toBe(pane2);

    await app.user.type(await screen.findByRole("combobox"), "quantum-trace");
    await app.user.click(await screen.findByRole("option", { name: /quantum-trace\.log/ }));
    await eventually(() => expect(Object.keys(app.workspace.getState().panes)).toHaveLength(3));
    const pane3 = app.workspace.getState().focusedPaneId!;
    expect(app.workspace.getState().panes[pane3]?.componentId).toBe("axe.blob");
    expect(app.hud.getState().cmdkIntent).toBeNull();
    // Exact target check: pane1 was split horizontally with pane3 on its right; pane2 stayed on the outer right!
    expect(app.workspace.getState().root).toMatchObject({
      type: "split",
      direction: "horizontal",
      first: {
        type: "split",
        direction: "horizontal",
        first: { type: "leaf", paneId: pane1 },
        second: { type: "leaf", paneId: pane3 },
      },
      second: { type: "leaf", paneId: pane2 },
    });

    // 4. Ordinary ⌘K open next (for a resource) -> alternates to BOTTOM of focused pane3 (whose parent split is horizontal)!
    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
    await app.user.type(await screen.findByRole("combobox"), "task:501");
    await app.user.click(await screen.findByRole("option", { name: /Quantum telemetry rollout/ }));
    await eventually(() => expect(Object.keys(app.workspace.getState().panes)).toHaveLength(4));
    const pane4 = app.workspace.getState().focusedPaneId!;
    expect(app.workspace.getState().root).toMatchObject({
      type: "split",
      direction: "horizontal",
      first: {
        type: "split",
        direction: "horizontal",
        first: { type: "leaf", paneId: pane1 },
        second: {
          type: "split",
          direction: "vertical",
          first: { type: "leaf", paneId: pane3 },
          second: { type: "leaf", paneId: pane4 },
        },
      },
      second: { type: "leaf", paneId: pane2 },
    });

    // 5. Keyboard shortcut ⌘⇧D opens split-down for focused pane (pane4); Escape cancels cleanly with draft intact.
    fireEvent.keyDown(window, { key: "d", ctrlKey: true, shiftKey: true });
    expect(app.hud.getState().cmdkIntent).toMatchObject({ anchorPaneId: pane4, position: "bottom" });
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(app.hud.getState().cmdk).toBe(false);
    expect(app.hud.getState().cmdkIntent).toBeNull();
    expect(Object.keys(app.workspace.getState().panes)).toHaveLength(4);
    expect(composerValue(comp)).toBe("Keep this draft intact");

    // 6. Click-away on scrim also clears intent without mutating layout.
    fireEvent.keyDown(window, { key: "d", ctrlKey: true });
    expect(app.hud.getState().cmdkIntent).toMatchObject({ anchorPaneId: pane4, position: "right" });
    fireEvent.mouseDown(screen.getByTestId("cmdk"));
    expect(app.hud.getState().cmdk).toBe(false);
    expect(app.hud.getState().cmdkIntent).toBeNull();

    // 7. Action command (`Take over`) during split intent runs command, clears intent, and opens NO pane.
    api.setRcDrive({
      leases: [],
      driver: { run: 1, bot: "cos", state: "driving", reason: "test", since: "2026-12-18T12:00:00Z", changes: 0 },
      watcher: null,
      prompt: null,
      lastChange: null,
      takenOver: null,
    });
    fireEvent.keyDown(window, { key: "d", ctrlKey: true });
    expect(app.hud.getState().cmdkIntent).toMatchObject({ anchorPaneId: pane4, position: "right" });
    await app.user.click(await screen.findByRole("option", { name: /Take over from cos/ }));
    await eventually(() => expect(api.calls.some((c) => c.method === "rcTakeOver")).toBe(true));
    expect(app.hud.getState().cmdkIntent).toBeNull();
    expect(Object.keys(app.workspace.getState().panes)).toHaveLength(4);

    // 8. Permission denial on bot pair clears intent and opens NO pane.
    api.failing.set("pairChat", { status: 403, error: "forbidden" });
    fireEvent.keyDown(window, { key: "d", ctrlKey: true });
    await app.user.click(await screen.findByRole("option", { name: /nova/ }));
    await eventually(() => expect(app.hud.getState().cmdk).toBe(false));
    expect(app.hud.getState().cmdkIntent).toBeNull();
    expect(Object.keys(app.workspace.getState().panes)).toHaveLength(4);
    api.failing.delete("pairChat");

    // 9. Stale anchor guard: if anchor pane closes while ⌘K is open, picking refuses to split an unrelated pane!
    fireEvent.keyDown(window, { key: "d", ctrlKey: true });
    expect(app.hud.getState().cmdkIntent?.anchorPaneId).toBe(pane4);
    act(() => {
      app.workspace.getState().closePane(pane4);
    });
    expect(Object.keys(app.workspace.getState().panes)).toHaveLength(3);
    await app.user.type(await screen.findByRole("combobox"), "quantum");
    await app.user.click(await screen.findByRole("option", { name: /Quantum telemetry rollout/ }));
    await eventually(() => expect(app.hud.getState().cmdk).toBe(false));
    expect(app.hud.getState().cmdkIntent).toBeNull();
    // Still 3 panes — never split an unrelated pane!
    expect(Object.keys(app.workspace.getState().panes)).toHaveLength(3);

    // 10. Zoom restore on split commit: zoom pane2, press ⌘⇧D, pick doc -> unzooms and splits pane2 down.
    act(() => {
      app.workspace.getState().toggleZoom(pane2);
    });
    expect(app.workspace.getState().zoomedPaneId).toBe(pane2);
    fireEvent.keyDown(window, { key: "d", ctrlKey: true, shiftKey: true });
    await app.user.type(await screen.findByRole("combobox"), "quantum");
    await app.user.click(await screen.findByRole("option", { name: /Quantum Manual/ }));
    await eventually(() => expect(Object.keys(app.workspace.getState().panes)).toHaveLength(4));
    expect(app.workspace.getState().zoomedPaneId).toBeNull();
    expect(composerValue(comp)).toBe("Keep this draft intact");
  });
});
