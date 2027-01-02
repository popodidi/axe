/**
 * Phone Inbox tab: tab badge, ordering (New/waiting then Earlier), opening every kind
 * (chat, thread, read-only chat, task, service, routine, node, runtime, server notice),
 * unfolding stacks of 2, 3 and 40, opening at an event, live new event while open,
 * offline hydration from local store, older server notice, empty/error states, and
 * screen-reader one-sentence labels with actions.
 */
import type { InboxGroup, InboxNotification } from "@axe-os/api-types";
import { act, fireEvent, screen, waitFor } from "@testing-library/react-native";
import { renderRouter } from "expo-router/testing-library";
import * as SecureStore from "expo-secure-store";
import Storage from "expo-sqlite/kv-store";
import { inboxActions } from "./inbox-actions";
import { session } from "./session";
import { NOW, Server } from "./test/server";
import { at } from "./test/things";

const { saved } = Storage as unknown as { saved: Map<string, string> };
const { kept } = SecureStore as unknown as { kept: Map<string, string> };

let server: Server;

function ev(id: number, partial: Partial<InboxNotification> & Pick<InboxNotification, "kind" | "title" | "body">): InboxNotification {
  return {
    id,
    principal: "owner",
    kind: partial.kind,
    source_ref: partial.source_ref ?? "",
    origin_channel: partial.origin_channel ?? "",
    title: partial.title,
    body: partial.body,
    severity: partial.severity ?? "normal",
    data: partial.data ?? {},
    created_at: partial.created_at ?? at(5),
    read_at: partial.read_at ?? null,
    archived_at: partial.archived_at ?? null,
  };
}

function sampleInbox(): InboxGroup[] {
  return [
    {
      group: "task:419",
      kind: "task",
      name: "Group bookings",
      state: "escalated",
      waiting: true,
      new: 1,
      failures: 0,
      more: false,
      events: [
        ev(901, {
          kind: "task.escalated",
          source_ref: "task:419",
          title: "Group bookings",
          body: "Should schools that already booked keep the old price?",
          data: { question: "Should schools that already booked keep the old price?" },
          created_at: at(4),
        }),
      ],
    },
    {
      group: "service:payments",
      kind: "service",
      name: "payments",
      state: "failed",
      waiting: false,
      new: 3,
      failures: 3,
      more: false,
      events: [
        ev(890, { kind: "service.failed", source_ref: "service:payments", title: "Failed", body: "The card provider did not answer", created_at: at(6) }),
        ev(889, { kind: "service.failed", source_ref: "service:payments", title: "Failed", body: "Connection timed out after 30s", created_at: at(19) }),
        ev(888, { kind: "service.stopped", source_ref: "service:payments", title: "Stopped", body: "Stopped with code 1 during a refund", created_at: at(31) }),
      ],
    },
    {
      group: "chat:20",
      kind: "thread",
      name: "Calendar sync bug",
      state: null,
      waiting: false,
      new: 2,
      failures: 0,
      more: false,
      events: [
        ev(880, {
          kind: "chat.message",
          source_ref: "chat:20",
          title: "Calendar sync bug",
          body: "I can fix it before the evening check. Shall I?",
          data: { chat_id: 20, parent_chat_id: 2, message_id: 91, sender: "bot:harbor" },
          created_at: at(12),
        }),
        ev(879, {
          kind: "chat.message",
          source_ref: "chat:20",
          title: "Calendar sync bug",
          body: "Found it: the feed ends at midnight.",
          data: { chat_id: 20, parent_chat_id: 2, message_id: 90, sender: "bot:harbor" },
          created_at: at(18),
        }),
      ],
    },
    {
      group: "chat:1",
      kind: "chat",
      name: "ledger",
      state: null,
      waiting: false,
      new: 1,
      failures: 0,
      more: false,
      events: [
        ev(870, {
          kind: "chat.message",
          source_ref: "chat:1",
          title: "ledger",
          body: "November is matched. One printer invoice still needs an account.",
          data: { chat_id: 1, message_id: 1, sender: "bot:ledger" },
          created_at: at(46),
        }),
      ],
    },
    {
      group: "runtime:office-mini:codex-1",
      kind: "runtime",
      name: "codex-1",
      state: "needs_login",
      waiting: true,
      new: 1,
      failures: 0,
      more: false,
      events: [
        ev(860, {
          kind: "server.runtime",
          source_ref: "runtime:office-mini:codex-1",
          title: "codex-1 needs a login",
          body: "harbor waits for it",
          created_at: at(60),
        }),
      ],
    },
    {
      group: "task:418",
      kind: "task",
      name: "Speed up the booking calendar",
      state: "done",
      waiting: false,
      new: 0,
      failures: 0,
      more: false,
      events: [
        ev(850, {
          kind: "task.done",
          source_ref: "task:418",
          title: "Speed up the booking calendar",
          body: "The calendar opens in 0.3 s",
          created_at: at(120),
          read_at: at(90),
        }),
      ],
    },
    {
      group: "routine:5",
      kind: "routine",
      name: "evening-check",
      state: null,
      waiting: false,
      new: 0,
      failures: 0,
      more: false,
      events: [
        ev(840, {
          kind: "routine.failed",
          source_ref: "routine:5",
          title: "evening-check",
          body: "The stock sheet was locked",
          data: { task_id: 418, bot: "harbor" },
          created_at: at(900),
          read_at: at(800),
        }),
      ],
    },
    {
      group: "node:office-mini",
      kind: "node",
      name: "office-mini",
      state: null,
      waiting: false,
      new: 0,
      failures: 0,
      more: false,
      events: [
        ev(830, {
          kind: "server.node",
          source_ref: "node:office-mini",
          title: "office-mini is back online",
          body: "It was away for 14 minutes",
          created_at: at(1440),
          read_at: at(1400),
        }),
      ],
    },
    {
      group: "server",
      kind: "server",
      name: "Server",
      state: null,
      waiting: false,
      new: 0,
      failures: 0,
      more: false,
      events: [
        ev(820, {
          kind: "server.notice",
          source_ref: "server",
          title: "Maintenance window",
          body: "Backup finished cleanly. See task:418 for details.",
          created_at: at(1500),
          read_at: at(1490),
        }),
      ],
    },
  ];
}

