/** Overviews in the sheet: found by search, opened, narrowed and kept live; what they say with nothing to show; and that a closed one reads nothing. */
import { act, fireEvent, screen, waitFor } from "@testing-library/react-native";
import { router } from "expo-router";
import { renderRouter } from "expo-router/testing-library";
import * as SecureStore from "expo-secure-store";
import { AppState, StyleSheet, type AppStateStatus } from "react-native";
import { SAMPLE_NOW, sampleBotRuns, sampleLoad, sampleNodes, sampleRuntimes, sampleTaskRuns, sampleTasks } from "../../packages/client-core/src/widget-sample";
import { session } from "./session";
import { Server, said } from "./test/server";

const { kept } = SecureStore as unknown as { kept: Map<string, string> };
let server: Server;
let hour = 0;

beforeEach(() => {
  // Each test at its own hour: a tap in the last one is long ago.
  jest.useFakeTimers({ now: SAMPLE_NOW + ++hour * 3_600_000, advanceTimers: true });
  kept.clear();
  server = new Server().install();
  server.tasks = structuredClone(sampleTasks) as never;
  server.taskRuns = structuredClone(sampleTaskRuns) as never;
  server.botRuns = structuredClone(sampleBotRuns);
  server.nodes = structuredClone(sampleNodes);
  server.loads = { "office-mini": sampleLoad };
  server.runtimes = structuredClone(sampleRuntimes);
  server.refs = Object.fromEntries(sampleTasks.map((t) => [`task:${t.id}`, { title: t.title }]));
  server.logs = { "task/77": [said(4, "I time the calendar on a copy.")] };
});
afterEach(async () => {
  await act(() => session.disconnect());
  jest.useRealTimers();
});

const rest = (ms = 600) => act(async () => jest.advanceTimersByTime(ms));
const rows = () => screen.queryAllByTestId(/^row-/).map((r) => String(r.props.testID).slice("row-".length));
const path = () => (screen as unknown as { getPathname(): string }).getPathname();
const press = async (name: string | RegExp, role = "button") => {
  await rest();
  await fireEvent.press(screen.getByRole(role as "button", { name }));
};
const choose = async (filter: RegExp, option: string) => {
  await press(filter);
  await press(option, "menuitem");
  await rest();
};
async function open(id: string) {
  kept.set("axe.server", JSON.stringify({ url: server.origin, key: server.key }));
  await renderRouter("./src/app", { initialUrl: "/" });
  await rest();
  await act(async () => router.push({ pathname: "/open", params: { to: id } }));
  await rest();
}
/** The requests made while `during` runs. */
async function asked(during: () => Promise<unknown>) {
  const from = server.requests.length;
  await during();
  return server.requests.slice(from).map((r) => r.url.slice(server.origin.length));
}

test.each([
  ["spend", "cost", "Cost & Usage", "Model"],
  ["asks", "attention", "Attention", "Unrated cards"],
  ["goals", "goals", "Goals", "faster-checkout"],
  ["fleet", "fleet", "Fleet", "Team account"],
  ["runs", "runs", "Runs", "Time the calendar on a copy"],
  ["board", "tasks", "Tasks", "Speed up the booking calendar"],
])("search finds an overview by “%s” and opens it", async (typed, id, title, has) => {
  kept.set("axe.server", JSON.stringify({ url: server.origin, key: server.key }));
  await renderRouter("./src/app", { initialUrl: "/" });
  await rest();
  await fireEvent.press(await screen.findByRole("search", { name: "Search" }));
  await waitFor(() => expect(path()).toBe("/search"));
  await fireEvent.changeText(screen.getByTestId("search-input"), typed);
  await rest();
  await fireEvent.press(await screen.findByTestId(`result-open-${id}-view`));
  expect(await screen.findByRole("header", { name: title })).toBeTruthy();
  expect(await screen.findByText(has)).toBeTruthy();
  await press("Close");
  await waitFor(() => expect(path()).toBe("/search"));
  expect(screen.getByTestId("search-input").props.value).toBe(typed);
});

