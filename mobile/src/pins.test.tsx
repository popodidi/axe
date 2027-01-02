/** The pins above the chats: what each tile shows, pinning, sizes and order, a refused change, another device's, and that what is out of sight reads nothing. */
import type { Pin, PinSize } from "@axe-os/api-types";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react-native";
import { router } from "expo-router";
import { renderRouter } from "expo-router/testing-library";
import * as SecureStore from "expo-secure-store";
// @ts-expect-error It has no types.
import MockNativeMethods from "@react-native/jest-preset/jest/MockNativeMethods";
import { BackHandler, AccessibilityInfo, AppState, Dimensions, Keyboard, Platform, StyleSheet, type AppStateStatus } from "react-native";
import { createGestureController } from "react-native-gesture-handler/jest-utils";
import { SAMPLE_NOW, sampleLoad, sampleNodes, sampleRuntimes, sampleServices, sampleTasks } from "../../packages/client-core/src/widget-sample";
import { follow } from "./links";
import { session } from "./session";
import { Server } from "./test/server";
import { gridOf, layOut, orderAt } from "./tiles/layout";

const { kept } = SecureStore as unknown as { kept: Map<string, string> };
const pin = (item: string, size: PinSize = "small") => ({ item, size });
const PULSE = "widget:axe.pulse";
const FLEET = "widget:axe.fleet";
const TASKS = "widget:axe.tasks";
const NOTE = "doc:ops/slow-checkout.md";
let server: Server;
let hour = 0;

beforeEach(() => {
  // Each test at its own hour: a tap in the last one is long ago.
  jest.useFakeTimers({ now: SAMPLE_NOW + ++hour * 3_600_000, advanceTimers: true });
  const window = { width: 402, height: 874, scale: 3, fontScale: 1 };
  Dimensions.set({ window, screen: window });
  kept.clear();
  // Tiles stand where they go at once.
  jest.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(true);
  server = new Server().install();
  server.tasks = structuredClone(sampleTasks) as never;
  server.nodes = structuredClone(sampleNodes);
  server.loads = { "office-mini": sampleLoad };
  server.runtimes = structuredClone(sampleRuntimes);
  server.services = structuredClone(sampleServices);
  server.pins = [pin(PULSE, "wide"), pin(FLEET), pin(NOTE)];
});
afterEach(async () => {
  await act(() => session.disconnect());
  jest.useRealTimers();
});

const rest = (ms = 700) => act(async () => jest.advanceTimersByTime(ms));
const path = () => (screen as unknown as { getPathname(): string }).getPathname();
const pinned = () => server.pins!.map((p) => p.item);
/** The tiles from the top left, as they stand. */
const tiles = () => {
  const place = (el: { parent: unknown } | null): { x: number; y: number } => {
    for (let e = el as { parent: never; props: { style?: unknown } } | null; e; e = e.parent) {
      const t = (StyleSheet.flatten(e.props?.style as never) as { transform?: { translateX?: number; translateY?: number }[] } | undefined)?.transform;
      if (t?.[0] && "translateX" in t[0]) return { x: Number(t[0].translateX), y: Number(t[1]!.translateY) };
    }
    return { x: 0, y: 0 };
  };
  return screen
    .queryAllByTestId(/^pin-(widget|doc):/)
    .map((el) => ({ item: String(el.props.testID).slice("pin-".length), ...place(el) }))
    .sort((a, b) => a.y - b.y || a.x - b.x)
    .map((t) => t.item);
};
const tile = (item: string) => screen.getByTestId(`pin-${item}`);
const press = async (name: string | RegExp, role = "button") => {
  await rest();
  await fireEvent.press(screen.getByRole(role as "button", { name }));
};
async function home() {
  kept.set("axe.server", JSON.stringify({ url: server.origin, key: server.key }));
  await renderRouter("./src/app", { initialUrl: "/" });
  await rest();
  await waitFor(() => expect(session.getState().conn.status).toBe("connected"));
  await screen.findByTestId("home-pins");
  await rest();
}
async function asked(during: () => Promise<unknown>) {
  const from = server.requests.length;
  await during();
  return server.requests.slice(from).map((r) => `${r.method} ${r.url.slice(server.origin.length)}`);
}
/** Holds a tile, as `measureInWindow` in a test never answers by itself. */
async function hold(item: string) {
  await rest();
  MockNativeMethods.measureInWindow.mockImplementation((cb: (...r: number[]) => void) => cb(16, 100, 110, 92));
  await fireEvent(tile(item), "longPress");
  await screen.findByRole("menuitem", { name: "Arrange" });
}
const doAction = (el: ReturnType<typeof tile>, actionName: string) => fireEvent(el, "accessibilityAction", { nativeEvent: { actionName } });

