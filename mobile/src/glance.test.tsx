/** Tiles with a bot's own content: each block in each size, a doc that is old, gone, broken or too large, its picture, and what is read when. */
import type { PinSize } from "@axe-os/api-types";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react-native";
import { router } from "expo-router";
import { renderRouter } from "expo-router/testing-library";
import * as SecureStore from "expo-secure-store";
// @ts-expect-error It has no types.
import MockNativeMethods from "@react-native/jest-preset/jest/MockNativeMethods";
import { AccessibilityInfo, AppState, Dimensions, type AppStateStatus } from "react-native";
import { forgetFiles } from "./files-kept";
import { session } from "./session";
import { Server, NOW } from "./test/server";

const { kept } = SecureStore as unknown as { kept: Map<string, string> };
const SALES = "widget:sales";
const DOC = "widgets/sales/glance.json";
const MANIFEST = "widgets/sales/manifest.json";
const LIGHT = "1".repeat(64);
const DARK = "2".repeat(64);
const phoneLook = jest.requireMock("react-native/Libraries/Utilities/useColorScheme").default as jest.Mock;
let server: Server;
let hour = 0;

/** The first bytes of a PNG: all a phone's picture has to have here. */
function png(width: number, height: number, length = 80) {
  const b = new Uint8Array(length);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(b.buffer).setUint32(16, width);
  new DataView(b.buffer).setUint32(20, height);
  b.set([0x49, 0x44, 0x41, 0x54], 37);
  return b;
}

const manifest = (more = {}) => ({
  schemaVersion: "canvas.widget.v1",
  id: "sales",
  version: "1.0.0",
  source: "store",
  title: "Sales",
  entry: { kind: "blob", ref: `blob:${"a".repeat(64)}` },
  sizing: { minWidth: 320, minHeight: 220 },
  requestedCapabilities: [],
  bindingsSchema: { type: "object" },
  configSchema: { type: "object" },
  defaults: {},
  glance: DOC,
  ...more,
});
const stats = { type: "stats", items: [{ label: "+12% this week", value: "$4,820", trend: [3, 5, 4, 8] }, { label: "schools paid", value: 31 }] };
const picture = { type: "picture", light: { image: `blob:${LIGHT}`, alt: "Busy hours, on white" }, dark: { image: `blob:${DARK}`, alt: "Busy hours, on black" } };

const doc = (blocks: unknown[], more = {}) => JSON.stringify({ updated_at: new Date(Date.now()).toISOString(), blocks, ...more });
const say = (content: string | undefined) => {
  if (content === undefined) delete server.docs[DOC];
  else server.docs[DOC] = { content };
};
const pins = (size: PinSize) => [{ item: SALES, size }];

beforeEach(() => {
  jest.useFakeTimers({ now: NOW + ++hour * 3_600_000, advanceTimers: true });
  const window = { width: 402, height: 874, scale: 3, fontScale: 1 };
  Dimensions.set({ window, screen: window });
  kept.clear();
  phoneLook.mockReturnValue("light");
  jest.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(true);
  server = new Server().install();
  server.docs[MANIFEST] = { content: JSON.stringify(manifest()) };
  server.refs[SALES] = { title: "Sales", version: "1.0.0", path: MANIFEST };
  server.blobs[LIGHT] = png(1100, 435);
  server.blobs[DARK] = png(1100, 435);
});
afterEach(async () => {
  await act(() => session.disconnect());
  forgetFiles();
  jest.restoreAllMocks();
  jest.useRealTimers();
});