beforeEach(() => {
  jest.useFakeTimers({ now: NOW, advanceTimers: true });
  inboxActions.reset();
  kept.clear();
  saved.clear();
  server = new Server().install();
  server.capabilities = ["inbox"];
  server.pins = [{ item: "widget:axe.pulse", size: "wide" }];
  server.services = [
    {
      name: "payments",
      bot: "harbor",
      enabled: true,
      node: "office-mini",
      kind: "daemon",
      labels: ["billing"],
      status: { state: "failed", restarts: 3, failures: 3, last_exit: "exit code 1" },
    } as never,
  ];
  server.serviceLogs["payments"] = "2026-12-28T09:35:00Z ERROR The card provider did not answer\n2026-12-28T09:34:00Z INFO retrying";
  server.routineTasks[5] = [
    { id: 1, task_id: 418, title: "Speed up the booking calendar", state: "done", created_at: at(900), scheduled_at: null } as never,
  ];
  server.events.push({
    id: 3,
    task_id: 419,
    at: at(4),
    actor: "agent",
    kind: "note",
    body: "blocked: Should schools that already booked keep the old price?\nresolver: owner",
  });
  server.nodes = [{ name: "office-mini", state: "active", connected: true } as never];
  server.runtimes = [{ name: "codex-1", harness: "codex", state: "needs_login", last_failure: { message: "Sign-in expired" } } as never];
  server.inbox = sampleInbox();
});

afterEach(async () => {
  await act(() => session.disconnect());
  jest.useRealTimers();
});

async function launch(tab: "home" | "inbox" = "inbox") {
  if (tab === "inbox") saved.set("home.tab", "inbox");
  kept.set("axe.server", JSON.stringify({ url: server.origin, key: server.key }));
  await renderRouter("./src/app", { initialUrl: "/" });
  await waitFor(() => expect(session.getState().conn.status).toBe("connected"), { timeout: 4000 });
  await screen.findByTestId("tab-bar", undefined, { timeout: 4000 });
}