/** A finger that holds `item`, moves it from its place by `moves` and lets go. */
async function drag(item: string, moves: [number, number][]) {
  const finger = createGestureController(`drag-${item}`);
  await act(async () => (finger.begin(), finger.activate()));
  for (const [translationX, translationY] of moves) await act(async () => finger.update({ translationX, translationY }));
  await act(async () => finger.end());
  await rest(100);
}

describe("the tiles' places", () => {
  const grid = gridOf(370, 1);
  const lay = (pins: readonly Pin[]) => layOut(pins, grid);

  test("rows fill from the top left; what does not fit starts the next one", () => {
    const { places, free, height } = lay([pin("a", "wide"), pin("b"), pin("c"), pin("d", "large"), pin("e")]);
    expect(places.map((p) => [p.item, Math.round(p.x), p.y, Math.round(p.width), p.height])).toEqual([
      ["a", 0, 0, 370, 92],
      ["b", 0, 100, 118, 92],
      ["c", 126, 100, 118, 92],
      ["d", 0, 200, 370, 192],
      ["e", 0, 400, 118, 92],
    ]);
    expect(Math.round(free!.x)).toBe(126);
    expect(height).toBe(492);
    expect(lay([pin("a"), pin("b"), pin("c")])).toMatchObject({ free: null, height: 92 });
  });

  test("large text has two small tiles in a row, and higher ones", () => {
    const large = gridOf(370, 3);
    const { places } = layOut([pin("a"), pin("b"), pin("c")], large);
    expect(places.map((p) => [p.x, p.y > 0])).toEqual([
      [0, false],
      [189, false],
      [0, true],
    ]);
    // It stops growing where a small tile would hold no word.
    expect(large.height("small")).toBe(gridOf(370, 2).height("small"));
  });

  test("a dragged tile takes the place it is closest to", () => {
    const pins = [pin("a", "wide"), pin("b"), pin("c"), pin("d")];
    const order = (x: number, y: number, item = "b") => orderAt(pins, item, x, y, lay).map((p) => p.item).join("");
    expect(order(60, 146)).toBe("abcd");
    expect(order(180, 146)).toBe("acbd");
    expect(order(320, 150)).toBe("acdb");
    expect(order(60, 20)).toBe("bacd");
    expect(order(185, 260, "a")).toBe("bcda");
  });
});

test("the tiles stand on Home, each with its own first content", async () => {
  server.pins = [pin(PULSE, "wide"), pin(FLEET), pin(TASKS), pin(NOTE), pin("widget:axe.services", "wide")];
  await home();
  expect(tiles()).toEqual(pinned());
  await waitFor(() => expect(tile(PULSE)).toHaveAccessibleName("Pulse, 4 runs live, 1 escalated, 1 queued"));
  expect(within(tile(PULSE)).getByText("4 runs live")).toBeTruthy();
  expect(within(tile(FLEET)).getByText("Fleet")).toBeTruthy();
  expect(tile(TASKS)).toHaveAccessibleName(/^Tasks, /);
  expect(within(tile(NOTE)).getByText("Saturday’s slow checkout")).toBeTruthy();
  // Its first block, whole, and nothing to press.
  expect(within(tile("widget:axe.services")).getByText("Running")).toBeTruthy();
  expect(within(tile("widget:axe.services")).queryByText("web")).toBeNull();
  expect(within(tile("widget:axe.services")).queryAllByRole("button")).toEqual([]);
  expect(screen.getByRole("tab", { name: "Home", selected: true })).toBeTruthy();
  expect(screen.getByRole("tab", { name: "Bots", selected: false })).toBeTruthy();
});