const rest = (ms = 700) => act(async () => jest.advanceTimersByTime(ms));
const tile = () => screen.getByTestId(`pin-${SALES}`);
async function home(size: PinSize, blocks?: unknown[], more = {}) {
  if (blocks) say(doc(blocks, more));
  server.pins = pins(size);
  kept.set("axe.server", JSON.stringify({ url: server.origin, key: server.key }));
  await renderRouter("./src/app", { initialUrl: "/" });
  await rest();
  await waitFor(() => expect(session.getState().conn.status).toBe("connected"));
  await screen.findByTestId("home-pins");
  await rest();
  await rest();
}
/** The tile shows the widget's icon and name, and nothing of its doc. */
const isPlain = () => {
  expect(tile()).toHaveAccessibleName("Sales");
  expect(within(tile()).getByText("Sales")).toBeTruthy();
};
async function asked(during: () => Promise<unknown>) {
  const from = server.requests.length;
  await during();
  return server.requests.slice(from).map((r) => decodeURIComponent(r.url.slice(server.origin.length)));
}
const reads = (all: string[]) => all.filter((r) => r.includes(DOC));

describe("each block in each size", () => {
  const cases: [string, unknown, Record<PinSize, string>][] = [
    ["numbers", stats, { small: "$4,820 +12% this week", "2x1": "$4,820 +12% this week", "2x2": "$4,820 +12% this week, 31 schools paid", wide: "$4,820 +12% this week", large: "$4,820 +12% this week, 31 schools paid" }],
    ["bars", { type: "bars", items: [{ label: "Disk", percent: 72 }, { label: "CPU", percent: 5 }, { label: "RAM", percent: 9 }] }, { small: "Disk 72%", "2x1": "Disk 72%. CPU 5%", "2x2": "Disk 72%. CPU 5%. RAM 9%", wide: "Disk 72%. CPU 5%", large: "Disk 72%. CPU 5%. RAM 9%" }],
    ["text", { type: "text", text: "Friday\n2 fixes left" }, { small: "Friday\n2 fixes left", "2x1": "Friday\n2 fixes left", "2x2": "Friday\n2 fixes left", wide: "Friday\n2 fixes left", large: "Friday\n2 fixes left" }],
    ["rows", { type: "list", rows: [{ title: "payments", state: "failed 09:12", tone: "failed" }, { title: "web" }, { title: "worker" }] }, { small: "payments, failed 09:12", "2x1": "payments, failed 09:12. web", "2x2": "payments, failed 09:12. web. worker", wide: "payments, failed 09:12. web", large: "payments, failed 09:12. web. worker" }],
    ["a notice", { type: "notice", text: "No backup today", tone: "failed" }, { small: "No backup today", "2x1": "No backup today", "2x2": "No backup today", wide: "No backup today", large: "No backup today" }],
    ["log lines", { type: "log", text: "one\ntwo\nthree" }, { small: "two, three", "2x1": "two, three", "2x2": "one, two, three", wide: "two, three", large: "one, two, three" }],
    ["a picture", picture, { small: "", "2x1": "Busy hours, on white", "2x2": "Busy hours, on white", wide: "Busy hours, on white", large: "Busy hours, on white" }],
  ];
  const each = cases.flatMap(([name, block, words]) => (["small", "2x1", "2x2", "wide", "large"] as const).map((size) => [name, size, block, words[size]] as const));
  test.each(each)("%s, %s", async (_, size, block, words) => {
    await home(size, [block]);
    await waitFor(() => expect(tile()).toHaveAccessibleName(["Sales", words].filter(Boolean).join(", ")));
    expect(within(tile()).queryAllByTestId("trend")).toHaveLength(block === stats && size !== "small" ? 1 : 0);
    expect(within(tile()).queryAllByTestId("tile-picture")).toHaveLength(block === picture && size !== "small" ? 1 : 0);
    expect(within(tile()).queryAllByRole("button")).toEqual([]);
  });
});

test("a type it does not know is left out, and the next one is there", async () => {
  await home("small", [{ type: "map", at: [1, 2] }, { type: "text", text: "Friday" }]);
  await waitFor(() => expect(tile()).toHaveAccessibleName("Sales, Friday"));
});

test("what looks like a page or an address is only words", async () => {
  await home("wide", [{ type: "text", text: "<img src=https://example.com/a.png>" }]);
  expect(await within(tile()).findByText("<img src=https://example.com/a.png>")).toBeTruthy();
  expect(server.requests.every((r) => r.url.startsWith(server.origin))).toBe(true);
});

