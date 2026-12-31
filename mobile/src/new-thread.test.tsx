/** A thread started from the message box: the button, the typed command, what happens when it cannot start, and where there is none. */
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react-native";
import { renderRouter } from "expo-router/testing-library";
import * as SecureStore from "expo-secure-store";
import Storage from "expo-sqlite/kv-store";
import * as ReactNative from "react-native";
import { session } from "./session";
import { store } from "./store";
import { FakeServer, NOW } from "./test/fake-server";
import { Writing } from "./writing";
import { findBox, getBox, queryBox } from "./test/box";

const { saved } = Storage as unknown as { saved: Map<string, string> };
const { kept } = SecureStore as unknown as { kept: Map<string, string> };

let server: FakeServer;
let minute = 0;

beforeEach(() => {
  jest.useFakeTimers({ now: NOW + 60_000 * minute++, advanceTimers: true });
  kept.clear();
  saved.clear();
  server = new FakeServer().install();
  kept.set("axe.server", JSON.stringify({ url: server.origin, key: server.key }));
});
afterEach(async () => {
  await act(() => session.disconnect());
  jest.restoreAllMocks();
  jest.useRealTimers();
});

async function open(id = "chat-c1", there = "318 bookings") {
  await renderRouter("./src/app");
  await fireEvent.press(await screen.findByTestId(id, undefined, { timeout: 4000 }));
  await screen.findByText(there);
}
const box = () => getBox(/^Message ledger/);
const type = (text: string) => fireEvent.changeText(box(), text);
const press = (name: string) => fireEvent.press(screen.getByRole("button", { name }));
const toggle = () => screen.getByRole("button", { name: "New thread" });
const isOn = () => toggle().props.accessibilityState.selected as boolean;
const pass = (ms: number) => act(async () => jest.advanceTimersByTime(ms));
const starts = () => server.requests.filter((r) => r.url.endsWith("/threads") && r.method === "POST").map((r) => JSON.parse(r.body!) as { text: string; idempotency_key: string; reply_to?: number });
const threads = () => server.chats.filter((c) => c.parent_chat_id === 1);
/** The new thread is on the screen, with `text` as its first message. */
async function opened(text: string) {
  expect(await findBox("Reply in thread")).toBeTruthy();
  expect(within(screen.getByTestId("messages")).getByText(text)).toBeTruthy();
  expect(screen.getByText("No replies yet")).toBeTruthy();
}

test("the button turns it on and off, and what is written stays", async () => {
  await open();
  expect(isOn()).toBe(false);
  expect(box().props.placeholder).toBe("Message ledger");
  await type("Plan January");
  await fireEvent.press(toggle());
  expect(isOn()).toBe(true);
  expect(screen.getByTestId("thread-chip")).toHaveTextContent("New thread");
  expect(box().props).toMatchObject({ value: "Plan January", placeholder: "Start a thread…", accessibilityLabel: "Message ledger, in a new thread" });
  await fireEvent.press(toggle());
  expect(isOn()).toBe(false);
  expect(screen.queryByTestId("thread-chip")).toBeNull();
  await fireEvent.press(toggle());
  await press("Cancel new thread");
  expect(isOn()).toBe(false);
  expect(box().props).toMatchObject({ value: "Plan January", placeholder: "Message ledger" });
  await press("Send");
  await waitFor(() => expect(server.messages.at(-1)).toMatchObject({ chat_id: 1, text: "Plan January" }));
  expect(threads()).toHaveLength(0);
});

test("Send starts one thread and opens it; Back returns to the chat, its box empty and back to normal", async () => {
  await open();
  await fireEvent.press(toggle());
  expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
  await type("Plan January");
  await press("Send");
  await opened("Plan January");
  expect(starts()).toHaveLength(1);
  expect(server.requests.filter((r) => r.method === "POST" && r.url.endsWith("/messages"))).toHaveLength(0);
  expect(threads()).toHaveLength(1);
  expect(screen.queryByTestId("thread-button")).toBeNull();
  await press("Back");
  await screen.findByText("318 bookings");
  expect(box().props.value).toBe("");
  expect(isOn()).toBe(false);
  expect(screen.queryByTestId("thread-chip")).toBeNull();
  expect(screen.getAllByText("Plan January")).toHaveLength(1);
});