test("each size shows as much as it has room for", async () => {
  server.pins = [pin("widget:axe.services", "large"), pin(PULSE)];
  await home();
  const rows = () => within(tile("widget:axe.services")).queryAllByText(/^(web|worker)$/i).length;
  await waitFor(() => expect(rows()).toBe(2));
  expect(within(tile("widget:axe.services")).getByText("Running")).toBeTruthy();
  expect(within(tile(PULSE)).getByText("4 live")).toBeTruthy();
  await act(async () => server.setPins([pin("widget:axe.services"), pin(PULSE, "large")]));
  await waitFor(() => expect(rows()).toBe(0));
  expect(await within(tile(PULSE)).findByText("Release 4.2")).toBeTruthy();
});

test("a pin whose item is gone says so and can be taken off", async () => {
  server.pins = [pin(PULSE, "wide"), pin("doc:ops/old.md")];
  await home();
  expect(tile("doc:ops/old.md")).toHaveAccessibleName("old.md, No longer on this server");
  await doAction(tile("doc:ops/old.md"), "unpin");
  await waitFor(() => expect(pinned()).toEqual([PULSE]));
});

test("a server without the list shows its chats alone", async () => {
  server.pins = null;
  await home();
  expect(tiles()).toEqual([]);
  expect(screen.queryByTestId("pin-more")).toBeNull();
  await act(async () => router.push({ pathname: "/open", params: { to: "axe.fleet" } }));
  expect(await screen.findByRole("header", { name: "Fleet" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "More" })).toBeNull();
});

test("the menu of a held tile: another size, and off", async () => {
  await home();
  await doAction(tile(FLEET), "wide");
  await waitFor(() => expect(server.pins![1]).toEqual(pin(FLEET, "wide")));
  await hold(FLEET);
  expect(screen.getByRole("menuitem", { name: "Wide size", selected: true })).toBeTruthy();
  await press("Large size", "menuitem");
  await waitFor(() => expect(server.pins![1]).toEqual(pin(FLEET, "large")));
  await hold(NOTE);
  // A doc has one size: nothing to pick.
  expect(screen.queryByRole("menuitem", { name: /size$/ })).toBeNull();
  await press("Unpin", "menuitem");
  await waitFor(() => expect(pinned()).toEqual([PULSE, FLEET]));
  expect(screen.queryByTestId(`pin-${NOTE}`)).toBeNull();
});

test("arranging: x takes one off, a drag moves one, Done ends it", async () => {
  await home();
  await hold(FLEET);
  await press("Arrange", "menuitem");
  await press(`Unpin Saturday’s slow checkout`);
  await waitFor(() => expect(pinned()).toEqual([PULSE, FLEET]));
  // A tap on a tile opens nothing now.
  await fireEvent.press(tile(PULSE));
  expect(path()).toBe("/");
  await drag(FLEET, [[0, -60], [60, -120]]);
  await waitFor(() => expect(pinned()).toEqual([FLEET, PULSE]));
  expect(tiles()).toEqual([FLEET, PULSE]);
  await press("Done");
  // Now a finger scrolls the page.
  await drag(FLEET, [[0, 60], [0, 160]]);
  expect(pinned()).toEqual([FLEET, PULSE]);
  expect(screen.queryByRole("button", { name: /^Unpin / })).toBeNull();
});

test("a screen reader moves a tile by its actions", async () => {
  await home();
  await doAction(tile(NOTE), "earlier");
  await waitFor(() => expect(pinned()).toEqual([PULSE, NOTE, FLEET]));
  await doAction(tile(PULSE), "later");
  await waitFor(() => expect(pinned()).toEqual([NOTE, PULSE, FLEET]));
  const from = server.requests.length;
  await doAction(tile(NOTE), "earlier");
  expect(server.requests.length).toBe(from);
});

test("a change shows at once; refused, the tile goes back and the reason is there", async () => {
  await home();
  server.pinRefusals = [{ status: 409, error: "the list is being moved" }];
  let answer = () => {};
  server.wait = (url) => (url.includes("/api/pins/") ? new Promise<void>((done) => (answer = done)) : undefined);
  await doAction(tile(NOTE), "earlier");
  expect(tiles()).toEqual([PULSE, NOTE, FLEET]);
  expect(pinned()).toEqual([PULSE, FLEET, NOTE]);
  await act(async () => answer());
  await rest();
  expect(tiles()).toEqual([PULSE, FLEET, NOTE]);
  expect(screen.getByRole("alert")).toHaveTextContent("Couldn’t move: the list is being moved");
  server.wait = undefined;
  await press("Dismiss");
  expect(screen.queryByRole("alert")).toBeNull();
});