test("a task opens from its row, its run from there, and Back returns to the filtered list", async () => {
  await open("axe.tasks");
  await waitFor(() => expect(rows()).toEqual(["402", "418", "423", "421", "409"]));
  await choose(/^Owner: /, "harbor");
  await waitFor(() => expect(rows()).toEqual(["418", "421"]));
  await rest();
  await fireEvent.press(screen.getByTestId("row-418"));
  expect(await screen.findByRole("header", { name: "#418" })).toBeTruthy();
  await press("Runs", "tab");
  await rest();
  await fireEvent.press(await screen.findByTestId("run-77"));
  expect(await screen.findByText("I time the calendar on a copy.")).toBeTruthy();
  await press("Back");
  await press("Back");
  expect(screen.getByRole("header", { name: "Tasks" })).toBeTruthy();
  expect(rows()).toEqual(["418", "421"]);
  expect(screen.getByRole("button", { name: "Owner: harbor" })).toBeTruthy();
});

test("a run opens from its row, and Back returns", async () => {
  await open("axe.runs");
  await waitFor(() => expect(rows()).toEqual(["task-77", "bot-90", "task-76", "bot-89", "bot-12"]));
  expect(screen.getByText("The latest 5 runs of tasks and bots, newest first.")).toBeTruthy();
  await fireEvent.press(screen.getByTestId("row-task-77"));
  expect(await screen.findByText("I time the calendar on a copy.")).toBeTruthy();
  await press("Back");
  expect(rows()).toHaveLength(5);
});

test("the task filters: state, label, order and words, and one tap clears them", async () => {
  await open("axe.tasks");
  await waitFor(() => expect(rows()).toHaveLength(5));
  await press("Done", "tab");
  await waitFor(() => expect(rows()).toEqual(["390"]));
  await press("All", "tab");
  await choose(/^Sort: /, "Task id");
  await waitFor(() => expect(rows()).toEqual(["423", "421", "418", "409", "402", "390"]));
  await choose(/^Label: /, "calendar");
  await waitFor(() => expect(rows()).toEqual(["421", "418"]));
  await press("Search tasks");
  const box = screen.getByPlaceholderText("Search tasks or #id");
  await fireEvent.changeText(box, "map");
  expect(box.props.value).toBe("map");
  await rest();
  expect(await screen.findByText("No tasks match these filters.")).toBeTruthy();
  await press("Clear filters");
  await waitFor(() => expect(rows()).toEqual(["423", "421", "418", "409", "402"]));
});

test("the run filters", async () => {
  await open("axe.runs");
  await waitFor(() => expect(rows()).toHaveLength(5));
  await press("Failed", "tab");
  await waitFor(() => expect(rows()).toEqual(["task-76"]));
  expect(screen.getByText("From the latest 5 runs of tasks and bots, newest first.")).toBeTruthy();
  await choose(/^Runs of: /, "Bot runs");
  expect(screen.getByText("No failed runs recently.")).toBeTruthy();
  await press("Show all runs");
  expect(rows()).toHaveLength(5);
});

test("a change on the server shows without a touch", async () => {
  await open("axe.tasks");
  await waitFor(() => expect(rows()).toHaveLength(5));
  server.tasks = server.tasks.map((t) => (t.id === 421 ? { ...t, title: "Calendar sync keeps the last day", updated_at: new Date().toISOString() } : t));
  await act(async () => server.touch("tasks"));
  await rest(1500);
  expect(await screen.findByText("Calendar sync keeps the last day")).toBeTruthy();
  expect(rows()[0]).toBe("421");
});

test("fleet follows a node that goes offline", async () => {
  await open("axe.fleet");
  expect(await screen.findByLabelText("Nodes online: 1/2")).toBeTruthy();
  expect(await screen.findByText("Team account")).toBeTruthy();
  server.nodes = server.nodes.map((n) => ({ ...n, connected: false }));
  await act(async () => server.touch("node"));
  await rest(1500);
  expect(await screen.findByLabelText("Nodes online: 0/2")).toBeTruthy();
});

/** What an overview reads. */
const reads = (urls: string[]) => urls.filter((u) => /^\/api\/(tasks|runs|bot-runs|nodes|node|runtimes|refs|stats|asks|goals)\b/.test(u));