test("a second tap while it starts sends nothing more, and nothing can be switched", async () => {
  await open();
  await fireEvent.press(toggle());
  await type("Plan January");
  let go = () => {};
  server.wait = (url) => (url.endsWith("/threads") ? new Promise<void>((done) => (go = done)) : undefined);
  await press("Send");
  await waitFor(() => expect(starts()).toHaveLength(1));
  expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
  expect(toggle()).toBeDisabled();
  expect(screen.getByRole("button", { name: "Cancel new thread" })).toBeDisabled();
  await type("Plan January and February");
  await act(async () => go());
  await opened("Plan January");
  await press("Back");
  await screen.findByText("318 bookings");
  expect(box().props.value).toBe("and February");
});

test("lost answers keep the text and the mode; sending again finds the same thread", async () => {
  await open();
  await fireEvent.press(toggle());
  await type("Plan January");
  server.starts = ["lose-answer", "lose", "lose"];
  await press("Send");
  await pass(2000);
  expect(await screen.findByText("Thread not started: the server is unreachable")).toBeTruthy();
  expect(box().props.value).toBe("Plan January");
  expect(isOn()).toBe(true);
  await press("Send");
  await opened("Plan January");
  expect(threads()).toHaveLength(1);
  expect(server.messages.filter((m) => m.text === "Plan January")).toHaveLength(1);
  expect(new Set(starts().map((s) => s.idempotency_key)).size).toBe(1);
});

test("a refusal says why; the same text as a plain message has a key of its own", async () => {
  await open();
  await fireEvent.press(toggle());
  await type("Plan January");
  server.starts = ["refuse"];
  await press("Send");
  expect(await screen.findByText("Only members can start a thread here")).toBeTruthy();
  expect(box().props.value).toBe("Plan January");
  await fireEvent.press(toggle());
  expect(screen.queryByText("Only members can start a thread here")).toBeNull();
  await press("Send");
  await waitFor(() => expect(server.messages.at(-1)).toMatchObject({ chat_id: 1, text: "Plan January" }));
  expect((server.messages.at(-1)!.flags as { idempotency_key: string }).idempotency_key).not.toBe(starts()[0].idempotency_key);
});

test("the text, the mode and the key are there after a restart", async () => {
  await open();
  await fireEvent.press(toggle());
  await type("Plan January");
  server.starts = ["lose-answer", "lose", "lose"];
  await press("Send");
  await pass(2000);
  await screen.findByText(/^Thread not started/);
  const keys: string[] = [];
  const later = new Writing(
    store,
    () => ({ server: server.origin, principal: "owner" }),
    async () => ({ ok: false, status: 0, error: "" }),
    async (_, __, key) => (keys.push(key), { ok: false, status: 0, error: "" }),
  );
  expect(later.draft(1)).toBe("Plan January");
  expect(later.threadIn(1)).toBe(true);
  await later.startThread(1);
  expect(keys).toEqual([starts()[0].idempotency_key]);
  later.forget(server.origin);
  expect(later.threadIn(1)).toBe(false);
});

test("the typed command does the same as the button, and goes away", async () => {
  await open();
  await type("/thread");
  expect(isOn()).toBe(false);
  await type("/thread ");
  expect(isOn()).toBe(true);
  expect(box().props.value).toBe("");
  await type("Plan January");
  await press("Send");
  await opened("Plan January");
  expect(starts().map((s) => s.text)).toEqual(["Plan January"]);
});

test("the command alone, sent, waits for a message; other words with a slash are text", async () => {
  await open();
  await type("/thread");
  await press("Send");
  expect(isOn()).toBe(true);
  expect(box().props.value).toBe("");
  expect(server.requests.filter((r) => r.method === "POST" && /\/(messages|threads)$/.test(r.url))).toHaveLength(0);
  await fireEvent.press(toggle());
  await type("/threads are good");
  expect(isOn()).toBe(false);
  expect(box().props.value).toBe("/threads are good");
});

