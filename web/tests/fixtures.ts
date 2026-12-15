import type { Locator, Page } from "@playwright/test";
import { expect } from "@playwright/test";
import type { StatsRun } from "../lib/stats";
// Read-only API fixture for the desk: an ops queue, live and ended runs,
// per-state counts, and a spec that exercises compact Markdown.
const spec = `## Outcome

The dashboard opens on one **Overview** desk page.

1. Ops queue, live runs, and counts together.
2. The full task list stays as a secondary page.

### Verify

- \`npm test\` passes.
- Browser tests cover the desk.

\`\`\`sh
cd infra/dashboard && npm ci && npm test
\`\`\`

| Area | Agent |
| --- | --- |
| dashboard | claude |
`;
const at = (minutes: number) =>
  new Date(Date.UTC(2026, 9, 28, 1, minutes)).toISOString();
const rows: [number, string, string, string][] = [
  [1, "Rotate lab registry certificate", "atlas", "escalated"],
  [2, "Approve orbit backtest rollout", "orbit", "escalated"],
  [3, "Make dashboard Overview a desk page", "atlas", "in_progress"],
  [4, "Verify Lark reply ledger fix", "atlas", "pending"],
  [5, "Ship tundra-desk weekly digest", "tundra-desk", "pending"],
  [6, "Archive alder experiments", "alder", "done"],
  [7, "Triage summit-desk intake", "summit-desk", "escalated"],
  [8, "Close out shipped dashboard rebuild", "atlas", "done"],
];
export const tasks = rows.map(([id, title, label, state]) => ({
  id,
  title,
  labels: [label],
  state,
  detail: spec,
  created_at: at(id),
  updated_at: at(id + 10),
  runs: 1,
}));
export const runs = [
  {
    id: 11,
    task_id: 3,
    agent: "claude",
    mode: "dispatch",
    started_at: at(20),
    ended_at: null,
    exit_code: null,
    current_activity: "npm run test:browser",
    last_activity_at: at(40),
    log_path: "/home/agent/.local/state/axe/logs/run 11.log",
    session_id: "48205d0b-549b-41f5-8e11-3ff79df32d56",
  },
  {
    id: 10,
    task_id: 4,
    agent: "codex",
    mode: "dispatch",
    started_at: at(5),
    ended_at: at(15),
    exit_code: 0,
    current_activity: "axe task set 4 --state done",
    last_activity_at: at(15),
    log_path: "/home/agent/.local/state/axe/logs/run-10.log",
    session_id: "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b",
  },
];
// Block notes for the ops queue (`/api/overview` `ops_queue`), by task id.
const blockers: Record<number, [string, string]> = {
  1: ["dispatcher", "max_runs exceeded (20 >= 20)"],
  2: ["agent", "ESCALATE tier=high ceiling=medium: needs approval"],
  7: ["agent", "PR head moved since last review"],
  22: ["ops", "human must confirm scope"],
};
type FixtureTask = (typeof tasks)[number] & {
  owner?: string | null;
  status?: string;
  not_before?: string | null;
  waiting_on?: number[];
};
// Mirrors the server: stored blocked is an actionable hold; a pending task with
// unfinished prerequisites is a dependency wait without block context.
const queueOf = (list: FixtureTask[]) =>
  list
    .filter((t) => ["blocked", "escalated"].includes(t.status || t.state))
    .map((t) =>
      ["blocked", "escalated"].includes(t.state)
        ? {
            ...t,
            kind: "hold",
            actionable: true,
            blocked_by: blockers[t.id]?.[0] ?? null,
            blocked_at: t.updated_at,
            blocker: blockers[t.id]
              ? `blocked: ${blockers[t.id][1]}\nresolver: ops: decide\nresume: axe task set ${t.id} --state pending`
              : null,
          }
        : {
            ...t,
            kind: "dependency",
            actionable: false,
            blocked_by: null,
            blocked_at: null,
            blocker: null,
          },
    );
/**
 * Fan-in: #22 (manual hold) and #23 wait on #21; #22 also needs done #20.
 * With `finished`, #21 is done: #23 becomes ready, #22 keeps its hold.
 */
export function depTasks(finished = false) {
  const base = (id: number, title: string, label: string) => ({
    ...tasks[0],
    id,
    title,
    labels: [label],
    created_at: at(id),
    updated_at: at(id + 10),
  });
  const s21 = finished ? "done" : "in_progress";
  const ref = (id: number, title: string, state: string, status = state) => ({
    id,
    title,
    state,
    status,
  });
  const r20 = ref(20, "Build dependency storage", "done");
  const r21 = ref(21, "Build dependency dashboard", s21);
  const r22 = ref(22, "Integrate dependencies", "blocked");
  const r23 = ref(
    23,
    "Document dependencies",
    "pending",
    finished ? "pending" : "blocked",
  );
  const wait = finished ? [] : [21];
  return [
    {
      ...base(20, r20.title, "atlas"),
      state: "done",
      status: "done",
      waiting_on: [],
      deps: { blocked_by: [], blocks: [r22] },
    },
    {
      ...base(21, r21.title, "orbit"),
      state: s21,
      status: s21,
      waiting_on: [],
      deps: { blocked_by: [], blocks: [r22, r23] },
    },
    {
      ...base(22, r22.title, "atlas"),
      state: "escalated",
      status: "escalated",
      waiting_on: wait,
      deps: { blocked_by: [r20, r21], blocks: [] },
    },
    {
      ...base(23, r23.title, "atlas"),
      state: "pending",
      status: r23.status,
      waiting_on: wait,
      deps: { blocked_by: [r21], blocks: [] },
    },
  ];
}
export const counts = tasks.map((t) => ({
  state: t.state,
  count: 1,
}));
// Enough tasks for a second list page.
export const manyTasks = [
  ...tasks,
  ...Array.from({ length: 30 }, (_, i) => ({
    ...tasks[2],
    id: 100 + i,
    title: `Backlog task ${100 + i}`,
    created_at: at(30 + i),
  })),
];
/** `GET /api/version`: the server's build. */
export const serverVersion = {
  version: "0.5.3 (dfe3a939ab12)",
  commit: "dfe3a939ab12cd34ef56ab78cd90ef12ab34cd56",
};
/**
 * `GET /api/tasks` as the server answers it: the portal's list rows without
 * detail (`fields=list`, always whole here), the ids whose id, title or detail
 * hold `q` (`fields=id`), else the full array.
 */