test("two quick changes both hold, in their order", async () => {
  await home();
  await doAction(tile(NOTE), "earlier");
  await doAction(tile(NOTE), "earlier");
  expect(tiles()).toEqual([NOTE, PULSE, FLEET]);
  await waitFor(() => expect(pinned()).toEqual([NOTE, PULSE, FLEET]));
  await rest();
  expect(tiles()).toEqual([NOTE, PULSE, FLEET]);
});

test("another device's change appears by itself", async () => {
  await home();
  await act(async () => server.setPins([pin(FLEET, "wide"), pin(PULSE, "wide")]));
  await waitFor(() => expect(tiles()).toEqual([FLEET, PULSE]));
});

test("tiles read nothing under another screen, or with the app away", async () => {
  await home();
  await rest(5_000);
  const poke = async () => {
    await act(async () => server.touch("tasks", "nodes", "runs"));
    await rest(3_000);
  };
  const tasks = (all: string[]) => all.filter((r) => /\/api\/(tasks|nodes|node\/metrics)/.test(r));
  expect(tasks(await asked(poke)).length).toBeGreaterThan(0);
  await act(async () => router.push("/server"));
  await rest();
  expect(tasks(await asked(poke))).toEqual([]);
  await act(async () => router.back());
  await rest();
  expect(tasks(await asked(poke)).length).toBeGreaterThan(0);
  const heard = (AppState.addEventListener as jest.Mock).mock?.calls.filter(([type]) => type === "change").map(([, cb]) => cb as (s: AppStateStatus) => void) ?? [];
  expect(heard.length).toBeGreaterThan(0);
  await act(async () => heard.forEach((cb) => cb("background")));
  await rest();
  expect(tasks(await asked(poke))).toEqual([]);
});

test("a tap opens a pin over the whole screen, with the others in the bar", async () => {
  await home();
  await fireEvent.press(tile(PULSE));
  await waitFor(() => expect(path()).toBe("/pin"));
  expect(await screen.findByRole("header", { name: "Pulse" })).toBeTruthy();
  const bar = screen.getByTestId("pin-bar");
  expect(within(bar).getAllByRole("tab").map((t) => t.props.accessibilityLabel)).toEqual(["Pulse", "Fleet", "Saturday’s slow checkout"]);
  expect(screen.getByRole("tab", { name: "Pulse", selected: true })).toBeTruthy();
  await press("Fleet", "tab");
  expect(await screen.findByRole("header", { name: "Fleet" })).toBeTruthy();
  await press("Close");
  await waitFor(() => expect(path()).toBe("/"));
});

test("Pulse in full: numbers, who runs where, tasks and nodes; a task opens in the sheet", async () => {
  await home();
  await fireEvent.press(tile(PULSE));
  expect(await screen.findByLabelText("Escalated: 1")).toBeTruthy();
  expect(screen.getByLabelText("harbor, 3 runs")).toBeTruthy();
  // In the graph, and in the list of nodes.
  expect(await screen.findAllByLabelText("office-mini, CPU 26%")).toHaveLength(2);
  expect(screen.getByLabelText("cos, 1 escalated")).toBeTruthy();
  expect(screen.getByText("1 offline")).toBeTruthy();
  await rest();
  await fireEvent.press(screen.getByTestId("row-418"));
  await waitFor(() => expect(path()).toBe("/open"));
  expect(await screen.findByRole("header", { name: "#418" })).toBeTruthy();
});

test("Pulse counts finished tasks without reading them all again at each change", async () => {
  await home();
  const before = await asked(async () => {
    await fireEvent.press(tile(PULSE));
    await screen.findByText(/done in the last 3 h/);
  });
  expect(before.filter((r) => r.includes("state=done"))).toHaveLength(1);
  const later = await asked(async () => {
    await act(async () => server.touch("tasks"));
    await rest(3_000);
  });
  expect(later.filter((r) => r.includes("state=done"))).toEqual([]);
  // One task less among the open ones: it is finished.
  server.tasks = server.tasks.map((t) => (t.id === 418 ? { ...t, state: "done", status: "done" } : t)) as never;
  const done = await asked(async () => {
    await act(async () => server.touch("tasks"));
    await rest(70_000);
    await rest(3_000);
  });
  expect(done.filter((r) => r.includes("state=done")).length).toBeGreaterThan(0);
});

