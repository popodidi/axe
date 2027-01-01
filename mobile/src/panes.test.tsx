import { colors } from "@axe-os/tokens";
import { act, fireEvent, screen, waitFor } from "@testing-library/react-native";
import { renderRouter, testRouter } from "expo-router/testing-library";
import * as SecureStore from "expo-secure-store";
import Storage from "expo-sqlite/kv-store";
import { AccessibilityInfo, Dimensions, I18nManager, StyleSheet } from "react-native";
import { withTiming } from "react-native-reanimated";
import * as layout from "./columns";
import { session } from "./session";
import { findBox, getBox } from "./test/box";
import { NOW, Server } from "./test/server";

let mockRight = 0;
jest.mock("react-native-safe-area-context", () => ({
  ...jest.requireActual("react-native-safe-area-context"),
  useSafeAreaInsets: () => ({ left: 0, right: mockRight, top: 0, bottom: 0 }),
}));
jest.mock("../modules/fold", () => ({
  FoldObserver: (props: object) => {
    const View = require("react-native").View;
    return <View {...props} testID="fold" />;
  },
}));

let server: Server;
const original = Dimensions.get("window");
const resize = (width: number) => act(() => Dimensions.set({ window: { ...original, width } }));

beforeEach(() => {
  jest.useFakeTimers({ now: NOW, advanceTimers: true });
  server = new Server().install();
  (Storage as unknown as { saved: Map<string, string> }).saved.clear();
  (SecureStore as unknown as { kept: Map<string, string> }).kept.set("axe.server", JSON.stringify({ url: server.origin, key: server.key }));
});
afterEach(async () => {
  await act(() => session.disconnect());
  await resize(original.width);
  mockRight = 0;
  jest.useRealTimers();
});

test("the chat sheet covers Home behind the keyboard only when the list is hidden", async () => {
  await resize(1200);
  await renderRouter("./src/app");
  await fireEvent.press(await screen.findByTestId("chat-c2", undefined, { timeout: 4000 }));
  await findBox("Message harbor");
  const background = () => StyleSheet.flatten(screen.getByTestId("conversation-sheet").props.style).backgroundColor;
  expect(background()).toBeUndefined();
  await resize(820);
  expect([colors.light.bg, colors.dark.bg]).toContain(background());
});

test("a thread link becomes three panes and folds back without losing either draft", async () => {
  await resize(1200);
  await renderRouter("./src/app", { initialUrl: "/chat/21?parent=2" });
  await findBox("Reply in thread", { timeout: 4000 });
  expect(screen.queryByTestId("chat-c2")).toBeTruthy();
  await fireEvent.changeText(await findBox("Message harbor"), "For the chat");
  await fireEvent.changeText(getBox("Reply in thread"), "For the thread");
  await resize(800);
  expect(screen.queryByTestId("chat-c2")).toBeNull();
  expect(screen.getAllByTestId("messages")).toHaveLength(2);
  await resize(390);
  expect(screen.getAllByTestId("messages")).toHaveLength(1);
  expect(getBox("Reply in thread").props.value).toBe("For the thread");
  await resize(1200);
  await waitFor(() => expect(getBox("Message harbor").props.value).toBe("For the chat"));
  expect(getBox("Reply in thread").props.value).toBe("For the thread");
});

test("the list changes chats in place and both adjustable widths survive navigation", async () => {
  await resize(1200);
  await renderRouter("./src/app");
  await fireEvent.press(await screen.findByTestId("chat-c1"));
  await findBox("Message ledger");
  const width = (name: string) => screen.getByRole("adjustable", { name });
  const adjust = (name: string, actionName: string) => fireEvent(width(name), "accessibilityAction", { nativeEvent: { actionName } });
  await adjust("Bots list width", "increment");
  expect(width("Bots list width").props.accessibilityValue.text).toBe("372 points");
  await fireEvent.press(screen.getByTestId("chat-c2"));
  await findBox("Message harbor");
  await fireEvent.press(await screen.findByText("1 reply"));
  await findBox("Reply in thread");
  expect(width("Bots list width").props.accessibilityValue.text).toBe("372 points");
  await adjust("Thread width", "decrement");
  expect(width("Thread width").props.accessibilityValue.text).toBe("382 points");
  await fireEvent.press(screen.getByTestId("back"));
  await waitFor(() => expect(screen.queryByLabelText("Thread width")).toBeNull());
  await fireEvent.press(await screen.findByText("1 reply"));
  await findBox("Reply in thread");
  expect(width("Thread width").props.accessibilityValue.text).toBe("382 points");
  await adjust("Thread width", "reset");
  expect(width("Thread width").props.accessibilityValue.text).toBe("414 points");
  await fireEvent.press(screen.getByTestId("back"));
  await fireEvent.press(await screen.findByTestId("back"));
  await waitFor(() => expect(screen.queryByTestId("messages")).toBeNull());
});