test("a doc that changes changes the tile", async () => {
  await home("small", [{ type: "stats", items: [{ label: "today", value: 214 }] }]);
  await waitFor(() => expect(tile()).toHaveAccessibleName("Sales, 214 today"));
  say(doc([{ type: "stats", items: [{ label: "today", value: 215 }] }]));
  await act(async () => server.touch("docs"));
  await rest(3000);
  await waitFor(() => expect(tile()).toHaveAccessibleName("Sales, 215 today"));
});

test("old numbers say how old, at once and as time goes by", async () => {
  const blocks = [{ type: "stats", items: [{ label: "median", value: "0.4 s" }] }];
  await home("small", blocks, { stale_after: "1h" });
  await waitFor(() => expect(tile()).toHaveAccessibleName("Sales, 0.4 s median"));
  jest.setSystemTime(Date.now() + 2 * 3_600_000 + 60_000);
  await rest(61_000);
  expect(tile()).toHaveAccessibleName("Sales, 0.4 s median. 2h old");
  // In place of the label, where a small tile has no other.
  expect(within(tile()).getByText("2h old")).toBeTruthy();
  expect(within(tile()).queryByText("median")).toBeNull();
  await act(async () => server.setPins(pins("wide")));
  await waitFor(() => expect(within(tile()).getByText("median")).toBeTruthy());
  expect(within(tile()).getByText("2h old")).toBeTruthy();
});

test.each<[string, () => void]>([
  ["is missing", () => say(undefined)],
  ["may not be read", () => (say(doc([stats])), (server.wait = (url) => (url.includes(encodeURIComponent(DOC)) ? ((server.refused = ["/api/docs/file"]), undefined) : ((server.refused = []), undefined))))],
  ["is broken", () => say("{ not json")],
  ["has no time", () => say(JSON.stringify({ blocks: [stats] }))],
  ["is too large", () => say(doc([stats], { pad: "x".repeat(16_384) }))],
  ["says nothing", () => say(doc([]))],
])("a doc that %s leaves the icon and name, and Small", async (_, make) => {
  make();
  await home("small");
  isPlain();
  await rest();
  MockNativeMethods.measureInWindow.mockImplementation((cb: (...r: number[]) => void) => cb(16, 100, 110, 92));
  await fireEvent(tile(), "longPress");
  await screen.findByRole("menuitem", { name: "Arrange" });
  expect(screen.queryByRole("menuitem", { name: /size$/ })).toBeNull();
});

test("a doc taken away takes its words off the tile; one that cannot be reached leaves them", async () => {
  await home("wide", [stats]);
  await waitFor(() => expect(tile()).toHaveAccessibleName("Sales, $4,820 +12% this week"));
  server.up = false;
  await act(async () => session.hub.touch("docs", { force: true }));
  await rest(3000);
  expect(tile()).toHaveAccessibleName("Sales, $4,820 +12% this week");
  server.up = true;
  say(undefined);
  await act(async () => session.hub.touch("docs", { force: true }));
  await rest(3000);
  await waitFor(isPlain);
  // Its size stays in the menu, so it can be made small again.
  MockNativeMethods.measureInWindow.mockImplementation((cb: (...r: number[]) => void) => cb(16, 100, 370, 92));
  await fireEvent(tile(), "longPress");
  expect((await screen.findAllByRole("menuitem", { name: /size$/ })).map((m) => m.props.accessibilityLabel)).toEqual(["Small size", "Wide size"]);
});

test("a widget without a glance is an icon and a name, and reads no doc for it", async () => {
  server.docs[MANIFEST] = { content: JSON.stringify(manifest({ glance: undefined })) };
  await home("small", [stats]);
  isPlain();
  expect(reads(server.requests.map((r) => decodeURIComponent(r.url)))).toEqual([]);
});

