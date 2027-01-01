/** A widget a bot made: found, opened in its closed page, what it may do there, and every way it can fail. */
import { act, fireEvent, screen, waitFor } from "@testing-library/react-native";
import { renderRouter } from "expo-router/testing-library";
import * as SecureStore from "expo-secure-store";
import * as WebBrowser from "expo-web-browser";
import { Alert, AppState, Dimensions, type AppStateStatus } from "react-native";
import { createHash } from "node:crypto";
import * as closed from "../modules/closed-web-view";
import { widgetPage } from "./item/widget-page";
import { session } from "./session";
import { NOW, Server } from "./test/server";

const { kept } = SecureStore as unknown as { kept: Map<string, string> };
const { posts } = closed as unknown as { posts: Record<string, any>[] };
const PATH = "widgets/school-map/manifest.json";
let server: Server;

const code = (n: number) => `export default () => {} // ${n}`;
const object = { type: "object", properties: {} };
/** Publishes version `n` of the school map, as `axe widget publish` does. */
function publish(n: number, more: Record<string, unknown> = {}) {
  const sha = createHash("sha256").update(code(n)).digest("hex");
  server.blobs[sha] = code(n);
  const manifest = { schemaVersion: "canvas.widget.v1", id: "school-map", version: `${n}.0.0`, source: "store", title: "School map", entry: { kind: "blob", ref: `blob:${sha}` }, sizing: { minWidth: 700, minHeight: 200 }, requestedCapabilities: [{ view: "tasks.list", access: "read" }, { view: "chat.messages", access: "read" }], bindingsSchema: object, configSchema: object, defaults: {}, ...more };
  server.docs[PATH] = { content: JSON.stringify(manifest), author: "bot:scout" };
  return sha;
}

let hour = 0;
beforeEach(() => {
  jest.useFakeTimers({ now: NOW + ++hour * 3_600_000, advanceTimers: true });
  kept.clear();
  posts.length = 0;
  server = new Server().install();
  publish(1);
});
afterEach(async () => {
  await act(() => session.disconnect());
  jest.useRealTimers();
});

async function start(initialUrl: string) {
  kept.set("axe.server", JSON.stringify({ url: server.origin, key: server.key }));
  await renderRouter("./src/app", { initialUrl });
}
const later = (ms = 600) => act(async () => jest.advanceTimersByTime(ms));
const open = async () => {
  server.says("bot:harbor", 2, "Map.", { refs: [{ kind: "widget", id: "school-map" }] as never });
  await start("/chat/2");
  await later();
  await fireEvent.press(await screen.findByRole("button", { name: /School map/ }));
};
// Covered until it is drawn.
const page = () => screen.findByTestId(/^store-widget/, { includeHiddenElements: true });
const say = async (m: object, at = 0) => {
  const { onMessage } = (await page()).props;
  await act(async () => onMessage({ nativeEvent: { data: JSON.stringify(m), at } }));
};
const last = (type: string) => posts.filter((p) => p.type === type).at(-1);
const path = () => (screen as unknown as { getPathname(): string }).getPathname();

test("opens from a chat in a sheet, with its bundle, who made it and what it can read", async () => {
  await open();
  await say({ type: "ready_port" });
  expect(last("init")).toMatchObject({ bundleCode: code(1), theme: "light", visible: true, authorizedViews: ["tasks.list"] });
  expect(screen.getByRole("header", { name: "School map" })).toBeTruthy();
  expect(screen.getByText("Made by scout for this server. It can read tasks, and nothing else.")).toBeTruthy();
  await say({ type: "set_title", title: "School map, 31" });
  expect(screen.getByRole("header", { name: "School map, 31" })).toBeTruthy();
});

test("says that it loads until the widget is drawn", async () => {
  await open();
  await say({ type: "ready_port" });
  await later();
  // Its text is not yet its pixels: a screen reader and a finger wait too.
  expect(screen.getByText("Loading the widget…")).toBeTruthy();
  expect(screen.queryByTestId("store-widget")).toBeNull();
  await drawn();
  expect(screen.queryByText("Loading the widget…")).toBeNull();
  expect(screen.getByTestId("store-widget")).toBeTruthy();
  // It keeps its page for good.
  const first = await page();
  await later(60_000);
  expect(await page()).toBe(first);
});

const drawn = async () => {
  const { onDrawn } = (await page()).props;
  await act(async () => onDrawn({ nativeEvent: {} }));
};