export function taskListAnswer<T extends { id: number; title: string; detail?: string }>(
  url: URL,
  list: T[],
) {
  const fields = url.searchParams.get("fields");
  if (fields === "list")
    return { cursor: 1, full: true, tasks: list.map(({ detail: _, ...row }) => row) };
  if (fields === "id") {
    const q = (url.searchParams.get("q") || "").toLowerCase();
    return list
      .filter((t) => `${t.id} ${t.title} ${t.detail ?? ""}`.toLowerCase().includes(q))
      .map((t) => t.id);
  }
  return list;
}
export async function mockDesk(page: Page, list: FixtureTask[] = tasks) {
  await page.route("http://axe.test/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/stream") {
      await route.abort();
      return;
    }
    // Tunnels are off unless a test turns them on (tunnels.spec.ts).
    if (url.pathname === "/api/tunnels") {
      await route.fulfill({
        status: 404,
        json: { error: "tunnels are not enabled on this server" },
        headers: { "Access-Control-Allow-Origin": "*" },
      });
      return;
    }
    const match = url.pathname.match(/^\/api\/tasks\/(\d+)(\/events)?$/);
    const task = match && list.find((t) => t.id === Number(match[1]));
    const result =
      url.pathname === "/api/tasks"
        ? taskListAnswer(url, list)
        : url.pathname === "/api/version"
          ? serverVersion
        : url.pathname === "/api/stats/history"
          ? { events: [], routines: [], runs: [] }
          : url.pathname === "/api/overview"
          ? { counts, ops_queue: queueOf(list), running: 1 }
          : url.pathname === "/api/runs"
            ? url.searchParams.get("task")
              ? runs.filter(
                  (r) => r.task_id === Number(url.searchParams.get("task")),
                )
              : runs
            : match?.[2]
              ? [
                  {
                    id: 1,
                    at: at(1),
                    actor: "human",
                    kind: "note",
                    body: "## Note\n\nHuman approved spec.\n\n- keep it small\n- ship behind PR",
                    from_value: null,
                    to_value: null,
                  },
                ]
              : task;
    await route.fulfill({
      json: result,
      headers: { "Access-Control-Allow-Origin": "*" },
    });
  });
}

export type StatsEvent = {
  id: number;
  kind: string;
  at: string;
  from_value?: string | null;
  to_value?: string | null;
};
/**
 * Serves `GET /api/stats/history` (the only per-task source Stats reads):
 * `eventsOf(id)` for each task in `ids`, and the routine occurrence IDs.
 * `runs` are its run rows; `onRead` sees each request.
 */
export async function mockStatsHistory(
  page: Page,
  ids: number[],
  eventsOf: (id: number) => StatsEvent[],
  routines: number[] = [],
  {
    onRead,
    runs: statsRuns = [],
  }: {
    onRead?: () => Promise<void> | void;
    runs?: StatsRun[];
  } = {},
) {
  await page.route("**/api/stats/history", async (route) => {
    await onRead?.();
    await route
      .fulfill({
        headers: { "Access-Control-Allow-Origin": "*" },
        json: {
          events: ids.flatMap((id) =>
            eventsOf(id).map((e) => ({
              from_value: null,
              to_value: null,
              ...e,
              task_id: id,
            })),
          ),
          routines,
          runs: statsRuns,
        },
      })
      .catch(() => {}); // the page aborted this read
  });
}

export const timedTasks = [
  { ...tasks[3], status: "blocked", waiting_on: [], not_before: "2099-11-09T09:00:00Z" },
  {
    ...tasks[5], state: "pending", status: "blocked", waiting_on: [], not_before: "2099-11-09T09:00:00Z",
    wait: { kind: "retry", reason: "429 quota_exhausted: usage limit", class: "quota_exhausted", by: "dispatcher" },
  },
  {
    ...tasks[6], state: "pending", status: "blocked", waiting_on: [], not_before: "2099-11-09T09:00:00Z",
    wait: { kind: "wait", reason: "check CI run 123; green -> merge", by: "agent" },
  },
  { ...tasks[4], status: "blocked", waiting_on: [4], not_before: "2099-11-09T09:00:00Z" },
];

// The styled Select (components/ui/select.tsx) is a combobox button with a
// listbox; it carries its committed value in data-value.
export async function choose(trigger: Locator, value: string) {
  await trigger.click();
  const page = trigger.page();
  await page
    .locator(`[role="listbox"] [role="option"][data-value="${value}"]`)
    .click();
  // A multi-select stays open for more choices; close it as a user would
  // (focus stays on its trigger).
  const multi = page.locator('[role="listbox"][aria-multiselectable="true"]');
  if (await multi.count()) {
    await page.keyboard.press("Escape");
    await expect(multi).toHaveCount(0);
  }
}
/** A toast in the app-wide stack (@axe-os/ui ToastProvider) with `text`. */
export function notice(page: Page, text: string | RegExp): Locator {
  return page.getByRole("region", { name: "Notifications" }).getByText(text);
}