test("a reply keeps its quote and goes along", async () => {
  await open();
  await fireEvent(screen.getByTestId("message-102"), "longPress", { nativeEvent: { pageY: 300 } });
  await fireEvent.press(await screen.findByRole("menuitem", { name: "Reply" }));
  await screen.findByLabelText(/^Replying to ledger/);
  await fireEvent.press(toggle());
  expect(screen.getByLabelText(/^Replying to ledger/)).toBeTruthy();
  expect(screen.getByTestId("thread-chip")).toBeTruthy();
  await type("Look into this");
  await press("Send");
  await opened("Look into this");
  expect(starts()).toEqual([expect.objectContaining({ text: "Look into this", reply_to: 102 })]);
  await press("Back");
  await screen.findByText("318 bookings");
  expect(screen.queryByTestId("chip")).toBeNull();
});

test("who went elsewhere before the thread is there stays there", async () => {
  await open();
  await fireEvent.press(toggle());
  await type("Plan January");
  let go = () => {};
  server.wait = (url) => (url.endsWith("/threads") ? new Promise<void>((done) => (go = done)) : undefined);
  await press("Send");
  await waitFor(() => expect(starts()).toHaveLength(1));
  await press("Back");
  await screen.findByTestId("home");
  await act(async () => go());
  await waitFor(() => expect(session.writing.draft(1)).toBe(""));
  expect(queryBox("Reply in thread")).toBeNull();
  expect(session.writing.threadIn(1)).toBe(false);
});

test("no button in a thread, where the command is only text", async () => {
  await open("chat-c2", "Checkout is back to 0.3 s.");
  expect(screen.getByTestId("thread-button")).toBeTruthy();
  await fireEvent.press(screen.getByRole("button", { name: /^1 reply/ }));
  const reply = await findBox("Reply in thread");
  expect(screen.queryByTestId("thread-button")).toBeNull();
  await fireEvent.changeText(reply, "/thread one");
  expect(getBox("Reply in thread").props.value).toBe("/thread one");
});

test("no button in a chat one only reads, nor with a bot that has no chat", async () => {
  await renderRouter("./src/app");
  await fireEvent.press(await screen.findByTestId("chat-c4", undefined, { timeout: 4000 }));
  await screen.findByText("No messages yet");
  expect(screen.queryByTestId("thread-button")).toBeNull();
  await press("Back");
  await fireEvent.press(await screen.findByTestId("chat-bfront-desk"));
  await fireEvent.changeText(await findBox("Message front-desk"), "/thread one");
  expect(screen.queryByTestId("thread-button")).toBeNull();
  expect(getBox("Message front-desk").props.value).toBe("/thread one");
});

test("a server without threads offers none", async () => {
  const greeting = server.greeting.bind(server);
  server.greeting = (url) => greeting(url).map((f) => ((f as { type: string }).type === "hello" ? { ...(f as object), capabilities: ["chat_ws_user"] } : f));
  await open();
  expect(screen.queryByTestId("thread-button")).toBeNull();
});

test("at the largest text the buttons stand under the text", async () => {
  jest.spyOn(ReactNative, "useWindowDimensions").mockReturnValue({ width: 390, height: 844, scale: 3, fontScale: 3.1 });
  await open();
  const line = () => within(screen.getByTestId("box-buttons"));
  expect(line().getByRole("button", { name: "New thread" })).toBeTruthy();
  const box = getBox("Message ledger");
  for (let up = box.parent; up; up = up.parent) expect(up.props.testID).not.toBe("box-buttons");
});

test.each([1, 3.1])("the status line at text size %s: its name only where there is room, and always for a screen reader", async (fontScale) => {
  const { window, screen: whole } = { window: ReactNative.Dimensions.get("window"), screen: ReactNative.Dimensions.get("screen") };
  ReactNative.Dimensions.set({ window: { ...window, fontScale }, screen: { ...whole, fontScale } });
  await open();
  const line = within(screen.getByLabelText(/^ledger \w+/));
  expect(line.queryAllByText("ledger")).toHaveLength(fontScale === 1 ? 1 : 0);
  await act(async () => ReactNative.Dimensions.set({ window, screen: whole }));
});
