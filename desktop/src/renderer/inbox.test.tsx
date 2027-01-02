// @vitest-environment jsdom
import { CAP } from "@axe-os/client-core";
import type { InboxGroup } from "@axe-os/api-types";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { INBOX_RAIL_WIDTH, RAIL_WIDTH } from "../shared/profiles";
import { MockApi } from "../test/mock-api";
import { mountApp } from "../test/render";

function sampleGroups(): InboxGroup[] {
  const now = new Date().toISOString();
  return [
    {
      group: "task:42",
      kind: "task",
      name: "January price list",
      new: 1,
      state: "escalated",
      waiting: true,
      more: false,
      events: [
        {
          id: 201,
          principal: "owner",
          kind: "task.escalated",
          origin_channel: "",
          source_ref: "task:42",
          title: "January price list",
          body: "Should schools keep the old rate?",
          severity: "high",
          data: { task_id: 42, question: "Should schools keep the old rate?" },
          created_at: now,
          read_at: null,
        },
      ],
    },
    {
      group: "service:payments",
      kind: "service",
      name: "payments",
      new: 2,
      failures: 3,
      state: "failed",
      waiting: false,
      more: false,
      events: [
        {
          id: 200,
          principal: "owner",
          kind: "service.failed",
          origin_channel: "",
          source_ref: "service:payments",
          title: "payments failed",
          body: "Card gateway timed out",
          severity: "high",
          data: { service: "payments", times: 3 },
          created_at: now,
          read_at: null,
        },
      ],
    },
    {
      group: "task:10",
      kind: "task",
      name: "Booking index",
      new: 0,
      state: "done",
      waiting: false,
      more: false,
      events: [
        {
          id: 190,
          principal: "owner",
          kind: "task.done",
          origin_channel: "",
          source_ref: "task:10",
          title: "Booking index",
          body: "Opens in 0.3 s",
          severity: "low",
          data: { task_id: 10 },
          created_at: now,
          read_at: now,
        },
      ],
    },
  ];
}

function setup(opts: { capabilities: string[]; inbox?: { count: number; groups: InboxGroup[]; next: number | null } }) {
  const mock = new MockApi();
  mock.state = { ...mock.state, capabilities: opts.capabilities };
  if (opts.inbox) mock.inbox = opts.inbox;
  const mounted = mountApp(mock);
  mounted.hud.getState().setForm("full");
  return { mock, ...mounted };
}