test("folding while writing in the parent leaves that editor in sight", async () => {
  await resize(820);
  await renderRouter("./src/app", { initialUrl: "/chat/21" });
  const input = await findBox("Message harbor", { timeout: 4000 });
  await fireEvent(input, "focus");
  await resize(390);
  expect(screen.queryByText("Is it safe?")).toBeNull();
  expect(screen.getByTestId("thread-button")).toBeTruthy();
  await fireEvent(input, "blur");
  expect(await screen.findByText("Is it safe?")).toBeTruthy();
  expect(screen.queryByTestId("thread-button")).toBeNull();
});

test("opening, changing and closing a thread keep the list, chat and editor in place", async () => {
  await resize(1200);
  await renderRouter("./src/app", { initialUrl: "/chat/2" });
  const input = await findBox("Message harbor", { timeout: 4000 });
  await fireEvent.changeText(input, "Still writing");
  await fireEvent(input, "focus");
  const home = screen.getByTestId("home");
  const messages = screen.getByTestId("messages");
  const unchanged = () => {
    expect(screen.getByTestId("home") === home).toBe(true);
    expect(screen.getAllByTestId("messages")[0] === messages).toBe(true);
    expect(getBox("Message harbor") === input).toBe(true);
    expect(input.props.value).toBe("Still writing");
  };
  if (!screen.queryByTestId("thread-21")) await fireEvent.press(screen.getByTestId("expand-c2"));
  await fireEvent.press(await screen.findByText("1 reply"));
  const reply = await findBox("Reply in thread");
  await fireEvent.changeText(reply, "For this thread only");
  unchanged();
  expect(screen.getByTestId("thread-21").props.accessibilityState.selected).toBe(true);
  await fireEvent.press(screen.getByTestId("thread-20"));
  await screen.findByText("It ends a minute later now.");
  expect(getBox("Reply in thread") === reply).toBe(false);
  expect(getBox("Reply in thread").props.value).toBe("");
  unchanged();
  expect(screen.getByTestId("thread-20").props.accessibilityState.selected).toBe(true);
  await fireEvent.press(screen.getByTestId("back"));
  unchanged();
  expect(screen.getAllByTestId("messages")).toHaveLength(1);
});

test("choosing another chat keeps the list and folding skips earlier wide selections", async () => {
  await resize(1200);
  await renderRouter("./src/app");
  await fireEvent.press(await screen.findByTestId("chat-c1"));
  await findBox("Message ledger");
  const home = screen.getByTestId("home");
  await fireEvent.press(screen.getByTestId("chat-c2"));
  await findBox("Message harbor");
  expect(screen.getByTestId("home") === home).toBe(true);
  await fireEvent.press(await screen.findByText("1 reply"));
  await findBox("Reply in thread");
  await resize(390);
  await fireEvent.press(screen.getByTestId("back"));
  await screen.findByText("Checkout is back to 0.3 s.");
  await fireEvent.press(screen.getByTestId("back"));
  expect(await screen.findByTestId("home") === home).toBe(true);
  expect(screen.queryByTestId("messages")).toBeNull();
});