test.each(["axe.tasks", "axe.fleet", "axe.runs", "axe.cost", "axe.goals", "axe.attention"])("%s asks for nothing while the app is away, nor once it is closed", async (id) => {
  const seen = new Set<(s: AppStateStatus) => void>();
  jest.spyOn(AppState, "addEventListener").mockImplementation((_, cb) => {
    seen.add(cb as (s: AppStateStatus) => void);
    return { remove: () => void seen.delete(cb as (s: AppStateStatus) => void) } as never;
  });
  const go = async (s: AppStateStatus) => {
    await act(async () => [...seen].forEach((cb) => cb(s)));
    // What was on its way comes in.
    await rest(1000);
  };
  // Every topic there is, twice, then two minutes for anything that asks by itself.
  const changes = () =>
    asked(async () => {
      for (let i = 0; i < 2; i++) {
        await act(async () => server.touch("*"));
        await rest(i ? 120_000 : 2000);
      }
    });
  await open(id);
  await rest(2000);
  expect(reads(await changes()).length).toBeGreaterThan(0);
  // Another app is over this one: the socket is still there.
  await go("inactive");
  expect(reads(await changes())).toEqual([]);
  await go("active");
  expect(reads(await changes()).length).toBeGreaterThan(0);
  await press("Close");
  await rest(1000);
  expect(reads(await changes())).toEqual([]);
  jest.restoreAllMocks();
});

test.each([
  ["axe.cost", "No runs in this range."],
  ["axe.goals", "No goals yet."],
  ["axe.attention", "No unrated cards."],
  ["axe.tasks", "No active tasks."],
  ["axe.runs", "No runs yet."],
  ["axe.fleet", "No nodes yet."],
])("%s with nothing to show says so", async (id, says) => {
  Object.assign(server, { goals: [], asks: [], costs: {}, tasks: [], taskRuns: [], botRuns: [], nodes: [], loads: {}, runtimes: [] });
  await open(id);
  expect(await screen.findByText(says)).toBeTruthy();
});

test.each([
  ["axe.tasks", ["/api/tasks"], /^Unable to load tasks/],
  ["axe.runs", ["/api/runs", "/api/bot-runs"], /^Unable to load runs/],
  ["axe.fleet", ["/api/nodes"], /^Unable to load nodes/],
])("%s this key may not read says so, and Retry asks again", async (id, paths, says) => {
  server.refused = paths;
  await open(id);
  expect(await screen.findByText(says)).toBeTruthy();
  expect(rows().filter((r) => !/claude|codex/.test(r))).toEqual([]);
  server.refused = [];
  await press("Retry");
  await rest();
  await waitFor(() => expect(screen.queryByText(says)).toBeNull());
});

test("what takes long says it is loading", async () => {
  let go = () => {};
  server.wait = (url) => (/api\/tasks/.test(url) ? new Promise((done) => (go = done)) : undefined);
  await open("axe.tasks");
  expect(await screen.findByText("Loading tasks…")).toBeTruthy();
  server.wait = undefined;
  await act(async () => go());
  await act(async () => server.touch("tasks"));
  await rest(1500);
  await waitFor(() => expect(screen.queryByText("Loading tasks…")).toBeNull());
});