describe("Desktop Inbox in ChatRail", () => {
  it("hides the Bots | Inbox switch on an older server without the inbox capability", async () => {
    const { hud } = setup({ capabilities: [CAP.chatWs, CAP.topics, CAP.threads] });
    await waitFor(() => expect(screen.getByTestId("chat-rail")).toBeTruthy());
    expect(screen.queryByTestId("rail-tab-switch")).toBeNull();
    expect(hud.getState().railTab).toBe("bots");
  });

  it("switches between Bots and Inbox, widens the panel, keeps Bots width, and supports keyboard navigation", async () => {
    const { hud } = setup({
      capabilities: [CAP.chatWs, CAP.topics, CAP.threads, CAP.inbox],
      inbox: { count: 2, groups: sampleGroups(), next: null },
    });

    const inboxTab = await screen.findByTestId("rail-tab-inbox");
    expect(inboxTab.getAttribute("aria-label")).toBe("Inbox, 2 new");
    expect(screen.getByTestId("rail-inbox-count").textContent).toBe("2");

    // Switch to Inbox
    fireEvent.click(inboxTab);
    await waitFor(() => expect(screen.getByTestId("inbox-rail")).toBeTruthy());
    expect(hud.getState().railTab).toBe("inbox");
    expect(hud.getState().inboxRailWidth).toBe(INBOX_RAIL_WIDTH.default);
    expect(hud.getState().railWidth).toBe(RAIL_WIDTH.default);

    // Waiting escalated task has 3 lines, service has 2 lines, VoiceOver labels present
    const taskRow = screen.getByTestId("inbox-row-task:42");
    expect(taskRow.getAttribute("aria-label")).toContain("January price list");
    expect(taskRow.getAttribute("aria-label")).toContain("waiting for you");
    expect(taskRow.querySelector('[data-lines="3"]')).toBeTruthy();

    const svcRow = screen.getByTestId("inbox-row-service:payments");
    expect(svcRow.querySelector('[data-lines="2"]')).toBeTruthy();

    // Keyboard navigation: J moves highlight down, K moves up
    fireEvent.keyDown(window, { key: "j" });
    expect(hud.getState().inboxSelectedGroup).toBe("task:42");
    fireEvent.keyDown(window, { key: "ArrowDown" });
    expect(hud.getState().inboxSelectedGroup).toBe("service:payments");
    fireEvent.keyDown(window, { key: "k" });
    expect(hud.getState().inboxSelectedGroup).toBe("task:42");

    // Clicking service:payments opens its preview and marks it read optimistically,
    // while keeping it pinned in New until leaving Inbox
    fireEvent.click(svcRow);
    await waitFor(() => expect(screen.getByTestId("rail-inbox-count").textContent).toBe("1"));
    expect(screen.getByTestId("inbox-new-list").querySelector('[data-testid="inbox-row-service:payments"]')).toBeTruthy();

    // First Esc closes the preview modal; second Esc returns from Inbox to Bots
    if (hud.getState().preview !== null) {
      fireEvent.keyDown(window, { key: "Escape" });
      await waitFor(() => expect(hud.getState().preview).toBeNull());
    }
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(hud.getState().railTab).toBe("bots"));

    // Returning to Inbox: service:payments is now in Earlier
    fireEvent.click(screen.getByTestId("rail-tab-inbox"));
    await waitFor(() => expect(screen.getByTestId("inbox-earlier-list")).toBeTruthy());
    expect(screen.getByTestId("inbox-earlier-list").querySelector('[data-testid="inbox-row-service:payments"]')).toBeTruthy();
  });

  it("ignores Inbox keys while typing in an input or composer", async () => {
    const { hud } = setup({
      capabilities: [CAP.chatWs, CAP.topics, CAP.threads, CAP.inbox],
      inbox: { count: 2, groups: sampleGroups(), next: null },
    });

    fireEvent.click(await screen.findByTestId("rail-tab-inbox"));
    await waitFor(() => expect(screen.getByTestId("inbox-rail")).toBeTruthy());

    const input = document.createElement("input");
    document.body.appendChild(input);
    input.focus();
    fireEvent.keyDown(input, { key: "j" });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(hud.getState().inboxSelectedGroup).toBeNull();
    expect(hud.getState().railTab).toBe("inbox");
    input.remove();
  });

  it("opens service, routine, and server notice rows as native previews, never a web portal page", async () => {
    const groups: InboxGroup[] = [
      {
        group: "service:payments",
        kind: "service",
        name: "payments",
        new: 1,
        waiting: false,
        state: "failed",
        failures: 3,
        more: false,
        events: [
          {
            id: 21,
            principal: "owner",
            kind: "service.failed",
            origin_channel: "",
            source_ref: "service:payments",
            title: "payments failed",
            body: "Exited with code 1",
            severity: "high",
            data: {},
            created_at: new Date().toISOString(),
            read_at: null,
          },
        ],
      },
      {
        group: "routine:7",
        kind: "routine",
        name: "morning-digest",
        new: 1,
        waiting: false,
        state: null,
        failures: null,
        more: false,
        events: [
          {
            id: 22,
            principal: "owner",
            kind: "routine.fired",
            origin_channel: "",
            source_ref: "routine:7",
            title: "morning-digest",
            body: "Created task #402",
            severity: "normal",
            data: { task_id: 402 },
            created_at: new Date().toISOString(),
            read_at: null,
          },
        ],
      },
      {
        group: "server",
        kind: "server",
        name: "Server",
        new: 1,
        waiting: false,
        state: null,
        failures: null,
        more: false,
        events: [
          {
            id: 23,
            principal: "owner",
            kind: "server.notice",
            origin_channel: "",
            source_ref: "server",
            title: "Disk space low",
            body: "Check task:402 and https://example.org/docs",
            severity: "high",
            data: { bot: "cos" },
            created_at: new Date().toISOString(),
            read_at: null,
          },
        ],
      },
    ];
    const { hud } = setup({
      capabilities: [CAP.chatWs, CAP.topics, CAP.threads, CAP.inbox],
      inbox: { count: 3, groups, next: null },
    });

    fireEvent.click(await screen.findByTestId("rail-tab-inbox"));
    await waitFor(() => expect(screen.getByTestId("inbox-row-service:payments")).toBeTruthy());

    fireEvent.click(screen.getByTestId("inbox-row-service:payments"));
    await waitFor(() => expect(hud.getState().preview).toEqual({ kind: "service", name: "payments", target: "service:payments" }));

    fireEvent.click(screen.getByTestId("inbox-row-routine:7"));
    await waitFor(() => expect(hud.getState().preview).toEqual({ kind: "routine", routineId: 7, target: "routine:7" }));

    fireEvent.click(screen.getByTestId("inbox-row-server"));
    await waitFor(() => expect(hud.getState().preview?.kind).toBe("notice"));
    const noticePreview = hud.getState().preview;
    expect(noticePreview?.kind === "notice" ? noticePreview.notices[0]?.title : null).toBe("Disk space low");
  });

  it("shows empty state when Inbox has no groups", async () => {
    setup({
      capabilities: [CAP.chatWs, CAP.topics, CAP.threads, CAP.inbox],
      inbox: { count: 0, groups: [], next: null },
    });

    fireEvent.click(await screen.findByTestId("rail-tab-inbox"));
    await waitFor(() => expect(screen.getByTestId("inbox-empty")).toBeTruthy());
    expect(screen.getByText("All caught up")).toBeTruthy();
  });

  it("archives with E without opening (moves light only), undoes step by step with Cmd+Z, and restores from Archived", async () => {
    const { hud } = setup({
      capabilities: [CAP.chatWs, CAP.topics, CAP.threads, CAP.inbox],
      inbox: { count: 2, groups: sampleGroups(), next: null },
    });

    fireEvent.click(await screen.findByTestId("rail-tab-inbox"));
    await waitFor(() => expect(screen.getByTestId("inbox-row-task:42")).toBeTruthy());

    // Highlight first item without opening, then archive with E
    fireEvent.keyDown(window, { key: "j" });
    expect(hud.getState().inboxSelectedGroup).toBe("task:42");
    expect(hud.getState().preview).toBeNull();

    fireEvent.keyDown(window, { key: "e" });
    await waitFor(() => expect(screen.queryByTestId("inbox-row-task:42")).toBeNull());
    // Light moved to next row without opening preview
    expect(hud.getState().inboxSelectedGroup).toBe("service:payments");
    expect(hud.getState().preview).toBeNull();

    // Archive second row too
    fireEvent.keyDown(window, { key: "e" });
    await waitFor(() => expect(screen.queryByTestId("inbox-row-service:payments")).toBeNull());
    expect(hud.getState().inboxSelectedGroup).toBe("task:10");

    // Cmd+Z undoes step by step: service:payments first, then task:42
    fireEvent.keyDown(window, { key: "z", metaKey: true });
    await waitFor(() => expect(screen.getByTestId("inbox-row-service:payments")).toBeTruthy());
    expect(screen.queryByTestId("inbox-row-task:42")).toBeNull();

    // Open Archived view and bring task:42 back with the Move to Inbox button
    fireEvent.click(screen.getByTestId("inbox-archived-toggle"));
    await waitFor(() => expect(screen.getByTestId("inbox-archived-list")).toBeTruthy());
    expect(screen.getByTestId("inbox-row-task:42")).toBeTruthy();

    fireEvent.click(screen.getByTestId("inbox-unarchive-task:42"));
    await waitFor(() => expect(screen.queryByTestId("inbox-row-task:42")).toBeNull());

    // Return to Inbox: task:42 is back
    fireEvent.click(screen.getByTestId("inbox-archived-back"));
    await waitFor(() => expect(screen.getByTestId("inbox-row-task:42")).toBeTruthy());
  });

  it("archives with E while a preview opened from Inbox has focus and opens the next item; U marks unread and closes", async () => {
    const { hud } = setup({
      capabilities: [CAP.chatWs, CAP.topics, CAP.threads, CAP.inbox],
      inbox: { count: 2, groups: sampleGroups(), next: null },
    });

    fireEvent.click(await screen.findByTestId("rail-tab-inbox"));
    const firstRow = await screen.findByTestId("inbox-row-task:42");
    fireEvent.click(firstRow);
    await waitFor(() => expect(hud.getState().preview).not.toBeNull());
    expect(hud.getState().inboxOpenedGroup).toBe("task:42");

    // Pressing E while preview is open archives task:42 and opens service:payments
    fireEvent.keyDown(window, { key: "e" });
    await waitFor(() => expect(screen.queryByTestId("inbox-row-task:42")).toBeNull());
    expect(hud.getState().inboxSelectedGroup).toBe("service:payments");
    expect(hud.getState().inboxOpenedGroup).toBe("service:payments");
    await waitFor(() => expect(hud.getState().preview).not.toBeNull());

    // Pressing U while preview is open marks service:payments unread and closes the preview
    fireEvent.keyDown(window, { key: "u" });
    await waitFor(() => expect(hud.getState().preview).toBeNull());
    expect(hud.getState().inboxOpenedGroup).toBeNull();
    await waitFor(() => expect(screen.getByTestId("inbox-row-service:payments").getAttribute("data-unread")).toBe("true"));
  });

  it("rolls back optimistic archive and shows error when the server refuses", async () => {
    const { mock } = setup({
      capabilities: [CAP.chatWs, CAP.topics, CAP.threads, CAP.inbox],
      inbox: { count: 2, groups: sampleGroups(), next: null },
    });
    mock.inboxArchiveError = { status: 500, error: "database locked" };

    fireEvent.click(await screen.findByTestId("rail-tab-inbox"));
    await screen.findByTestId("inbox-row-task:42");

    fireEvent.click(screen.getByTestId("inbox-archive-task:42"));
    await waitFor(() => expect(screen.getAllByText(/Could not archive January price list/i).length).toBeGreaterThan(0));
    // Row is put back after refusal
    expect(screen.getByTestId("inbox-row-task:42")).toBeTruthy();
  });

  it("unfolds and folds stacks via icon, pill, and Right/Left keys without marking read; paginates 40 events and opens at events", async () => {
    const now = new Date().toISOString();
    const fortyEvents = Array.from({ length: 40 }, (_, i) => {
      const id = 500 - i;
      return {
        id,
        principal: "owner",
        kind: "chat.message",
        origin_channel: "",
        source_ref: `chat:1:${1000 + id}`,
        title: "scout",
        body: `Message #${40 - i}`,
        severity: "normal",
        data: { chat_id: 1, message_id: 1000 + id, sender: "bot:scout" },
        created_at: now,
        read_at: null,
      };
    });
    const taskEvents = [
      {
        id: 602,
        principal: "owner",
        kind: "task.escalated",
        origin_channel: "",
        source_ref: "task:42",
        title: "January price list",
        body: "Keep old rate?",
        severity: "high",
        data: { task_id: 42, question: "Keep old rate?" },
        created_at: now,
        read_at: null,
      },
      {
        id: 601,
        principal: "owner",
        kind: "task.blocked",
        origin_channel: "",
        source_ref: "task:42",
        title: "January price list",
        body: "Waiting for ledger numbers",
        severity: "normal",
        data: { task_id: 42 },
        created_at: now,
        read_at: null,
      },
    ];
    const groups: InboxGroup[] = [
      {
        group: "chat:1",
        kind: "chat",
        name: "scout",
        new: 40,
        waiting: false,
        more: true,
        events: fortyEvents.slice(0, 5),
      },
      {
        group: "task:42",
        kind: "task",
        name: "January price list",
        new: 2,
        state: "escalated",
        waiting: true,
        more: false,
        events: taskEvents,
      },
    ];

    const { mock, hud } = setup({
      capabilities: [CAP.chatWs, CAP.topics, CAP.threads, CAP.inbox],
      inbox: { count: 2, groups, next: null },
    });
    mock.inboxEventsByGroup.set("chat:1", fortyEvents);

    fireEvent.click(await screen.findByTestId("rail-tab-inbox"));
    await screen.findByTestId("inbox-stack-toggle-chat:1");

    // 40 events -> stack depth 2, 2 events -> stack depth 1
    expect(screen.getByTestId("inbox-stack-toggle-chat:1").getAttribute("data-stack-depth")).toBe("2");
    expect(screen.getByTestId("inbox-stack-toggle-task:42").getAttribute("data-stack-depth")).toBe("1");

    // Unfold via stack pill: shows newest 5 + "35 more", marks NOTHING read (count still 2)
    fireEvent.click(screen.getByTestId("inbox-stack-pill-chat:1"));
    await waitFor(() => expect(screen.getByTestId("inbox-stack-events-chat:1")).toBeTruthy());
    expect(screen.getByTestId("inbox-stack-events-chat:1").querySelectorAll("li")).toHaveLength(5);
    expect(screen.getByTestId("inbox-stack-more-chat:1").textContent).toBe("35 more");
    expect(screen.getByTestId("rail-inbox-count").textContent).toBe("2");

    // Load 20 more -> 25 shown + "15 more"
    fireEvent.click(screen.getByTestId("inbox-stack-more-chat:1"));
    await waitFor(() => expect(screen.getByTestId("inbox-stack-events-chat:1").querySelectorAll("li")).toHaveLength(25));
    expect(screen.getByTestId("inbox-stack-more-chat:1").textContent).toBe("15 more");

    // Load remaining 15 -> 40 shown, "more" button gone
    fireEvent.click(screen.getByTestId("inbox-stack-more-chat:1"));
    await waitFor(() => expect(screen.getByTestId("inbox-stack-events-chat:1").querySelectorAll("li")).toHaveLength(40));
    expect(screen.queryByTestId("inbox-stack-more-chat:1")).toBeNull();

    // Left key folds chat:1; ArrowDown + Right key unfolds task:42
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    expect(hud.getState().inboxUnfoldedGroups.has("chat:1")).toBe(false);
    fireEvent.keyDown(window, { key: "ArrowDown" });
    expect(hud.getState().inboxSelectedGroup).toBe("task:42");
    fireEvent.keyDown(window, { key: "ArrowRight" });
    await waitFor(() => expect(screen.getByTestId("inbox-stack-events-task:42")).toBeTruthy());

    // Clicking a task event opens the task preview on its Events tab
    fireEvent.click(screen.getByTestId("inbox-event-601"));
    await waitFor(() => expect(hud.getState().preview).toMatchObject({ kind: "task", taskId: 42, view: { config: { tab: "events" } } }));
  });

  it("shows Bots | Inbox switch in Side chat and preserves chat and draft when returning to Bots", async () => {
    const groups = sampleGroups();
    const { hud } = setup({
      capabilities: [CAP.chatWs, CAP.topics, CAP.threads, CAP.inbox],
      inbox: { count: 2, groups, next: null },
    });
    hud.getState().setForm("side");

    await waitFor(() => expect(screen.getByTestId("rail-tab-inbox")).toBeTruthy());
    expect(screen.getByTestId("rail-inbox-count").textContent).toBe("2");

    // Type a draft in Side chat composer
    const composer = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[data-pane="primary"] [data-composer-input]');
      expect(el).toBeTruthy();
      return el!;
    });
    composer.textContent = "side chat draft";
    fireEvent.input(composer);

    // Switch to Inbox in Side chat
    fireEvent.click(screen.getByTestId("rail-tab-inbox"));
    await waitFor(() => expect(screen.getByTestId("inbox-rail")).toBeTruthy());
    expect(screen.getByTestId("inbox-row-task:42")).toBeTruthy();

    // Switch back to Bots -> same chat and draft are still there
    fireEvent.click(screen.getByTestId("rail-tab-bots"));
    await waitFor(() => expect(screen.queryByTestId("inbox-rail")).toBeNull());
    const composerAfter = document.querySelector<HTMLElement>('[data-pane="primary"] [data-composer-input]');
    expect(composerAfter?.textContent).toContain("side chat draft");
  });

  it("offers Inbox in Cmd+K from side chat and hidden chat, and hides it on older servers", async () => {
    const groups = sampleGroups();
    const { hud } = setup({
      capabilities: [CAP.chatWs, CAP.topics, CAP.threads, CAP.inbox],
      inbox: { count: 2, groups, next: null },
    });

    // From hidden chat: Cmd+K -> "inbox" -> reveals chat on Inbox
    hud.getState().hide();
    hud.getState().setCmdk(true);
    const input = await screen.findByPlaceholderText(/Search/i);
    fireEvent.change(input, { target: { value: "inbox" } });
    const inboxOption = await screen.findByRole("option", { name: /Inbox/i });
    fireEvent.click(inboxOption);
    await waitFor(() => expect(hud.getState().form).not.toBe("hidden"));
    expect(hud.getState().railTab).toBe("inbox");

    // Older server: Cmd+K does NOT offer Inbox
    const old = setup({ capabilities: [CAP.chatWs, CAP.topics, CAP.threads] });
    old.hud.getState().setCmdk(true);
    const oldInputs = await screen.findAllByPlaceholderText(/Search/i);
    fireEvent.change(oldInputs[oldInputs.length - 1]!, { target: { value: "inbox" } });
    expect(screen.queryByRole("option", { name: /^Inbox/i })).toBeNull();
  });
});