test("a page that never starts is loaded again by itself, then says so and still opens", async () => {
  await open();
  const first = await page();
  await later(19_000);
  expect(await page()).toBe(first);
  await later(1500);
  const second = await page();
  expect(second).not.toBe(first);
  expect(screen.getByText("Loading the widget…")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Reload" })).toBeNull();
  await later(20_500);
  expect(screen.queryByText("Loading the widget…")).toBeNull();
  expect(screen.getByRole("alert")).toHaveTextContent("This widget did not start. If it still does, it opens here by itself.");
  expect(screen.getByRole("button", { name: "Reload" })).toBeTruthy();
  // The phone started it after all.
  expect(await page()).toBe(second);
  await say({ type: "ready_port" });
  await drawn();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByTestId("store-widget")).toBeTruthy();
});

test("Reload gives a page that did not start another go", async () => {
  await open();
  await page();
  await later(20_500);
  await later(20_500);
  await fireEvent.press(screen.getByRole("button", { name: "Reload" }));
  await page();
  await later();
  expect(screen.getByText("Loading the widget…")).toBeTruthy();
  await say({ type: "ready_port" });
  await drawn();
  expect(screen.getByTestId("store-widget")).toBeTruthy();
});

test("a widget that runs and never draws is loaded again, then shown as it is with a word on it", async () => {
  await open();
  const first = await page();
  await say({ type: "ready_port" });
  await later(9000);
  expect(await page()).toBe(first);
  await later(1500);
  expect(await page()).not.toBe(first);
  await say({ type: "ready_port" });
  await later(10_500);
  expect(screen.getByRole("alert")).toHaveTextContent("This widget shows nothing so far.");
  expect(screen.getByRole("button", { name: "Reload" })).toBeTruthy();
  expect(screen.getByTestId("store-widget")).toBeTruthy();
  await drawn();
  expect(screen.queryByRole("alert")).toBeNull();
});

test("out of sight, a page that has not started waits without a limit", async () => {
  await open();
  const first = await page();
  const heard = (s: AppStateStatus) => (AppState.addEventListener as jest.Mock).mock.calls.filter(([type]) => type === "change").forEach(([, cb]) => cb(s));
  await act(async () => heard("background"));
  await later(60_000);
  expect(await page()).toBe(first);
});

test("a bundle that never comes says so", async () => {
  const real = global.fetch;
  global.fetch = ((url: string, init?: RequestInit) => (String(url).includes("/api/blobs/") ? new Promise((_, no) => init?.signal?.addEventListener("abort", () => no(new Error("aborted")))) : real(url, init))) as typeof fetch;
  await open();
  await later(61_000);
  expect(screen.getByText("Couldn’t load this widget: the server took too long.")).toBeTruthy();
  global.fetch = real;
  await fireEvent.press(screen.getByRole("button", { name: "Retry" }));
  await page();
});

test("the sheet grows with the widget up to its full height, and never shrinks", async () => {
  await open();
  await say({ type: "ready_port" });
  const { height } = Dimensions.get("window");
  const sheet = () => screen.root!.queryAll((n) => n.props.stackPresentation === "formSheet")[0]!.props.sheetAllowedDetents as number[];
  const tall = async (height: number, view: number) => {
    const { onHeight } = (await page()).props;
    await act(async () => onHeight({ nativeEvent: { height, view } }));
  };
  const laidOut = async (h: number) => {
    const { onLayout } = (await page()).props;
    await act(async () => onLayout({ nativeEvent: { layout: { x: 0, y: 0, width: 390, height: h } } }));
  };
  // Android lays it out as high as the screen first, and the page is as high as its view.
  await laidOut(700);
  await tall(700, 700);
  await laidOut(300);
  expect(sheet()).toEqual([0.6, 1]);
  await tall(340, 300);
  expect(sheet()[0]).toBeCloseTo(0.6 + 40 / height);
  // Not twice for the same room: the sheet is on its way.
  await tall(340, 300);
  expect(sheet()[0]).toBeCloseTo(0.6 + 40 / height);
  await laidOut(340);
  await tall(340, 340);
  expect(sheet()[0]).toBeCloseTo(0.6 + 40 / height);
  await tall(5000, 340);
  expect(sheet()).toEqual([1, 1]);
});