test("the first choice starts beside the list, even when it is a thread", async () => {
  await resize(1000);
  await renderRouter("./src/app");
  const home = await screen.findByTestId("home");
  await screen.findByTestId("chat-c2");
  expect(screen.getByLabelText("Bots list width").props.accessibilityValue.text).toBe("340 points");
  expect(screen.queryByTestId("messages")).toBeNull();
  if (!screen.queryByTestId("thread-21")) await fireEvent.press(screen.getByTestId("expand-c2"));
  await fireEvent.press(await screen.findByTestId("thread-21"));
  await findBox("Reply in thread");
  expect(screen.getByTestId("home") === home).toBe(true);
  await fireEvent.press(screen.getByTestId("back"));
  expect(screen.getByTestId("chat-c2").props.accessibilityState.selected).toBe(true);
  await fireEvent.press(screen.getByTestId("back"));
  expect(screen.getByTestId("home") === home).toBe(true);
});

test("in two panes the title menu opens a thread beside the same chat", async () => {
  await resize(640);
  await renderRouter("./src/app");
  await fireEvent.press(await screen.findByTestId("chat-c2"));
  await findBox("Message harbor");
  const messages = screen.getByTestId("messages");
  await fireEvent.press(screen.getByLabelText("harbor, 2 threads"));
  await fireEvent.press(await screen.findByTestId("thread-21"));
  await screen.findByText("Is it safe?");
  expect(screen.getAllByTestId("messages")[0] === messages).toBe(true);
  await resize(390);
  await fireEvent.press(screen.getByTestId("back"));
  expect(screen.getByTestId("messages") === messages).toBe(true);
  await fireEvent.press(screen.getByTestId("back"));
  await screen.findByTestId("home");
});

test("unfolding a pushed thread does not put its chat on the stack twice", async () => {
  await renderRouter("./src/app");
  await fireEvent.press(await screen.findByTestId("chat-c2"));
  await fireEvent.press(await screen.findByText("1 reply"));
  await screen.findByText("Is it safe?");
  await resize(820);
  await fireEvent.press(screen.getByTestId("back"));
  await screen.findByText("Checkout is back to 0.3 s.");
  await fireEvent.press(screen.getByTestId("back"));
  await screen.findByTestId("home");
});

test.each([390, 800, 1200])("the first message to a bot keeps its box at %i points", async (width) => {
  await resize(width);
  await renderRouter("./src/app");
  await fireEvent.press(await screen.findByTestId("chat-bfront-desk", undefined, { timeout: 4000 }));
  const input = await findBox("Message front-desk");
  await fireEvent.changeText(input, "Who has the keys?");
  await fireEvent.press(screen.getByRole("button", { name: "Send" }));
  await screen.findByText("Who has the keys?");
  expect(getBox("Message front-desk") === input).toBe(true);
  expect(input.props.value).toBe("");
});

test.each([390, 800, 1200])("the first reply in a thread keeps its box at %i points", async (width) => {
  await resize(width);
  await renderRouter("./src/app", { initialUrl: "/chat/1?root=101" });
  const input = await findBox("Reply in thread", { timeout: 4000 });
  await fireEvent.changeText(input, "And the refunds?");
  await fireEvent.press(screen.getByRole("button", { name: "Send", disabled: false }));
  await screen.findByText("And the refunds?");
  expect(getBox("Reply in thread") === input).toBe(true);
  expect(input.props.value).toBe("");
});

test("choosing another conversation leaves the draft, problem, reply and edit behind", async () => {
  await resize(1200);
  server.unreachable = ["front-desk"];
  await renderRouter("./src/app");
  await fireEvent.press(await screen.findByTestId("chat-bfront-desk", undefined, { timeout: 4000 }));
  const input = await findBox("Message front-desk");
  await fireEvent.changeText(input, "Who has the keys?");
  await fireEvent.press(screen.getByRole("button", { name: "Send" }));
  await screen.findByText(/^Could not open a chat/);
  await fireEvent.press(screen.getByTestId("chat-c1"));
  const ledger = await findBox("Message ledger");
  expect(ledger === input).toBe(false);
  expect(ledger.props.value).toBe("");
  expect(screen.queryByText(/^Could not open a chat/)).toBeNull();
  const pick = async (name: string) => {
    await fireEvent(await screen.findByTestId("message-101"), "longPress", { nativeEvent: { pageY: 300 } });
    await fireEvent.press(await screen.findByRole("menuitem", { name }));
  };
  await pick("Reply");
  await screen.findByTestId("chip");
  await fireEvent.press(screen.getByTestId("chat-c2"));
  await findBox("Message harbor");
  expect(screen.queryByTestId("chip")).toBeNull();
  await fireEvent.press(screen.getByTestId("chat-c1"));
  await pick("Edit");
  await findBox("Edit message");
  await fireEvent.press(screen.getByTestId("chat-bfront-desk"));
  expect((await findBox("Message front-desk")).props.value).toBe("Who has the keys?");
  expect(screen.queryByText(/^Could not open a chat/)).toBeNull();
});