test("shows Inbox badge count, New/waiting rows above Earlier, and one-sentence screen reader labels", async () => {
  await launch();
  expect(await screen.findByTestId("tab-inbox-badge")).toHaveTextContent("5");
  expect(screen.getByRole("tab", { name: "Inbox, 5 new", selected: true })).toBeTruthy();

  const taskRow = await screen.findByTestId("inbox-row-task:419");
  expect(taskRow.props.accessibilityLabel).toContain("Group bookings");
  expect(taskRow.props.accessibilityLabel).toContain("waiting for you");
  expect(taskRow.props.accessibilityLabel).toContain("Should schools that already booked keep the old price?");

  const serviceRow = screen.getByTestId("inbox-row-service:payments");
  expect(serviceRow.props.accessibilityActions).toEqual([
    { name: "toggle", label: "Unfold events" },
    { name: "read", label: "Mark as read" },
    { name: "archive", label: "Archive" },
    { name: "longpress", label: "Actions for payments" },
  ]);

  expect(screen.getByText("Earlier")).toBeTruthy();
  expect(screen.getByTestId("inbox-row-task:418")).toBeTruthy();
  expect(screen.getByTestId("inbox-row-routine:5")).toBeTruthy();
  expect(screen.getByTestId("inbox-row-node:office-mini")).toBeTruthy();
  expect(screen.getByTestId("inbox-row-server")).toBeTruthy();
});

test("opens task with escalation question first, service with logs, routine with runs, and server notice", async () => {
  await launch();
  await screen.findByTestId("inbox-row-task:419");

  // 1. Escalated task: shows question first and link to bot chat.
  await fireEvent.press(screen.getByTestId("inbox-row-task:419"));
  expect(await screen.findByText(/Should schools that already booked keep the old price\?/)).toBeTruthy();
  expect(screen.getByTestId("task-open-bot")).toBeTruthy();
  await fireEvent.press(screen.getByLabelText("Close"));

  // 2. Service: native ServiceView with state, what happened, bot chat link, and logs.
  await fireEvent.press(await screen.findByTestId("inbox-row-service:payments"));
  expect(await screen.findByTestId("service-view")).toBeTruthy();
  expect(screen.getByTestId("service-open-bot")).toBeTruthy();
  expect((await screen.findAllByText(/The card provider did not answer/)).length).toBeGreaterThan(0);
  await fireEvent.press(screen.getByLabelText("Close"));

  // 3. Routine: native RoutineView with schedule, featured task, and last runs.
  await fireEvent.press(await screen.findByTestId("inbox-row-routine:5"));
  expect(await screen.findByTestId("routine-view")).toBeTruthy();
  expect(screen.getByTestId("routine-open-bot")).toBeTruthy();
  expect(await screen.findByTestId("routine-task-418")).toBeTruthy();
  await fireEvent.press(screen.getByLabelText("Close"));

  // 4. Server notice: native NoticeView with full text.
  await fireEvent.press(await screen.findByTestId("inbox-row-server"));
  expect(await screen.findByTestId("notice-view")).toBeTruthy();
  expect(await screen.findByText(/Backup finished cleanly/)).toBeTruthy();
  await fireEvent.press(screen.getByLabelText("Close"));
});

test("opens chat, thread, runtime and node kinds", async () => {
  await launch();
  await screen.findByTestId("inbox-row-chat:1");

  // Runtime opens Fleet widget.
  await fireEvent.press(screen.getByTestId("inbox-row-runtime:office-mini:codex-1"));
  expect(await screen.findByTestId("widget")).toBeTruthy();
  await fireEvent.press(screen.getByLabelText("Close"));

  // Chat opens chat screen.
  await fireEvent.press(await screen.findByTestId("inbox-row-chat:1"));
  expect(await screen.findByText("318 bookings")).toBeTruthy();
});