test("pins from an open item's menu, and takes it off there", async () => {
  await home();
  await act(async () => router.push({ pathname: "/open", params: { to: "axe.tasks" } }));
  await press("More");
  await press("Pin to home", "menuitem");
  await waitFor(() => expect(pinned()).toContain(TASKS));
  await press("More");
  server.pinRefusals = [{ status: 403, error: "not allowed" }];
  await press("Unpin", "menuitem");
  expect(await screen.findByText("Couldn’t unpin: not allowed")).toBeTruthy();
  expect(pinned()).toContain(TASKS);
});

test("Android's Back closes an open menu before what is open", async () => {
  const added = jest.spyOn(BackHandler, "addEventListener");
  await home();
  await act(async () => router.push({ pathname: "/open", params: { to: "axe.tasks" } }));
  await press("More");
  expect(screen.getByRole("menuitem", { name: "Pin to home" })).toBeTruthy();
  const pressed = added.mock.calls.at(-1)![1];
  await act(async () => expect((pressed as () => boolean)()).toBe(true));
  expect(screen.queryByRole("menuitem", { name: "Pin to home" })).toBeNull();
  expect(screen.getByText("Tasks")).toBeTruthy();
});

test("pins a held search result", async () => {
  await home();
  await fireEvent.press(await screen.findByRole("search", { name: "Search" }));
  await fireEvent.changeText(screen.getByTestId("search-input"), "board");
  await rest();
  await fireEvent(await screen.findByTestId("result-open-tasks-view"), "longPress", { nativeEvent: { pageY: 100 } });
  await press("Pin to home", "menuitem");
  await waitFor(() => expect(pinned()).toContain(TASKS));
});

test("on Android a sheet waits until the keyboard is gone", async () => {
  await home();
  const { OS } = Platform;
  Platform.OS = "android";
  const heard: Record<string, () => void> = {};
  jest.spyOn(Keyboard, "isVisible").mockReturnValue(true);
  const listen = jest.spyOn(Keyboard, "addListener").mockImplementation((type, cb) => ((heard[type] = cb as () => void), { remove() {} }) as never);
  try {
    await act(async () => void follow("task:418"));
    expect(path()).toBe("/");
    await act(async () => heard.keyboardDidHide!());
    await waitFor(() => expect(path()).toBe("/open"));
  } finally {
    Platform.OS = OS;
    listen.mockRestore();
    (Keyboard.isVisible as jest.Mock).mockRestore();
  }
});

describe("the Pin tile", () => {
  const open = async () => {
    await home();
    await fireEvent.press(screen.getByTestId("pin-more"));
    await waitFor(() => expect(path()).toBe("/pins"));
    await screen.findByRole("header", { name: "Pin to home" });
    await screen.findByText("Not pinned");
  };

  test("lists what is pinned and what can be; a tap pins, x takes off", async () => {
    await open();
    expect(screen.queryAllByTestId(/^free-/).map((r) => r.props.testID)).toEqual(["free-widget:axe.tasks", "free-widget:axe.cost", "free-widget:axe.runs", "free-widget:axe.attention", "free-widget:axe.services", "free-widget:axe.goals"]);
    await rest();
    await fireEvent.press(screen.getByTestId(`free-${TASKS}`));
    await waitFor(() => expect(pinned()).toEqual([PULSE, FLEET, NOTE, TASKS]));
    await press("Unpin Fleet");
    await waitFor(() => expect(pinned()).toEqual([PULSE, NOTE, TASKS]));
  });

  test("a handle moves a row", async () => {
    await open();
    await drag(NOTE, [[0, -60], [0, -110]]);
    await waitFor(() => expect(pinned()).toEqual([NOTE, PULSE, FLEET]));
    await doAction(screen.getByTestId(`grip-${FLEET}`), "earlier");
    await waitFor(() => expect(pinned()).toEqual([NOTE, FLEET, PULSE]));
  });

  test("finds a doc and pins it", async () => {
    server.items = [{ id: "ops/release.md", ref: "doc:ops/release.md", kind: "doc", path_or_id: "ops/release.md", title: "Release", subtitle: "ops/release.md" } as never];
    await open();
    await press("Find a doc or widget…");
    // VoiceOver reads the placeholder of an empty box: that is its name then.
    expect(screen.getByTestId("find-input").props.placeholder).toBe("Find a doc or widget…");
    expect(screen.getByTestId("find-input").props.accessibilityLabel).toBeUndefined();
    await fireEvent.changeText(screen.getByTestId("find-input"), "rel");
    expect(screen.getByTestId("find-input").props.accessibilityLabel).toBe("Find a doc or widget");
    await rest();
    await fireEvent.press(await screen.findByTestId("free-doc:ops/release.md"));
    await waitFor(() => expect(pinned()).toContain("doc:ops/release.md"));
  });

  test("a refusal is in the header", async () => {
    await open();
    server.pinRefusals = [{ status: 409, error: "the list is full: at most 50 pins" }];
    await rest();
    await fireEvent.press(screen.getByTestId(`free-${TASKS}`));
    expect(await screen.findByText("Couldn’t pin: the list is full: at most 50 pins")).toBeTruthy();
  });
});