test("one Search follows the status items and Threads opens the parent chat's threads", async () => {
  mockRight = 56;
  server.says("bot:harbor", 21, "Still working.");
  await resize(820);
  await renderRouter("./src/app");
  await screen.findByTestId("chat-c2");
  const report = (statusEnd: number) => act(() => screen.getByTestId("fold").props.onFold({
    nativeEvent: { x: 0, y: 0, width: 0, height: 0, windowWidth: 820, statusEnd },
  }));
  await report(180);
  expect(screen.getByRole("button", { name: "Search" })).toBeTruthy();
  expect(screen.queryByLabelText(/^Threads(,|$)/)).toBeNull();
  expect(screen.getAllByLabelText("Search")).toHaveLength(1);
  await report(0);
  expect(screen.getByRole("search", { name: "Search" })).toBeTruthy();
  await report(180);
  await fireEvent.press(screen.getByTestId("chat-c2"));
  await findBox("Message harbor");
  expect(screen.getAllByLabelText("Search")).toHaveLength(1);
  await fireEvent.press(await screen.findByLabelText("Threads, 1 unread"));
  await fireEvent.press(await screen.findByTestId("thread-21"));
  await findBox("Reply in thread");
  expect(screen.getAllByLabelText("Search")).toHaveLength(1);
  await waitFor(() => expect(screen.getByLabelText("Threads")).toBeTruthy());
  await report(original.height);
  expect(screen.queryByLabelText("Threads")).toBeNull();
  expect(screen.getByLabelText("Search")).toBeTruthy();
});

const item = async (name: string) => fireEvent.press(await screen.findByRole("menuitem", { name }));

test("an archived thread opens beside its chat, and a new name or unarchiving shows in every pane", async () => {
  server.archive(21);
  await resize(1200);
  await renderRouter("./src/app");
  await screen.findByTestId("chat-c2");
  await fireEvent.press(screen.getByRole("button", { name: "Archived" }));
  await fireEvent.press(await screen.findByLabelText(/^Slow checkout, harbor,/));
  await screen.findByText("This thread is archived and cannot receive messages.");
  expect(await findBox("Message harbor")).toBeTruthy();
  expect(screen.getAllByTestId("messages")).toHaveLength(2);
  await fireEvent.press(screen.getByRole("button", { name: "Slow checkout, harbor" }));
  await item("Rename");
  await fireEvent.changeText(await findBox("Title"), "Checkout speed");
  await fireEvent.press(screen.getByRole("button", { name: "Save" }));
  await fireEvent.press(await screen.findByRole("button", { name: "Checkout speed, harbor" }));
  await item("Unarchive");
  expect(await findBox("Reply in thread")).toBeTruthy();
  expect(screen.getAllByTestId("messages")).toHaveLength(2);
  if (!screen.queryByTestId("thread-21")) await fireEvent.press(screen.getByTestId("expand-c2"));
  expect((await screen.findByTestId("thread-21")).props.accessibilityLabel).toMatch(/^Checkout speed, /);
});

