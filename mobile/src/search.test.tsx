/** Search: the same rows as Desktop's ⌘K, what each one opens, a late answer, Back, and what it says when there is nothing. */
import { act, fireEvent, screen, waitFor } from "@testing-library/react-native";
import { renderRouter } from "expo-router/testing-library";
import * as SecureStore from "expo-secure-store";
import * as WebBrowser from "expo-web-browser";
import { sample, sampleSearches, SAMPLE_SHA } from "../../packages/client-core/src/cmdk-sample";
import { marked } from "./search";
import { session } from "./session";
import { Server } from "./test/server";

const { kept } = SecureStore as unknown as { kept: Map<string, string> };
let server: Server;
let hour = 0;

/** How the sample's chats came to be: made, then written in at their last activity. */
function past(s: Server) {
  const ago = (at: string) => (sample.now - Date.parse(at)) / 60_000;
  const roots = new Map<number, number>();
  s.at(9999);
  for (const c of sample.chats) {
    const bot = c.members.at(-1)!.principal.slice("bot:".length);
    if (c.parent_chat_id) roots.set(c.id, s.says(`bot:${bot}`, c.parent_chat_id, c.title!).id);
    else s.makes(c.members[0]!.principal, bot, c.id);
  }
  for (const c of sample.chats) {
    if (c.parent_chat_id) s.thread(c.parent_chat_id, roots.get(c.id)!, c.id);
  }
  for (const c of [...sample.chats].sort((a, b) => a.updated_at.localeCompare(b.updated_at))) {
    s.at(ago(c.updated_at));
    if (c.last_message) s.says(c.members.at(-1)!.principal, c.id, "Done.");
    if (c.archived_at) s.archive(c.id);
  }
  s.rest();
}

beforeEach(() => {
  // Each test at its own hour: a tap in the last one is long ago.
  jest.useFakeTimers({ now: sample.now + ++hour * 3_600_000, advanceTimers: true });
  jest.clearAllMocks();
  kept.clear();
  server = new Server(past).install();
  server.bots = sample.bots.map((b) => b.name);
  server.items = structuredClone(sample.items);
});
afterEach(async () => {
  await act(() => session.disconnect());
  jest.useRealTimers();
});

const rest = (ms = 260) => act(async () => jest.advanceTimersByTime(ms));
const rows = () => screen.queryAllByTestId(/^result-/).map((r) => String(r.props.testID).slice("result-".length));
const at = () => screen as unknown as { getPathname(): string; getSearchParams(): Record<string, string> };
const path = () => at().getPathname();
async function open(from = "/") {
  kept.set("axe.server", JSON.stringify({ url: server.origin, key: server.key }));
  await renderRouter("./src/app", { initialUrl: from });
  await rest();
  await fireEvent.press(await screen.findByRole(from === "/" ? "search" : "button", { name: "Search" }));
  await waitFor(() => expect(path()).toBe("/search"));
  await waitFor(() => expect(rows().length).toBeGreaterThan(0));
}
const input = () => screen.getByTestId("search-input");
const type = async (text: string) => {
  await fireEvent.changeText(input(), text);
  await rest();
};
const pick = async (id: string) => {
  await rest(600);
  await fireEvent.press(await screen.findByTestId(`result-${id}`));
};

test.each(sampleSearches)("finds for “$typed” what Desktop finds", async ({ typed, finds }) => {
  await open();
  if (typed) await type(typed);
  await waitFor(() => expect(rows()).toEqual(finds));
});

test("a prefix becomes the filter; Backspace in the empty box, or a tap, removes it", async () => {
  await open();
  await type("task:");
  expect(screen.getByRole("button", { name: "Remove Tasks filter" })).toBeTruthy();
  expect(input().props.value).toBe("");
  expect(input().props.placeholder).toBe("Search tasks or #id…");
  expect(screen.queryByTestId("filter-doc")).toBeNull();
  await fireEvent(input(), "keyPress", { nativeEvent: { key: "Backspace" } });
  expect(screen.queryByTestId("filter")).toBeNull();
  await fireEvent.press(screen.getByTestId("filter-doc"));
  await rest();
  expect(rows()).toEqual(["r-doc%3Aguides%2Fcalendar"]);
  await fireEvent.press(screen.getByTestId("filter"));
  await rest();
  expect(rows()).toEqual(sampleSearches[0].finds);
});

test("offers no filter whose results this version cannot open", async () => {
  await open();
  expect(screen.getAllByTestId(/^filter-/).map((f) => f.props.testID)).toEqual(["filter-bot", "filter-thread", "filter-task", "filter-doc", "filter-blob", "filter-widget"]);
  // The widgets it can show, and none a bot made.
  await type("widget:");
  expect(screen.getByRole("button", { name: "Remove Widgets filter" })).toBeTruthy();
  expect(rows()).toEqual(["open-tasks-view", "open-cost-view", "open-runs-view", "open-attention-view", "open-services-view", "open-fleet-view", "open-goals-view", "open-pulse-view"]);
  await type("map");
  expect(await screen.findByText("No widgets matching “map”")).toBeTruthy();
});