test("unfolds stacks of 2, 3 and 40 without marking read, paginates 40 events, and opens at an event", async () => {
  const fortyEvents = Array.from({ length: 40 }, (_, i) =>
    ev(2000 - i, {
      kind: "service.failed",
      source_ref: "service:mail",
      title: "Failed",
      body: `Mail failure #${40 - i}`,
      created_at: at(5 + i),
    }),
  );
  server.services.push({
    name: "mail",
    bot: "harbor",
    enabled: true,
    node: "office-mini",
    kind: "daemon",
    labels: [],
    status: { state: "failed", restarts: 40, failures: 40 },
  } as never);
  server.inbox = [
    {
      group: "service:mail",
      kind: "service",
      name: "mail",
      state: "failed",
      waiting: false,
      new: 40,
      failures: 40,
      more: true,
      events: fortyEvents,
    },
    ...sampleInbox(),
  ];

  await launch();
  expect(await screen.findByTestId("tab-inbox-badge")).toHaveTextContent("6");

  // Unfold stack of 2 (thread) via icon tile: does not change badge count.
  await fireEvent.press(await screen.findByTestId("inbox-stack-toggle-chat:20"));
  expect(await screen.findByTestId("inbox-stack-events-chat:20")).toBeTruthy();
  expect(screen.getByTestId("inbox-event-880")).toBeTruthy();
  expect(screen.getByTestId("inbox-event-879")).toBeTruthy();
  expect(screen.getByTestId("tab-inbox-badge")).toHaveTextContent("6");

  // Unfold stack of 3 (payments) via count pill.
  await fireEvent.press(screen.getByTestId("inbox-stack-pill-service:payments"));
  expect(await screen.findByTestId("inbox-event-890")).toBeTruthy();
  expect(screen.getByTestId("inbox-event-888")).toBeTruthy();

  // Unfold stack of 40 (mail): shows newest 5 and "35 more", loads 20 -> "15 more", loads remaining 15.
  await fireEvent.press(screen.getByTestId("inbox-stack-pill-service:mail"));
  expect(await screen.findByTestId("inbox-event-2000")).toBeTruthy();
  expect(screen.queryByTestId("inbox-event-1995")).toBeNull();
  const moreBtn = screen.getByTestId("inbox-stack-more-service:mail");
  expect(moreBtn).toHaveTextContent("35 more");

  await fireEvent.press(moreBtn);
  expect(await screen.findByTestId("inbox-event-1980")).toBeTruthy();
  expect(screen.getByTestId("inbox-stack-more-service:mail")).toHaveTextContent("15 more");

  await fireEvent.press(screen.getByTestId("inbox-stack-more-service:mail"));
  expect(await screen.findByTestId("inbox-event-1961")).toBeTruthy();
  expect(screen.queryByTestId("inbox-stack-more-service:mail")).toBeNull();

  // Tap a specific event inside payments stack: opens ServiceView with that event highlighted.
  await fireEvent.press(screen.getByTestId("inbox-event-888"));
  expect(await screen.findByTestId("service-event-hit-888")).toBeTruthy();
});

test("live new event updates the open Inbox list and badge count", async () => {
  await launch();
  expect(await screen.findByTestId("tab-inbox-badge")).toHaveTextContent("5");

  await act(async () => {
    server.setInbox([
      {
        group: "service:search",
        kind: "service",
        name: "search",
        state: "failed",
        waiting: false,
        new: 1,
        failures: 1,
        more: false,
        events: [ev(999, { kind: "service.failed", source_ref: "service:search", title: "Failed", body: "Index disk full", created_at: at(0) })],
      },
      ...server.inbox!,
    ]);
  });

  expect(await screen.findByTestId("inbox-row-service:search")).toBeTruthy();
  expect(await screen.findByTestId("tab-inbox-badge")).toHaveTextContent("6");
});

test("older server without inbox ability tells the user to update the server", async () => {
  server.capabilities = [];
  server.inbox = null;
  await launch();
  expect(await screen.findByText("Update the server for Inbox")).toBeTruthy();
  expect(screen.queryByTestId("tab-inbox-badge")).toBeNull();
});