test("reads only what it asked for and may have, and nothing out of sight", async () => {
  await open();
  await say({ type: "ready_port" });
  await say({ type: "hub_subscribe", subId: "a", spec: { kind: "tasks.list" } });
  await waitFor(() => expect(last("hub_snapshot")?.snapshot).toMatchObject({ kind: "tasks.list", status: "ready" }));
  for (const spec of [{ kind: "chat.messages", chatId: 2 }, { kind: "bots.list" }, { kind: "form.detail", id: "x" }]) {
    await say({ type: "hub_subscribe", subId: spec.kind, spec });
    expect(last("hub_denied")).toMatchObject({ subId: spec.kind });
  }
  // Closed, it hears nothing more.
  await fireEvent.press(screen.getByRole("button", { name: "Close" }));
  await waitFor(() => expect(screen.queryByTestId(/^store-widget/, { includeHiddenElements: true })).toBeNull());
  posts.length = 0;
  await act(async () => server.touch("tasks"));
  await later(5000);
  expect(posts).toEqual([]);
});

test("opens one item for one tap, and none without", async () => {
  await open();
  await say({ type: "ready_port" });
  const task = { type: "open_resource", ref: { kind: "task", resource: { taskId: 418 } } };
  await say(task, 5000);
  expect(screen.queryByRole("header", { name: "#418" })).toBeNull();
  await later();
  const { onTap } = (await page()).props;
  await act(async () => onTap({ nativeEvent: { at: 6000 } }));
  // Too late for that tap.
  await say(task, 7001);
  expect(screen.queryByRole("header", { name: "#418" })).toBeNull();
  await act(async () => onTap({ nativeEvent: { at: 8000 } }));
  await say(task, 8100);
  expect(await screen.findByRole("header", { name: "#418" })).toBeTruthy();
});

test("a web address is shown before it opens, and nothing else passes for one", async () => {
  const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  await open();
  await say({ type: "ready_port" });
  await later();
  const { onTap } = (await page()).props;
  let at = 5000;
  const tapTo = async (url: string) => {
    await act(async () => onTap({ nativeEvent: { at: (at += 5000) } }));
    await say({ type: "open_resource", ref: { kind: "browser", resource: { url } } }, at + 10);
  };
  for (const url of ["tel:5550100", "bot:harbor", "http://example.com/", "https://me:key@example.com/", "intent://x", `https://example.com/${"x".repeat(9000)}`]) await tapTo(url);
  expect(alert).not.toHaveBeenCalled();
  expect(WebBrowser.openBrowserAsync).not.toHaveBeenCalled();
  await tapTo("https://example.com/map?of=418");
  expect(alert).toHaveBeenCalledTimes(1);
  expect(alert.mock.calls[0]!.slice(0, 2)).toEqual(["School map wants to open a web page", "https://example.com/map?of=418"]);
  expect(WebBrowser.openBrowserAsync).not.toHaveBeenCalled();
  await act(async () => alert.mock.calls[0]![2]![1]!.onPress!());
  expect(WebBrowser.openBrowserAsync).toHaveBeenCalledWith("https://example.com/map?of=418");
  alert.mockRestore();
});

test("what went wrong says so, and a retry loads it again", async () => {
  const sha = publish(1);
  delete server.blobs[sha];
  await open();
  expect(await screen.findByText("Couldn’t load this widget: Its bundle is not on the server any more")).toBeTruthy();
  server.blobs[sha] = "something else";
  await fireEvent.press(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByText(/integrity mismatch/)).toBeTruthy();
  server.blobs[sha] = code(1);
  await fireEvent.press(screen.getByRole("button", { name: "Retry" }));
  const { onClosed } = (await page()).props;
  await act(async () => onClosed({ nativeEvent: { why: "flood" } }));
  expect(screen.getByText("This widget was stopped: it sent too much at once.")).toBeTruthy();
  expect(screen.queryByTestId(/^store-widget/, { includeHiddenElements: true })).toBeNull();
  await fireEvent.press(screen.getByRole("button", { name: "Retry" }));
  await say({ type: "runtime_error", message: "x is not defined" });
  expect(screen.getByText("This widget had a problem: x is not defined")).toBeTruthy();
});

