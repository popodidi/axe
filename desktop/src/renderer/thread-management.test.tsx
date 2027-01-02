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
  return screen.findByTestId("chat-rail");
}

describe("thread management: archive from sidebar", () => {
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
