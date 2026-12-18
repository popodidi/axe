// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { MockApi, chatOf } from "../test/mock-api";
import { App } from "./app";
import { createHud } from "./hud-store";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

function setupWithThread(initialTitle = "Canvas rollout") {
  const api = new MockApi();
  const root = api.messages.get(1)![0]!;
  const thread = chatOf(50, ["owner", "bot:cos"], {
    kind: "thread",
    parent_chat_id: 1,
    root_message_id: root.id,
    title: initialTitle,
    last_message: 500,
    updated_at: "2026-12-18T12:00:00Z",
  });
  api.chats.push(thread);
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
  const parent = api.chats.find((c) => c.id === 1)!;
  parent.thread_summary = { total: 1, unread: 0, working: 0 };
  const store = createHud({ form: "full", chatId: 1 });
  return { api, store, thread };
}

async function enterFullMode() {
  const btn = await screen.findByTestId("chrome-full");
  if (btn.getAttribute("aria-pressed") !== "true") fireEvent.click(btn);
  return screen.findByTestId("chat-rail");
}

describe("thread management: inline rename & archive controls", () => {
  it("inline renames from sidebar with Enter, cancels with Escape without navigating, and syncs header", async () => {
    const { api, store } = setupWithThread("Initial topic");
    Object.defineProperty(window, "innerWidth", { value: 1200, configurable: true });
    render(<App api={api} hud={store} />);

    const rail = await enterFullMode();
    const renameBtn = await within(rail).findByTestId("thread-rename-50");

    // Clicking Rename does NOT open/navigate to the thread.
    fireEvent.click(renameBtn);
    expect(store.getState().threadId).toBeNull();

    const input = await within(rail).findByTestId("thread-rename-input-50");
    // Validation: empty title shows error and stays open.
    fireEvent.change(input, { target: { value: "   " } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect((await within(rail).findByTestId("thread-error-50")).textContent).toMatch(/empty/i);

    // Escape cancels cleanly without saving or navigating.
    fireEvent.keyDown(input, { key: "Escape" });
    await waitFor(() => expect(within(rail).queryByTestId("thread-rename-input-50")).toBeNull());
    expect(store.getState().threadId).toBeNull();
    expect(within(rail).getByText("Initial topic")).toBeTruthy();

    // F2 on focused thread row starts edit, Enter saves and syncs everywhere.
    const threadRowBtn = rail.querySelector<HTMLButtonElement>('button[data-thread-id="50"]')!;
    fireEvent.keyDown(threadRowBtn, { key: "F2" });
    const input2 = await within(rail).findByTestId("thread-rename-input-50");
    fireEvent.change(input2, { target: { value: "  Updated Sidebar Title  " } });
    fireEvent.keyDown(input2, { key: "Enter" });

    await waitFor(() => expect(within(rail).queryByTestId("thread-rename-input-50")).toBeNull());
    expect(within(rail).getByText("Updated Sidebar Title")).toBeTruthy();

    // Open thread: right thread header shows the synchronized title.
    fireEvent.click(rail.querySelector<HTMLButtonElement>('button[data-thread-id="50"]')!);
    const threadPane = await screen.findByRole("region", { name: "Thread" });
    expect(within(threadPane).getByTestId("thread-title-edit").textContent).toContain("Updated Sidebar Title");
  });

  it("inline renames from right thread header, handles Escape and server errors without losing draft", async () => {
    const { api, store } = setupWithThread("Header topic");
    Object.defineProperty(window, "innerWidth", { value: 1200, configurable: true });
    render(<App api={api} hud={store} />);

    const rail = await enterFullMode();
    fireEvent.click(rail.querySelector<HTMLButtonElement>('button[data-thread-id="50"]')!);
    const threadPane = await screen.findByRole("region", { name: "Thread" });
    const titleBtn = await within(threadPane).findByTestId("thread-title-edit");
    fireEvent.click(titleBtn);

    const input = await within(threadPane).findByTestId("thread-title-input");
    // Escape cancels edit without closing the thread pane.
    fireEvent.change(input, { target: { value: "Discarded title" } });
    fireEvent.keyDown(input, { key: "Escape" });
    await waitFor(() => expect(within(threadPane).queryByTestId("thread-title-input")).toBeNull());
    expect(store.getState().threadId).toBe(50);
    expect(within(threadPane).getByTestId("thread-title-edit").textContent).toContain("Header topic");

    // Server error keeps editor open with typed draft and shows error alert.
    api.failing.set("updateChat", { status: 500, error: "Server busy" });
    fireEvent.click(within(threadPane).getByTestId("thread-title-edit"));
    const inputErr = await within(threadPane).findByTestId("thread-title-input");
    fireEvent.change(inputErr, { target: { value: "Retryable title" } });
    fireEvent.keyDown(inputErr, { key: "Enter" });
    expect((await within(threadPane).findByTestId("thread-header-error")).textContent).toContain("Server busy");
    expect((within(threadPane).getByTestId("thread-title-input") as HTMLInputElement).value).toBe("Retryable title");

    // Retry succeeds and updates sidebar + header.
    api.failing.delete("updateChat");
    fireEvent.keyDown(within(threadPane).getByTestId("thread-title-input"), { key: "Enter" });
    await waitFor(() => expect(within(threadPane).queryByTestId("thread-title-input")).toBeNull());
    expect(within(threadPane).getByTestId("thread-title-edit").textContent).toContain("Retryable title");
    expect(within(rail).getByText("Retryable title")).toBeTruthy();
  });

  it("archiving an open thread hides it from sidebar, disables composer, preserves draft, and offers safe return", async () => {
    const { api, store } = setupWithThread("Drafted thread");
    Object.defineProperty(window, "innerWidth", { value: 1200, configurable: true });
    // Pre-seed an unsent draft for thread 50.
    api.setDraft(50, "Unsent draft content");
    render(<App api={api} hud={store} />);

    const rail = await enterFullMode();
    fireEvent.click(rail.querySelector<HTMLButtonElement>('button[data-thread-id="50"]')!);
    const threadPane = await screen.findByRole("region", { name: "Thread" });
    expect(within(rail).getByText("Drafted thread")).toBeTruthy();

    // Archive from the thread header.
    fireEvent.click(await within(threadPane).findByTestId("thread-archive-btn"));

    // Archived badge and read-only footer appear; composer and archive/edit controls disappear.
    expect((await within(threadPane).findByTestId("thread-archived-badge")).textContent).toContain("Archived");
    expect(within(threadPane).getByTestId("archived-thread-footer").textContent).toMatch(/archived/i);
    expect(within(threadPane).queryByTestId("thread-archive-btn")).toBeNull();
    expect(within(threadPane).queryByTestId("thread-title-edit")).toBeNull();
    expect(threadPane.querySelector("[data-composer-input]")).toBeNull();

    // Removed from sidebar thread list and no message was accidentally sent.
    await waitFor(() => expect(within(rail).queryByText("Drafted thread")).toBeNull());
    expect(api.messages.get(50)?.length).toBe(1);

    // Unsent draft is preserved intact.
    expect(await api.getDraft(50)).toBe("Unsent draft content");

    // Safe return path closes the archived thread back to parent chat.
    fireEvent.click(within(threadPane).getByTestId("archived-thread-back"));
    await waitFor(() => expect(store.getState().threadId).toBeNull());
  });

  it("archiving from sidebar removes thread without navigating to it", async () => {
    const { api, store } = setupWithThread("Sidebar archive target");
    Object.defineProperty(window, "innerWidth", { value: 1200, configurable: true });
    render(<App api={api} hud={store} />);

    const rail = await enterFullMode();
    const archiveBtn = await within(rail).findByTestId("thread-archive-50");
    fireEvent.click(archiveBtn);

    await waitFor(() => expect(within(rail).queryByText("Sidebar archive target")).toBeNull());
    expect(store.getState().threadId).toBeNull();
  });
});