test("a newer version waits to be asked for; one for a newer Axe says so", async () => {
  await open();
  await say({ type: "ready_port" });
  publish(2);
  await act(async () => server.touch("docs"));
  await later(3000);
  await fireEvent.press(await screen.findByRole("button", { name: "Show it" }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Show it" })).toBeNull());
  await say({ type: "ready_port" });
  expect(last("init")).toMatchObject({ bundleCode: code(2) });
  publish(3, { schemaVersion: "canvas.widget.v2" });
  await act(async () => server.touch("docs"));
  await later(3000);
  await fireEvent.press(screen.getByRole("button", { name: "More" }));
  await fireEvent.press(screen.getByRole("menuitem", { name: "Reload" }));
  expect(await screen.findByText("This widget needs a newer version of Axe.")).toBeTruthy();
});

test("a removed widget is gone", async () => {
  await open();
  await page();
  delete server.docs[PATH];
  await act(async () => server.touch("docs"));
  await later(3000);
  expect(await screen.findByText("This widget is no longer on this server.")).toBeTruthy();
  expect(screen.queryByTestId(/^store-widget/, { includeHiddenElements: true })).toBeNull();
});

test("one made for an item is left to a Mac", async () => {
  publish(1, { bindingsSchema: { type: "object", properties: { taskId: { type: "integer" } }, required: ["taskId"] } });
  await open();
  expect(await screen.findByRole("button", { name: "Open on Studio Mac" })).toBeTruthy();
});

test("search and the pin sheet list it with who made it; its pin opens over the whole screen", async () => {
  server.pins = [{ item: "widget:axe.fleet", size: "small" }];
  await start("/");
  await fireEvent.press(await screen.findByLabelText("Search"));
  await fireEvent.changeText(await screen.findByTestId("search-input"), "school");
  expect(await screen.findByLabelText(/^School map, Made by scout, /)).toBeTruthy();
  await act(async () => require("expo-router").router.replace("/pins"));
  await fireEvent.press(await screen.findByLabelText("Pin School map, Made by scout"));
  await waitFor(() => expect(server.pins).toHaveLength(2));
  await act(async () => require("expo-router").router.replace({ pathname: "/pin", params: { item: "widget:school-map" } }));
  await page();
  expect(path()).toBe("/pin");
  expect(screen.getByText("Made by scout")).toBeTruthy();
  expect(screen.queryByText(/It can read/)).toBeNull();
  // Behind another pin it is out of sight, and still there.
  await fireEvent.press(screen.getByTestId("tab-widget:axe.fleet"));
  expect(screen.getByTestId(/^store-widget/, { includeHiddenElements: true }).props.paused).toBe(true);
});

describe("in the pin sheet no row moves under a finger", () => {
  const rows = () => screen.queryAllByTestId(/^free-/).map((r) => r.props.testID);
  const builtIns = ["free-widget:axe.tasks", "free-widget:axe.cost", "free-widget:axe.runs", "free-widget:axe.attention", "free-widget:axe.services", "free-widget:axe.goals"];
  /** The sheet, while the server keeps back what the widget is. */
  const waiting = async () => {
    const real = global.fetch;
    let answer = () => {};
    const held = new Promise<void>((done) => (answer = done));
    global.fetch = (async (...a: Parameters<typeof fetch>) => (String(a[0]).includes("/api/docs/file") && (await held), real(...a))) as typeof fetch;
    server.pins = [{ item: "widget:axe.pulse", size: "small" }, { item: "widget:axe.fleet", size: "small" }];
    await start("/");
    await screen.findByLabelText("Search");
    await act(async () => require("expo-router").router.push("/pins"));
    await screen.findByTestId("off-widget:axe.fleet");
    await later();
    return () => act(async () => answer());
  };

  test("what can be pinned comes all at once", async () => {
    const answer = await waiting();
    expect(rows()).toEqual([]);
    expect(screen.queryByText("Not pinned")).toBeNull();
    await answer();
    await waitFor(() => expect(rows()).toEqual(["free-widget:school-map", ...builtIns]));
  });

  test("a widget that takes too long goes below the rest", async () => {
    const answer = await waiting();
    await later(3000);
    expect(rows()).toEqual(builtIns);
    await answer();
    await waitFor(() => expect(rows()).toEqual([...builtIns, "free-widget:school-map"]));
  });
});

test("the page: closed by its headers, its text as large as the phone's, wider than the screen if it must", () => {
  const p = widgetPage({ minWidth: 700, scale: 3 });
  expect(p.csp).toMatch(/default-src 'none'.*connect-src 'none'.*sandbox allow-scripts$/);
  expect(p.css).toContain("--text-body:28px");
  expect(p.css).toContain("#root { min-width: 700px; }");
  expect(p.html).toContain("width=device-width");
});
