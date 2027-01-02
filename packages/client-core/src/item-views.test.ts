import { describe, expect, it } from "vitest";
import type { InboxNotification, NodeSummary, RoutineRun, RoutineSummary, ServiceSummary } from "@axe-os/api-types";
import { describeRoutineView, describeServerNoticeView, describeServiceView, linkifyNoticeBody } from "./item-views";

const NOW = Date.parse("2027-01-01T10:00:00Z");

function svc(overrides: Partial<ServiceSummary> = {}): ServiceSummary {
  return {
    name: "payments",
    bot: "harbor",
    owner: "bot:harbor",
    enabled: true,
    kind: "daemon",
    restart: "on-failure",
    node: "node:office-mini",
    labels: ["ops", "billing"],
    tunnel: false,
    status: {
      state: "running",
      started_at: "2027-01-01T08:00:00Z",
      restarts: 0,
      failures: 0,
    },
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2027-01-01T08:00:00Z",
    ...overrides,
  };
}

function rtn(overrides: Partial<RoutineSummary> = {}): RoutineSummary {
  return {
    id: 7,
    name: "morning-digest",
    cron: "0 9 * * 1-5",
    timezone: "UTC",
    title: "Compile morning digest",
    owner: "bot:harbor",
    labels: ["ops"],
    repos: ["demo-app"],
    enabled: true,
    archived: false,
    next_at: Math.floor((NOW + 3600_000) / 1000),
    latest_task: 402,
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2027-01-01T09:00:00Z",
    ...overrides,
  };
}

const NODE: NodeSummary = {
  name: "office-mini",
  host: "office-mini.local",
  display_name: "Office Mini",
  state: "active",
  connected: true,
} as unknown as NodeSummary;

describe("describeServiceView", () => {
  it("describes a healthy running service with uptime, node, and bot link", () => {
    const m = describeServiceView({ name: "payments", service: svc(), nodes: [NODE], nodesReady: true, nowMs: NOW });
    expect(m.found).toBe(true);
    expect(m.badge).toEqual({ text: "Running", tone: "neutral" });
    expect(m.botName).toBe("harbor");
    expect(m.nodeLabel).toBe("office-mini");
    expect(m.timeText).toBe("up 2h");
    expect(m.whatHappened).toBeNull();
  });

  it("describes a failed service with danger tone and what-happened detail", () => {
    const m = describeServiceView({
      name: "payments",
      service: svc({
        status: {
          state: "backoff",
          restarts: 3,
          failures: 3,
          last_exit: "exit 1",
          error: "connection refused on :5432",
          next_start_at: "2027-01-01T10:02:00Z",
        },
      }),
      nowMs: NOW,
    });
    expect(m.badge).toEqual({ text: "Restarting", tone: "danger" });
    expect(m.whatHappened).toEqual({
      tone: "danger",
      heading: "Restarting after failure",
      detail: "connection refused on :5432 · restart in 2m",
    });
  });

  it("describes a crash-looping service", () => {
    const m = describeServiceView({
      name: "payments",
      service: svc({
        status: {
          state: "backoff",
          crash_loop_since: "2027-01-01T09:50:00Z",
          restarts: 8,
          failures: 8,
          last_exit: "exit 137",
        },
      }),
      nowMs: NOW,
    });
    expect(m.badge).toEqual({ text: "Crash looping", tone: "danger" });
    expect(m.whatHappened?.tone).toBe("danger");
    expect(m.whatHappened?.heading).toBe("Crash looping");
    expect(m.whatHappened?.detail).toContain("last exit 137");
  });

  it("describes a removed service and keeps any recent inbox events and bot link", () => {
    const ev: InboxNotification = {
      id: 99,
      principal: "owner",
      kind: "service.stopped",
      origin_channel: "",
      source_ref: "service:legacy",
      title: "legacy stopped",
      body: "Removed during cleanup",
      severity: "normal",
      data: { bot: "harbor" },
      created_at: "2027-01-01T09:40:00Z",
      read_at: null,
    };
    const m = describeServiceView({ name: "legacy", service: null, events: [ev], nowMs: NOW });
    expect(m.found).toBe(false);
    expect(m.badge).toEqual({ text: "Removed", tone: "neutral" });
    expect(m.botName).toBe("harbor");
    expect(m.whatHappened?.heading).toBe("Service removed");
    expect(m.recentEvents).toHaveLength(1);
  });

  it("handles an older server payload that lacks optional fields", () => {
    const sparse = { name: "old-svc", enabled: true, kind: "daemon", restart: "always" } as unknown as ServiceSummary;
    const m = describeServiceView({ name: "old-svc", service: sparse, nowMs: NOW });
    expect(m.found).toBe(true);
    expect(m.badge).toEqual({ text: "Pending", tone: "warning" });
    expect(m.labels).toEqual([]);
    expect(m.botName).toBeNull();
    expect(m.nodeLabel).toBeNull();
  });
});