describe("its picture", () => {
  const next = { type: "text", text: "Mostly mornings" };
  test.each([["light", "Busy hours, on white", LIGHT, DARK], ["dark", "Busy hours, on black", DARK, LIGHT]])("is the one of the phone's look, %s", async (look, words, own, other) => {
    phoneLook.mockReturnValue(look);
    await home("large", [picture]);
    await waitFor(() => expect(tile()).toHaveAccessibleName(`Sales, ${words}`));
    expect((await within(tile()).findByTestId("tile-picture")).props.source.uri).toContain(own);
    expect(server.requests.some((r) => r.url.includes(other))).toBe(false);
  });

  test.each<[string, string | Uint8Array | undefined]>([
    ["is not in the store", undefined],
    ["is no picture", "<svg onload='x'/>"],
    ["has too many bytes", png(1100, 435, 1024 * 1024 + 1)],
    ["has too many pixels", png(20_000, 435)],
  ])("that %s leaves its place to the next block", async (_, bytes) => {
    if (bytes === undefined) delete server.blobs[LIGHT];
    else server.blobs[LIGHT] = bytes;
    await home("large", [picture, next]);
    await waitFor(() => expect(tile()).toHaveAccessibleName("Sales, Mostly mornings"));
    expect(within(tile()).queryByTestId("tile-picture")).toBeNull();
  });

  test("alone and not to be shown, there is the icon and name", async () => {
    server.blobs[LIGHT] = "nothing";
    await home("large", [picture]);
    await waitFor(isPlain);
  });

  test("is read once, whatever else changes", async () => {
    await home("large", [picture]);
    await within(tile()).findByTestId("tile-picture");
    say(doc([picture, next]));
    await act(async () => server.touch("docs"));
    await rest(3000);
    expect(server.requests.filter((r) => r.url.includes(LIGHT))).toHaveLength(1);
  });
});

test("the doc is read once a change, once for two pins, and not at all while home is not seen", async () => {
  server.docs["widgets/costs/manifest.json"] = { content: JSON.stringify(manifest({ id: "costs", title: "Costs" })) };
  await home("small", [stats]);
  await act(async () => server.setPins([...pins("small"), { item: "widget:costs", size: "small" }]));
  await rest(3000);
  const poke = async () => {
    await act(async () => server.touch("docs"));
    await rest(20_000);
  };
  expect(reads(await asked(poke))).toHaveLength(1);
  await act(async () => router.push("/server"));
  await rest();
  expect(reads(await asked(poke))).toEqual([]);
  // What changed meanwhile is there on the way back.
  say(doc([{ type: "text", text: "Friday" }]));
  await act(async () => router.back());
  await rest();
  await waitFor(() => expect(tile()).toHaveAccessibleName("Sales, Friday"));
  const heard = (AppState.addEventListener as jest.Mock).mock.calls.filter(([type]) => type === "change").map(([, cb]) => cb as (s: AppStateStatus) => void);
  await act(async () => heard.forEach((cb) => cb("background")));
  await rest();
  expect(reads(await asked(poke))).toEqual([]);
});

test("the menu of a held tile offers the sizes its doc has content for", async () => {
  await home("small", [{ type: "text", text: "Friday" }]);
  MockNativeMethods.measureInWindow.mockImplementation((cb: (...r: number[]) => void) => cb(16, 100, 110, 92));
  const sizes = async () => {
    await rest();
    await fireEvent(tile(), "longPress");
    return (await screen.findAllByRole("menuitem", { name: /size$/ })).map((m) => m.props.accessibilityLabel);
  };
  expect(await sizes()).toEqual(["Small size", "2×1 size", "Wide size"]);
  await fireEvent.press(screen.getByRole("menuitem", { name: "Wide size" }));
  await waitFor(() => expect(server.pins).toEqual(pins("wide")));
  say(doc([stats]));
  await act(async () => server.touch("docs"));
  await rest(3000);
  expect(await sizes()).toEqual(["Small size", "2×1 size", "2×2 size", "Wide size", "Large size"]);
});