test("each kind opens its place, and Back returns to the search with its words", async () => {
  await open();
  await type("calendar");
  for (const [id, to] of [
    ["t22", "/chat/22"],
    ["c4", "/chat/4"],
    ["r-task%3A418", "/open"],
    ["r-doc%3Aguides%2Fcalendar", "/open"],
    [`r-blob%3A${SAMPLE_SHA}`, "/open"],
    ["bcalendar-sync", "/chat/new"],
  ]) {
    await pick(id);
    await waitFor(() => expect(path()).toBe(to));
    if (id === "r-task%3A418") expect(await screen.findByRole("header", { name: "#418" })).toBeTruthy();
    if (id.startsWith("r-doc")) expect(at().getSearchParams()).toEqual({ to: "/d/guides/calendar" });
    if (id.startsWith("r-blob")) expect(at().getSearchParams()).toEqual({ to: `/b/${SAMPLE_SHA}/calendar-before.png` });
    await fireEvent.press(screen.getAllByRole("button", { name: to === "/open" ? "Close" : "Back" }).at(-1)!);
    await waitFor(() => expect(path()).toBe("/search"));
    expect(input().props.value).toBe("calendar");
    expect(rows()).toContain("t22");
  }
});

test("a web address opens in the system's browser sheet, by its row or the keyboard", async () => {
  await open("/chat/2");
  await type("example.com/a");
  await pick("open-browser-url");
  expect(WebBrowser.openBrowserAsync).toHaveBeenLastCalledWith("https://example.com/a");
  await rest(600);
  await fireEvent(input(), "submitEditing");
  expect(WebBrowser.openBrowserAsync).toHaveBeenCalledTimes(2);
  expect(path()).toBe("/search");
});

test("a late answer to older words never takes the place of a newer one", async () => {
  await open();
  const late: (() => void)[] = [];
  server.wait = (url) => (/q=calendar/.test(url) ? new Promise((done) => late.push(done)) : undefined);
  await type("calendar");
  expect(late.length).toBe(2);
  await type("checkout");
  await waitFor(() => expect(rows()).toEqual(["t21"]));
  late.forEach((done) => done());
  await rest(1000);
  expect(rows()).toEqual(["t21"]);
});

test("loading, nothing found, not allowed, refused and offline say so", async () => {
  await open();
  await fireEvent.press(screen.getByTestId("filter-doc"));
  await type("parking");
  expect(await screen.findByText("No docs matching “parking”")).toBeTruthy();
  await fireEvent.press(screen.getByRole("button", { name: "Clear filter" }));
  await rest();
  expect(await screen.findByText("No matches")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Clear filter" })).toBeNull();

  server.denied = ["task"];
  await type("task: calendar");
  expect(await screen.findByText("No accessible matches")).toBeTruthy();

  let go = () => {};
  server.wait = (url) => (/search/.test(url) ? new Promise((done) => (go = done)) : undefined);
  await fireEvent.press(screen.getByTestId("filter"));
  await fireEvent.press(screen.getByTestId("filter-blob"));
  expect(await screen.findByText("Loading…")).toBeTruthy();
  await rest();
  await act(async () => go());
  await waitFor(() => expect(rows()).toEqual([`r-blob%3A${SAMPLE_SHA}`]));
});

test("offline it says so once, keeps no answer to older words, and goes on when the server is back", async () => {
  await open();
  await type("calendar");
  await waitFor(() => expect(rows().length).toBeGreaterThan(1));
  const found = rows();
  server.up = false;
  // The words are asked again while the line is dying.
  await act(async () => void session.hub.touch({ kind: "chats.search", q: "calendar", limit: 50 }, { force: true }));
  await act(async () => server.drop());
  await rest(8000);
  expect(await screen.findByText(/Can't reach/)).toBeTruthy();
  expect(rows()).toEqual(found);
  await type("checkout");
  expect(rows()).toEqual([]);
  expect(screen.queryByText("Loading…")).toBeNull();
  server.up = true;
  await fireEvent.press(screen.getByRole("button", { name: "Retry" }));
  await rest(2000);
  await waitFor(() => expect(rows()).toEqual(["t21"]));
  expect(input().props.value).toBe("checkout");
});

test("the matched words are marked", () => {
  const hits = (text: string, q: string) => marked(text, q).filter((p) => p.hit).map((p) => p.text);
  expect(hits("Speed up the booking calendar", "Calendar")).toEqual(["calendar"]);
  expect(hits("Calendar sync drops the last day", "day sync")).toEqual(["sync", "day"]);
  expect(hits("harbor", "")).toEqual([]);
  expect(marked("Release 4.2", "a").map((p) => p.text).join("")).toBe("Release 4.2");
});