describe("describeRoutineView", () => {
  it("describes schedule, bot link, last runs, and prefers the inbox event's task", () => {
    const runs: RoutineRun[] = [
      { id: 2, task_id: 402, scheduled_at: null, created_at: "2027-01-01T09:00:00Z", state: "done", title: "Compile morning digest" },
      { id: 1, task_id: 390, scheduled_at: null, created_at: "2026-12-31T09:00:00Z", state: "escalated", title: "Compile morning digest" },
    ];
    const ev: InboxNotification = {
      id: 12,
      principal: "owner",
      kind: "routine.escalated",
      origin_channel: "",
      source_ref: "routine:7",
      title: "morning-digest",
      body: "Task #390 escalated",
      severity: "high",
      data: { task_id: 390 },
      created_at: "2026-12-31T09:05:00Z",
      read_at: null,
    };
    const m = describeRoutineView({ routineId: 7, routine: rtn(), runs, events: [ev], nowMs: NOW });
    expect(m.found).toBe(true);
    expect(m.schedule).toBe("0 9 * * 1-5 UTC");
    expect(m.botName).toBe("harbor");
    expect(m.aboutTaskId).toBe(390);
    expect(m.aboutTask?.state).toBe("escalated");
    expect(m.runs).toHaveLength(2);
  });

  it("handles a routine without runs and an older server missing fields", () => {
    const sparse = { id: 8, name: "", title: "", enabled: false, archived: false, next_at: 0, latest_task: null } as unknown as RoutineSummary;
    const m = describeRoutineView({ routineId: 8, routine: sparse, runs: [], runsError: "404 Not Found", nowMs: NOW });
    expect(m.found).toBe(true);
    expect(m.title).toBe("Routine #8");
    expect(m.badge).toEqual({ text: "Paused", tone: "neutral" });
    expect(m.aboutTaskId).toBeNull();
    expect(m.runs).toEqual([]);
    expect(m.runsError).toBe("404 Not Found");
  });
});

describe("describeServerNoticeView & linkifyNoticeBody", () => {
  it("linkifies bare Axe refs while preserving code spans, em-dashes, and existing URLs", () => {
    const body =
      "Check task:42 and service:payments—may fail (bot:harbor). See `task:99` and [custom](https://example.org/docs) and https://status.example.org/incident.";
    const out = linkifyNoticeBody(body);
    expect(out).toContain("[task:42](task:42)");
    expect(out).toContain("[service:payments](service:payments)—may");
    expect(out).toContain("[bot:harbor](bot:harbor)");
    expect(out).toContain("`task:99`");
    expect(out).toContain("[custom](https://example.org/docs)");
    expect(out).toContain("https://status.example.org/incident.");
  });

  it("preserves full text, extracts bot link, and handles older server missing fields", () => {
    const m = describeServerNoticeView({
      notices: [
        {
          id: 50,
          title: "Disk space low",
          body: "Node storage reached 92%. Ask bot:harbor or review task:512 and https://example.org/runbook.",
          severity: "high",
          created_at: "2027-01-01T09:50:00Z",
        },
        {
          id: 49,
        },
      ],
    });
    expect(m.badge).toEqual({ text: "Alert", tone: "danger" });
    expect(m.botName).toBe("harbor");
    expect(m.items).toHaveLength(2);
    expect(m.items[0]!.markdownBody).toContain("[bot:harbor](bot:harbor)");
    expect(m.items[0]!.markdownBody).toContain("[task:512](task:512)");
    expect(m.items[1]!.title).toBe("Server notice");
    expect(m.items[1]!.body).toBe("");
  });
});