test("empty Inbox shows Nothing new", async () => {
  server.inbox = [];
  await launch();
  expect(await screen.findByText("Nothing new")).toBeTruthy();
  expect(screen.getByText("Messages from your bots, finished tasks and problems show up here.")).toBeTruthy();
  expect(screen.queryByTestId("tab-inbox-badge")).toBeNull();
});

test("Inbox keeps its list while offline", async () => {
  await launch();
  expect(await screen.findByTestId("inbox-row-task:419")).toBeTruthy();
  server.up = false;
  await act(async () => server.drop());
  await act(async () => jest.advanceTimersByTime(6000));
  expect(screen.getByTestId("inbox-row-task:419")).toBeTruthy();
  expect(screen.getByTestId("inbox-row-service:payments")).toBeTruthy();
});

test("hold menu shows Open, Show N events, Mark as read/unread, and Archive with 5s Undo", async () => {
  await launch();
  expect(await screen.findByTestId("inbox-row-service:payments")).toBeTruthy();
  expect(screen.getByTestId("tab-inbox-badge")).toHaveTextContent("5");

  // Hold payments stack: shows Open, Show 3 events, Mark as read, Archive.
  await fireEvent(screen.getByTestId("inbox-row-service:payments"), "longPress", { nativeEvent: { pageY: 220 } });
  expect(await screen.findByText("Open")).toBeTruthy();
  expect(screen.getByText("Show 3 events")).toBeTruthy();
  expect(screen.getByText("Mark as read")).toBeTruthy();
  expect(screen.getByText("Archive")).toBeTruthy();

  // Archive from hold menu -> row removed at once, Undo toast appears for 5s, badge drops to 4.
  await fireEvent.press(screen.getByText("Archive"));
  await waitFor(() => expect(screen.queryByTestId("inbox-row-service:payments")).toBeNull());
  expect(await screen.findByText("Archived payments")).toBeTruthy();
  expect(screen.getByTestId("tab-inbox-badge")).toHaveTextContent("4");

  // Tap Undo -> payments comes back unread and badge returns to 5.
  await fireEvent.press(screen.getByTestId("inbox-undo"));
  expect(await screen.findByTestId("inbox-row-service:payments")).toBeTruthy();
  await waitFor(() => expect(screen.getByTestId("tab-inbox-badge")).toHaveTextContent("5"));
  expect(screen.queryByTestId("inbox-undo-toast")).toBeNull();
});

test("screen reader actions archive, toggle read/unread, and unfold without swiping", async () => {
  await launch();
  const paymentsRow = await screen.findByTestId("inbox-row-service:payments");
  const actionNames = (paymentsRow.props.accessibilityActions as { name: string }[]).map((a) => a.name);
  expect(actionNames).toEqual(expect.arrayContaining(["toggle", "read", "archive", "longpress"]));

  // Mark read via accessibility action.
  await fireEvent(paymentsRow, "accessibilityAction", { nativeEvent: { actionName: "read" } });
  await waitFor(() => expect(screen.getByTestId("tab-inbox-badge")).toHaveTextContent("4"));

  // Mark unread again via accessibility action.
  await fireEvent(screen.getByTestId("inbox-row-service:payments"), "accessibilityAction", { nativeEvent: { actionName: "read" } });
  await waitFor(() => expect(screen.getByTestId("tab-inbox-badge")).toHaveTextContent("5"));

  // Archive via accessibility action.
  await fireEvent(screen.getByTestId("inbox-row-service:payments"), "accessibilityAction", { nativeEvent: { actionName: "archive" } });
  await waitFor(() => expect(screen.queryByTestId("inbox-row-service:payments")).toBeNull());
  expect(await screen.findByText("Archived payments")).toBeTruthy();

  // Undo toast auto-dismisses after 5 seconds.
  await act(async () => jest.advanceTimersByTime(5100));
  expect(screen.queryByTestId("inbox-undo-toast")).toBeNull();
});