test("offline the rows stay, and are new again when the server is back", async () => {
  await open("axe.tasks");
  await waitFor(() => expect(rows()).toHaveLength(5));
  server.up = false;
  // They are asked for again while the line is dying.
  await act(async () => void session.hub.touch("tasks", { force: true }));
  await act(async () => server.drop());
  await rest(8000);
  expect(await screen.findByText(/Can't reach/)).toBeTruthy();
  expect(rows()).toHaveLength(5);
  server.tasks = server.tasks.filter((t) => t.id !== 409);
  server.up = true;
  await fireEvent.press(screen.getByRole("button", { name: "Retry" }));
  await rest(3000);
  await waitFor(() => expect(rows()).toHaveLength(4));
});

test("a long list makes only the rows near the screen", async () => {
  server.tasks = Array.from({ length: 180 }, (_, i) => ({ ...server.tasks[1], id: 1000 + i, title: `Booking ${i}` }));
  await open("axe.tasks");
  await waitFor(() => expect(rows().length).toBeGreaterThan(5));
  expect(rows().length).toBeLessThan(60);
});

test("a filter's menu opens under the finger: a touch in an iPhone's sheet counts pageY from the sheet's top", async () => {
  await open("axe.tasks");
  await rest();
  await fireEvent.press(screen.getByRole("button", { name: /^Owner: / }), { nativeEvent: { pageY: 130, screenY: 480 } });
  const menu = screen.getByLabelText("Owner");
  expect(StyleSheet.flatten(menu.props.style).top).toBe(500);
});

test("a cost link, the amount for one day, each breakdown and a change of range", async () => {
  await open("widget:axe.cost");
  expect(await screen.findByText("$15.50")).toBeTruthy();
  const days = screen.getAllByRole("button", { name: /\$.*runs/ });
  expect(days).toHaveLength(7);
  await fireEvent.press(days[0]!);
  expect(screen.getByText(/· \$1.25 ·/)).toBeTruthy();
  await press("Runtime", "tab");
  expect(screen.getByText("claude-1")).toBeTruthy();
  await press("Bot", "tab");
  expect(screen.getByText("harbor")).toBeTruthy();
  await press("24h", "tab");
  expect(await screen.findByText("$3.10")).toBeTruthy();
  expect(screen.queryByTestId("cost-day-0")).toBeNull();
  await press("30d", "tab");
  expect(await screen.findByText("$62.00")).toBeTruthy();
  expect(screen.getAllByRole("button", { name: /\$.*runs/ })).toHaveLength(30);
});

test("Attention keeps escalations outside the window and opens a card’s task", async () => {
  await open("widget:axe.attention");
  expect(await screen.findByText("Send the reminder today?")).toBeTruthy();
  await press("24h", "tab");
  expect(await screen.findByText("No unrated cards.")).toBeTruthy();
  expect(screen.getByText("Release 4.2")).toBeTruthy();
  await press("30d", "tab");
  await press(/Send the reminder today/);
  expect(await screen.findByRole("header", { name: "#418" })).toBeTruthy();
});

test("a goal opens in place, reading its progress only then", async () => {
  await open("widget:axe.goals");
  expect(server.requests.some((r) => r.url.includes("/events?trajectory"))).toBe(false);
  await press(/faster-checkout/);
  expect(await screen.findByText("Checkout now takes 0.3 seconds.")).toBeTruthy();
  expect(screen.getByText("Checkout answers in under half a second, also on a Saturday.")).toBeTruthy();
  expect(screen.getByText(/Spend this week.*\$12.40 of \$20.00/)).toBeTruthy();
});

test.each([["cost", "/api/stats/cost"], ["goals", "/api/goals"], ["attention", "/api/asks"]])("%s says when the key cannot read it", async (id, route) => {
  server.refused = [route!];
  await open(`axe.${id}`);
  expect(await screen.findByText(/This key can’t read/)).toBeTruthy();
});

test("an unavailable card list leaves escalations in reach and retries the asks", async () => {
  server.fail(/GET \/api\/asks/, { status: 503, error: "busy" });
  await open("axe.attention");
  expect(await screen.findByText(/Couldn’t load asks/)).toBeTruthy();
  expect(screen.getByText("Release 4.2")).toBeTruthy();
  await press("Retry");
  expect(await screen.findByText("Send the reminder today?")).toBeTruthy();
});

test("a goal link opens a closed goal and a missing goal says so", async () => {
  server.goals[0]!.state = "done";
  await open("goal:faster-checkout");
  expect(await screen.findByText("Checkout now takes 0.3 seconds.")).toBeTruthy();
  server.goals = [];
  await act(async () => server.touch("goals"));
  await rest(1500);
  expect(await screen.findByText("This goal is no longer available.")).toBeTruthy();
  expect(screen.queryByText("Checkout now takes 0.3 seconds.")).toBeNull();
});

test("a slow cost read says so, and a day has a spoken amount and selection", async () => {
  let go = () => {};
  server.wait = (url) => url.includes("/api/stats/cost") ? new Promise((done) => (go = done)) : undefined;
  await open("axe.cost");
  expect(await screen.findByText("Loading cost and usage…")).toBeTruthy();
  server.wait = undefined;
  await act(async () => go());
  const bar = await screen.findByRole("button", { name: /· \$1.25 · 2 runs/ });
  await fireEvent.press(bar);
  expect(screen.getByRole("button", { name: /· \$1.25 · 2 runs/, selected: true })).toBeTruthy();
});

test("a goal's budget remains readable when its progress is private", async () => {
  server.refused = ["/api/goals/faster-checkout/events"];
  await open("goal:faster-checkout");
  expect(await screen.findByText("This key can’t read progress.")).toBeTruthy();
  expect(screen.getByText("Attention this week · 1 of 4")).toBeTruthy();
});