test("Pulse filters work and activity by bot and opens a routine’s latest task", async () => {
  await home();
  expect(server.requests.some((r) => r.url.includes("/stats/history"))).toBe(false);
  await fireEvent.press(tile(PULSE));
  await rest();
  const list = screen.getByTestId("pulse");
  await fireEvent(list, "layout", { nativeEvent: { layout: { width: 400, height: 700 } } });
  await fireEvent(list, "contentSizeChange", 400, 1600);
  await fireEvent.scroll(list, { nativeEvent: { contentOffset: { y: 740, x: 0 }, contentSize: { height: 1600, width: 400 }, layoutMeasurement: { height: 700, width: 400 } } });
  await rest();
  expect(await screen.findByText("$37.00")).toBeTruthy();
  expect(screen.getByTestId("row-service-web")).toBeTruthy();
  await fireEvent.press(screen.getByTestId("pulse-day-0"));
  expect(screen.getByTestId("pulse-day-0").props.accessibilityState.selected).toBe(true);
  await press("Attention", "tab");
  expect(await screen.findByText("26 interactions")).toBeTruthy();
  await press("Spend", "tab");
  await press("Bot: All bots");
  await press("harbor", "menuitem");
  await rest();
  expect(screen.getByLabelText("Runs live: 3")).toBeTruthy();
  expect(await screen.findByText("$18.50")).toBeTruthy();
  await press("Attention", "tab");
  expect(await screen.findByText("13 interactions")).toBeTruthy();
  expect(screen.queryByTestId("row-402")).toBeNull();
  expect(screen.queryByTestId("row-service-web")).toBeNull();
  expect(server.requests.some((r) => r.url.includes("/stats/attention") && r.url.includes("bot=harbor"))).toBe(true);
  await fireEvent.press(await screen.findByTestId("row-routine-5"));
  expect(await screen.findByRole("header", { name: "#418" })).toBeTruthy();
});

test("Pulse labels last known work during an outage and goes live again", async () => {
  await home();
  await fireEvent.press(tile(PULSE));
  expect(await screen.findByLabelText("Runs live: 4")).toBeTruthy();
  server.up = false;
  await act(async () => server.drop());
  await rest(8000);
  expect(await screen.findByText("Last known work")).toBeTruthy();
  expect(screen.getByLabelText("Last known runs: 4")).toBeTruthy();
  expect(screen.getByTestId("row-418")).toBeTruthy();
  server.up = true;
  await act(async () => session.retry());
  await rest(3000);
  expect(await screen.findByLabelText("Runs live: 4")).toBeTruthy();
});

test("the read-only overviews have live tiles, and each opens full screen", async () => {
  const cost = "widget:axe.cost", goals = "widget:axe.goals", attention = "widget:axe.attention";
  server.pins = [pin(cost, "wide"), pin(goals), pin(attention)];
  await home();
  expect(within(tile(cost)).getByText("$15.50")).toBeTruthy();
  expect(within(tile(goals)).getByText("Active")).toBeTruthy();
  expect(within(tile(attention)).getByText("Waiting")).toBeTruthy();
  await fireEvent.press(tile(cost));
  await screen.findByTestId("cost-day-0");
  await fireEvent.press(screen.getByTestId(`tab-${goals}`));
  await screen.findByText("faster-checkout");
  await fireEvent.press(screen.getByTestId(`tab-${attention}`));
  await screen.findByText("Unrated cards");
  expect(path()).toBe("/pin");
});