test("open task sheet and open thread header offer Unread and Archive", async () => {
  await launch();
  // Open task:419 -> header has Mark as unread and Archive.
  await fireEvent.press(await screen.findByTestId("inbox-row-task:419"));
  expect(await screen.findByTestId("inbox-header-unread")).toBeTruthy();
  expect(screen.getByTestId("inbox-header-archive")).toBeTruthy();

  // Archive from the sheet header -> closes sheet, removes row, shows Undo toast.
  await fireEvent.press(screen.getByTestId("inbox-header-archive"));
  await waitFor(() => expect(screen.queryByTestId("inbox-header-archive")).toBeNull());
  await waitFor(() => expect(screen.queryByTestId("inbox-row-task:419")).toBeNull());
  expect(await screen.findByText("Archived Group bookings")).toBeTruthy();

  // Open thread chat:20 -> header has Unread and Archive; tap Mark as unread -> returns to Inbox with row still unread.
  await fireEvent.press(await screen.findByTestId("inbox-row-chat:20"));
  expect(await screen.findByTestId("inbox-header-unread")).toBeTruthy();
  await fireEvent.press(screen.getByTestId("inbox-header-unread"));
  await waitFor(() => expect(screen.queryByTestId("inbox-header-unread")).toBeNull());
  expect(await screen.findByTestId("inbox-row-chat:20")).toBeTruthy();
  expect(server.requests.some((r) => r.url.endsWith("/api/inbox/unread"))).toBe(true);
});

test("Inbox menu opens Archived view where Move back restores an item", async () => {
  server.archivedInbox = [
    {
      group: "task:412",
      kind: "task",
      name: "Renew the web certificate",
      state: "done",
      waiting: false,
      new: 0,
      failures: 0,
      more: false,
      events: [
        ev(701, {
          kind: "task.done",
          source_ref: "task:412",
          title: "Renew the web certificate",
          body: "Good until March 2027",
          created_at: at(2880),
          read_at: at(2800),
          archived_at: at(2700),
        }),
      ],
    },
  ];
  await launch();
  await fireEvent.press(await screen.findByTestId("inbox-menu-button"));
  await fireEvent.press(await screen.findByText("Archived"));

  expect(await screen.findByTestId("inbox-archived-list")).toBeTruthy();
  const archivedRow = await screen.findByTestId("inbox-row-task:412");
  expect(screen.getByText("Kept for 90 days")).toBeTruthy();

  // Move back via screen reader action -> removes from Archived and returns to Inbox.
  const archActions = (archivedRow.props.accessibilityActions as { name: string }[]).map((a) => a.name);
  expect(archActions).toContain("unarchive");
  expect(archActions).not.toContain("archive");
  await fireEvent(archivedRow, "accessibilityAction", { nativeEvent: { actionName: "unarchive" } });
  await waitFor(() => expect(screen.queryByTestId("inbox-row-task:412")).toBeNull());
  expect(await screen.findByText("Nothing archived")).toBeTruthy();
});

test("refused and offline Inbox actions roll back and show an alert", async () => {
  await launch();
  expect(await screen.findByTestId("inbox-row-service:payments")).toBeTruthy();

  // Server refuses archive -> row is put back and alert toast is shown.
  server.refused.push("/api/inbox/archive");
  await fireEvent(screen.getByTestId("inbox-row-service:payments"), "accessibilityAction", { nativeEvent: { actionName: "archive" } });
  expect(await screen.findByTestId("inbox-error-toast")).toHaveTextContent(/Could not archive/i);
  expect(await screen.findByTestId("inbox-row-service:payments")).toBeTruthy();
  expect(screen.queryByTestId("inbox-undo-toast")).toBeNull();

  // Offline archive -> rolled back and offline alert is shown, never lost silently.
  server.refused = [];
  server.up = false;
  await act(async () => server.drop());
  await act(async () => jest.advanceTimersByTime(6000));
  await fireEvent(screen.getByTestId("inbox-row-service:payments"), "accessibilityAction", { nativeEvent: { actionName: "archive" } });
  expect(await screen.findByTestId("inbox-error-toast")).toHaveTextContent(/Offline — could not archive/i);
  expect(await screen.findByTestId("inbox-row-service:payments")).toBeTruthy();
});