test("Archived stays in reach while Search is beside the status items", async () => {
  mockRight = 56;
  server.archive(21);
  await resize(820);
  await renderRouter("./src/app");
  await screen.findByTestId("chat-c2");
  const report = (statusEnd: number) => act(() => screen.getByTestId("fold").props.onFold({
    nativeEvent: { x: 0, y: 0, width: 0, height: 0, windowWidth: 820, statusEnd },
  }));
  expect(screen.getAllByLabelText("Archived")).toHaveLength(1);
  await report(180);
  expect(screen.queryByRole("search")).toBeNull();
  expect(screen.getAllByLabelText("Archived")).toHaveLength(1);
  await fireEvent.press(screen.getByTestId("chat-c2"));
  await fireEvent.press(await screen.findByLabelText("Threads"));
  await fireEvent(await screen.findByLabelText("Include archived"), "valueChange", true);
  await fireEvent(await screen.findByTestId("thread-21"), "longPress", { nativeEvent: { pageY: 300 } });
  await item("Unarchive");
  await waitFor(() => expect(screen.queryByLabelText(/^Slow checkout, Archived/)).toBeNull());
  await fireEvent.press(screen.getByTestId("thread-21"));
  expect(await findBox("Reply in thread")).toBeTruthy();
});

test("ten visits return to the same Home with no chat behind it", async () => {
  await resize(820);
  const app = await renderRouter("./src/app");
  const home = await screen.findByTestId("home", undefined, { timeout: 4000 });
  const keys = () => app.getRouterState()!.routes[0].state!.routes.map((route) => route.key);
  const initial = keys();
  for (let i = 0; i < 10; i++) {
    await fireEvent.press(await screen.findByTestId("chat-c2"));
    await fireEvent.press(await screen.findByTestId("back"));
    expect(await screen.findByTestId("home") === home).toBe(true);
    expect(keys()).toEqual(initial);
    expect(testRouter.canGoBack()).toBe(false);
  }
});

test("a cold chat link has Home underneath before Back", async () => {
  await resize(820);
  const app = await renderRouter("./src/app", { initialUrl: "/chat/2" });
  await findBox("Message harbor", { timeout: 4000 });
  const routes = app.getRouterState()!.routes[0].state!.routes;
  expect(routes.map(({ name }) => name)).toEqual(["index", "chat/[id]"]);
  await fireEvent.press(screen.getByTestId("back"));
  await screen.findByTestId("home");
  expect(app.getRouterState()!.routes[0].state!.routes.map(({ key }) => key)).toEqual([routes[0].key]);
});

test.each([false, true])("Back interrupts an inline chat, reduced motion %s", async (reduced) => {
  const controls = jest.spyOn(layout, "statusControls").mockReturnValue({ top: 180, right: 4 });
  const preference = jest.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(reduced);
  const timing = jest.mocked(withTiming);
  const normal = timing.getMockImplementation()!;
  const viewing = jest.spyOn(session.hub, "setViewing");
  const rtl = I18nManager.isRTL;
  I18nManager.isRTL = true;
  timing.mockImplementation(() => 0.5 as never);
  try {
    await resize(820);
    await renderRouter("./src/app");
    const home = await screen.findByTestId("home");
    await fireEvent.press(await screen.findByTestId("chat-c2"));
    const messages = await screen.findByTestId("messages");
    expect(home.props.scrollsToTop).toBe(false);
    await fireEvent.press(screen.getByTestId("back"));
    expect(home.props.scrollsToTop).toBe(true);
    expect(timing).toHaveBeenLastCalledWith(0, expect.objectContaining({ duration: reduced ? 120 : 250 }), expect.any(Function));
    expect(screen.queryByTestId("messages")).toBeNull();
    expect(screen.getByTestId("home") === home).toBe(true);
    let page = messages.parent;
    while (page && !page.props.accessibilityElementsHidden) page = page.parent;
    expect(viewing).toHaveBeenLastCalledWith([]);
    expect(page?.props.pointerEvents).toBe("none");
    expect(StyleSheet.flatten(page?.props.style)).toMatchObject({
      opacity: reduced ? 0.5 : 1, transform: [{ translateX: reduced ? 0 : -410 }],
    });
    await fireEvent.press(screen.getByTestId("chat-c1"));
    await findBox("Message ledger");
    expect(timing).toHaveBeenLastCalledWith(1, expect.anything(), expect.any(Function));
    await resize(390);
    expect(getBox("Message ledger")).toBeTruthy();
  } finally {
    viewing.mockRestore();
    I18nManager.isRTL = rtl;
    timing.mockImplementation(normal);
    preference.mockRestore();
    controls.mockRestore();
  }
});
