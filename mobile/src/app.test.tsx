/** The whole app on a made-up server: connect, the list, a chat read live, a drop, the background, threads and buttons. */
import { noThreads, rankSidebarThreads } from "@axe-os/client-core";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react-native";
import { renderRouter } from "expo-router/testing-library";
import * as SecureStore from "expo-secure-store";
import Storage from "expo-sqlite/kv-store";
import { Alert, AppState, StyleSheet } from "react-native";
import { session } from "./session";
import { store } from "./store";
import { chat, FakeServer, message, NOW } from "./test/fake-server";
import { Writing } from "./writing";
import { findBox, getBox, queryBox, spoken } from "./test/box";

const { saved } = Storage as unknown as { saved: Map<string, string> };
const { kept } = SecureStore as unknown as { kept: Map<string, string> };

let server: FakeServer;
let appState: (s: "active" | "background") => void;

/** The app from its start: a fresh session, as after a launch. */
async function launch(saved = true) {
  if (saved) kept.set("axe.server", JSON.stringify({ url: server.origin, key: server.key }));
  jest.spyOn(AppState, "addEventListener").mockImplementation(((_: string, cb: typeof appState) => {
    const before = appState;
    appState = (s) => {
      before?.(s);
      cb(s);
    };
    return { remove() {} };
  }) as never);
  await renderRouter("./src/app");
}
const names = () => screen.getAllByTestId(/^chat-/).map((r) => r.props.accessibilityLabel);
const shown = async () => expect(await screen.findByTestId("chat-c1", undefined, { timeout: 4000 })).toBeTruthy();

beforeEach(() => {
  jest.useFakeTimers({ now: NOW, advanceTimers: true });
  kept.clear();
  saved.clear();
  appState = undefined as never;
  server = new FakeServer().install();
});
afterEach(async () => {
  await act(() => session.disconnect());
  jest.useRealTimers();
});

test("connects with an address and a key, and keeps them in SecureStore", async () => {
  await launch(false);
  await fireEvent.changeText(await screen.findByLabelText("Address"), "axe.example.com");
  await fireEvent.changeText(screen.getByLabelText("API key"), " key-1 ");
  await fireEvent.press(screen.getByRole("button", { name: "Connect" }));
  await shown();
  expect(JSON.parse(kept.get("axe.server")!)).toEqual({ url: "https://axe.example.com", key: "key-1" });
  expect(SecureStore.setItemAsync).toHaveBeenLastCalledWith("axe.server", expect.any(String), { keychainAccessible: 6 });
});

test("the key's field is empty before the screen goes, and full again when the phone cannot keep the key", async () => {
  await launch(false);
  await fireEvent.changeText(await screen.findByLabelText("Address"), "axe.example.com");
  await fireEvent.changeText(screen.getByLabelText("API key"), "key-1");
  let fail = (_: Error) => {};
  jest.mocked(SecureStore.setItemAsync).mockImplementationOnce(() => new Promise((_, no) => (fail = no)));
  await fireEvent.press(screen.getByRole("button", { name: "Connect" }));
  await waitFor(() => expect(screen.getByLabelText("API key").props.value).toBe(""));
  await act(async () => fail(new Error("locked")));
  expect(await screen.findByText("The key could not be saved on this phone. Try again.")).toBeTruthy();
  expect(screen.getByLabelText("API key").props.value).toBe("key-1");
});

test("a wrong key and an unreachable server say so and save nothing", async () => {
  await launch(false);
  await fireEvent.changeText(await screen.findByLabelText("Address"), "axe.example.com");
  await fireEvent.changeText(screen.getByLabelText("API key"), "wrong");
  await fireEvent.press(screen.getByRole("button", { name: "Connect" }));
  expect(await screen.findByText("The server rejected this API key.")).toBeTruthy();
  await fireEvent.changeText(screen.getByLabelText("Address"), "axe.example.com/chats");
  await fireEvent.press(screen.getByRole("button", { name: "Connect" }));
  expect(screen.getByText(/This is not a server address/)).toBeTruthy();
  await fireEvent.changeText(screen.getByLabelText("Address"), "axe.example.com");
  server.up = false;
  await fireEvent.press(screen.getByRole("button", { name: "Connect" }));
  expect(await screen.findByText(/Can't reach axe.example.com/)).toBeTruthy();
  expect(kept.size).toBe(0);
  expect(server.sockets).toHaveLength(0);
});

test("a local name without HTTPS asks first, once per address", async () => {
  server.origin = "http://axe.local:7878";
  await launch(false);
  await fireEvent.changeText(await screen.findByLabelText("Address"), "axe.local:7878");
  await fireEvent.changeText(screen.getByLabelText("API key"), "key-1");
  expect(screen.queryByText("This connection is not encrypted")).toBeNull();
  await fireEvent.press(screen.getByRole("button", { name: "Connect" }));
  expect(await screen.findByText("This connection is not encrypted")).toBeTruthy();
  expect(server.requests.every((r) => r.url.startsWith("https:"))).toBe(true);

  const allow = () => screen.getByLabelText("Allow this address without encryption", { exact: true });
  await fireEvent(allow(), "valueChange", true);
  await fireEvent.changeText(screen.getByLabelText("Address"), "http://other.local");
  expect(allow().props.value).toBe(false);
  await fireEvent.changeText(screen.getByLabelText("Address"), "http://axe.local:7878");
  expect(allow().props.value).toBe(false);
  await fireEvent(allow(), "valueChange", true);
  await fireEvent.press(screen.getByRole("button", { name: "Connect" }));
  await shown();
  expect(JSON.parse(kept.get("axe.server")!).url).toBe("http://axe.local:7878");
});

test("the list has Desktop's order and words", async () => {
  await launch();
  await shown();
  await waitFor(() => expect(names()).toHaveLength(5));
  expect(names()).toEqual([
    "ledger, Idle, 1 unread, 46m",
    "scout, Idle, 5m",
    "harbor, Working… · 2 threads, 17m",
    "front-desk, Start a chat, New",
    "harbor and scout, read-only, 36m",
  ]);
  expect(screen.getByText("LE")).toBeTruthy();
  expect(screen.getByText("FD")).toBeTruthy();
  await fireEvent.press(screen.getByLabelText("Show threads of harbor"));
  expect(await screen.findByLabelText("Slow checkout, Working, 6m")).toBeTruthy();
});

test("a chat opens, reads live and is marked read", async () => {
  await launch();
  await shown();
  await fireEvent.press(screen.getByTestId("chat-c1"));
  expect(await screen.findByText("318 bookings")).toBeTruthy();
  expect(screen.getByRole("link", { name: "the sheet" })).toBeTruthy();
  await act(async () => server.post(message(300, 1, "bot:ledger", "The January sheet is ready.")));
  expect(await screen.findByText("The January sheet is ready.")).toBeTruthy();
  await waitFor(() => expect(server.requests.filter((r) => r.url.endsWith("/api/chats/1/read")).at(-1)?.body).toContain("300"));
});

test("a thread shows its first message above the replies", async () => {
  await launch();
  await shown();
  await fireEvent.press(screen.getByTestId("chat-c2"));
  await fireEvent.press(await screen.findByText("1 reply"));
  expect(await screen.findByText("Is it safe?")).toBeTruthy();
  expect(screen.getAllByText("Slow checkout").length).toBeGreaterThan(0);
  expect(screen.getAllByText("Checkout is back to 0.3 s.").length).toBeGreaterThan(0);
});

test("a dropped socket reconnects from the last message, with nothing lost or doubled", async () => {
  await launch();
  await shown();
  await fireEvent.press(screen.getByTestId("chat-c1"));
  await screen.findByText("318 bookings");
  await act(async () => server.post(message(300, 1, "bot:ledger", "Before the drop.")));
  await act(async () => server.drop());
  server.messages.push(message(301, 1, "bot:ledger", "While away."));
  await act(async () => jest.advanceTimersByTime(1000));
  expect(await screen.findByText("While away.")).toBeTruthy();
  expect(screen.getAllByText("Before the drop.")).toHaveLength(1);
  expect(server.sockets.at(-1)!.url).toContain("after=300");
});

test("the background closes the socket; coming back catches up", async () => {
  await launch();
  await shown();
  await waitFor(() => expect(server.open).toHaveLength(1));
  await act(async () => appState("background"));
  expect(server.open).toHaveLength(0);
  await act(async () => jest.advanceTimersByTime(60_000));
  expect(server.open).toHaveLength(0);
  server.messages.push(message(400, 3, "bot:scout", "Sent them a note."));
  server.chats[2] = { ...server.chats[2], unread: 1 };
  await act(async () => appState("active"));
  await waitFor(() => expect(names()[0]).toMatch(/^scout, Idle, 1 unread/));
  expect(server.open).toHaveLength(1);
});

test("a revoked key signs out and never shows the chats", async () => {
  await launch();
  await shown();
  server.key = "key-2";
  await act(async () => server.drop());
  await act(async () => jest.advanceTimersByTime(1000));
  expect(await screen.findByText("You are signed out of axe.example.com")).toBeTruthy();
  await fireEvent.press(screen.getByRole("button", { name: "Sign in again" }));
  expect(screen.getByLabelText("Address").props.value).toBe("https://axe.example.com");
});

/** Opens ledger's chat. */
async function openLedger() {
  await launch();
  await shown();
  await fireEvent.press(screen.getByTestId("chat-c1"));
  await screen.findByText("318 bookings");
}
const box = () => getBox("Message ledger");
async function write(text: string) {
  await fireEvent.changeText(box(), text);
  await fireEvent.press(screen.getByRole("button", { name: "Send" }));
}
const pass = (ms: number) => act(async () => jest.advanceTimersByTime(ms));
const posted = () => server.messages.filter((m) => m.sender === "owner" && m.chat_id === 1).map((m) => m.text);

test("a message is written, sent and shown once", async () => {
  await openLedger();
  expect(screen.getByRole("button", { name: "Send" }).props.accessibilityState.disabled).toBe(true);
  await write("And January?");
  await pass(0);
  expect(await screen.findAllByText("And January?")).toHaveLength(1);
  expect(screen.queryByTestId("pending")).toBeNull();
  expect(box().props.value).toBe("");
  expect(posted()).toEqual(["How did December go?", "And January?"]);
});

test("a send whose answers are lost, then sent again, is there once", async () => {
  await openLedger();
  server.mute = true;
  server.sends = ["lose-answer", "lose-answer", "lose-answer"];
  await write("Send the sheet.");
  await pass(800);
  expect(screen.getByText("Sending…")).toBeTruthy();
  await pass(900);
  expect(await screen.findByText("Not sent: the server is unreachable")).toBeTruthy();
  await fireEvent.press(screen.getByRole("button", { name: "Retry" }));
  await pass(0);
  await waitFor(() => expect(screen.queryByTestId("pending")).toBeNull());
  expect(screen.getAllByText("Send the sheet.")).toHaveLength(1);
  expect(posted()).toEqual(["How did December go?", "Send the sheet."]);
});

test("a send whose answer is lost is sent once its message comes over the socket", async () => {
  await openLedger();
  server.sends = ["lose-answer"];
  await write("Send the sheet.");
  await pass(0);
  expect(await screen.findAllByText("Send the sheet.")).toHaveLength(1);
  expect(screen.queryByTestId("pending")).toBeNull();
  await pass(5000);
  expect(screen.getAllByText("Send the sheet.")).toHaveLength(1);
});

test("VoiceOver says the message box's name once, empty and filled", async () => {
  await openLedger();
  expect(spoken(box())).toBe("Message ledger");
  await fireEvent.changeText(box(), "Hello");
  expect(box().props.accessibilityLabel).toBe("Message ledger");
  expect(spoken(box())).toBe("Message ledger");
  await fireEvent.changeText(box(), "");
  await fireEvent.press(screen.getByTestId("thread-button"));
  expect(spoken(getBox(/^Message ledger/))).toBe("Message ledger, in a new thread Start a thread…");
});

test("a message that was refused goes back into the box, before what is there", async () => {
  await openLedger();
  server.sends = ["refuse"];
  await write("Too long.");
  expect(await screen.findByText("Not sent: text is over 32768 bytes")).toBeTruthy();
  await fireEvent.changeText(box(), "Next.");
  await fireEvent.press(screen.getByRole("button", { name: "Edit" }));
  expect(box().props.value).toBe("Too long.\nNext.");
  expect(screen.queryByTestId("pending")).toBeNull();
});

test("a draft and a message that was not sent are there after a restart", async () => {
  await openLedger();
  server.sends = ["lose", "lose", "lose"];
  await write("Not yet.");
  await pass(2000);
  await screen.findByText(/^Not sent/);
  await fireEvent.changeText(box(), "Half a thought");
  await act(async () => appState("background"));

  const place = () => ({ server: server.origin, principal: "owner" });
  const sent: string[][] = [];
  const none = async () => ({ ok: false, status: 0, error: "" }) as const;
  const again = new Writing(store, place, async (_, text, key) => (sent.push([text, key]), { ok: true, value: message(900, 1, "owner", text) }), none);
  expect(again.draft(1)).toBe("Half a thought");
  expect(again.draft(2)).toBe("");
  const [u] = again.unsentIn(1);
  expect(u).toMatchObject({ text: "Not yet.", state: "failed" });
  again.retry(1, u!.key);
  await act(async () => {});
  const keys = server.requests.filter((r) => r.method === "POST" && r.url.endsWith("/messages")).map((r) => (JSON.parse(r.body!) as { idempotency_key: string }).idempotency_key);
  expect(new Set(keys)).toEqual(new Set([u!.key]));
  expect(sent).toEqual([["Not yet.", u!.key]]);
  expect(again.unsentIn(1)).toEqual([]);

  await act(async () => appState("active"));
  await act(() => session.disconnect());
  expect(new Writing(store, place, none, none).draft(1)).toBe("");
});

test("the message box: not in a chat one only reads, and the list tells what was not sent", async () => {
  await openLedger();
  server.sends = ["lose", "lose", "lose"];
  await write("Not yet.");
  await pass(2000);
  await fireEvent.press(screen.getByRole("button", { name: "Back" }));
  expect(await screen.findByText("1 message not sent yet")).toBeTruthy();
  await fireEvent.press(screen.getByTestId("chat-c4"));
  expect(await screen.findByText("Read-only")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
});

test("a heading keeps its size and weight, and a marked quote is a callout", async () => {
  await openLedger();
  await act(async () => server.post(message(300, 1, "bot:ledger", "## Before\n\n> [!WARNING]\n> Stop at one second.")));
  const own = StyleSheet.flatten((await screen.findByText("Before")).props.style) ?? {};
  expect([own.fontSize, own.fontWeight]).toEqual([undefined, undefined]);
  expect(screen.getByRole("header", { name: "Before" })).toHaveStyle({ fontSize: 18, fontWeight: "600" });
  expect(screen.getByText("Warning")).toBeTruthy();
  expect(screen.getByText("Stop at one second.")).toBeTruthy();
});

test("close code 4000 reconnects at once and reloads the chat", async () => {
  await openLedger();
  await act(async () => server.post(message(300, 1, "bot:ledger", "Before.")));
  const reads = () => server.requests.filter((r) => r.method === "GET" && r.url.includes("/api/chats/1/messages")).length;
  const before = reads();
  server.messages = server.messages.map((m) => (m.id === 102 ? { ...m, text: "Edited while behind." } : m));
  server.messages.push(message(301, 1, "bot:ledger", "While behind."));
  await act(async () => server.drop(4000));
  await pass(0);
  expect(await screen.findByText("While behind.")).toBeTruthy();
  expect(await screen.findByText("Edited while behind.")).toBeTruthy();
  expect(screen.getAllByText("Before.")).toHaveLength(1);
  expect(reads()).toBe(before + 1);
  expect(server.open).toHaveLength(1);
});

test("a socket that is dead without closing is found out and replaced", async () => {
  await openLedger();
  await pass(16_000);
  expect(server.sockets).toHaveLength(1);
  server.mute = true;
  server.messages.push(message(300, 1, "bot:ledger", "After the change of network."));
  await pass(15_000);
  server.mute = false;
  await pass(3_000);
  await pass(1_000);
  expect(await screen.findByText("After the change of network.")).toBeTruthy();
  expect(server.sockets).toHaveLength(2);
  expect(server.open).toHaveLength(1);
});

/* ---- Threads, replies and buttons ---- */

const wrote = (path: RegExp) => server.requests.filter((r) => r.method === "POST" && path.test(r.url)).map((r) => JSON.parse(r.body!) as Record<string, unknown>);
const hold = (id: number) => fireEvent(screen.getByTestId(`message-${id}`), "longPress", { nativeEvent: { pageY: 300 } });
const menu = () => screen.getAllByRole("menuitem").map((i) => i.props.accessibilityLabel as string);
const pick = async (name: string) => fireEvent.press(await screen.findByRole("menuitem", { name }));

/** The list keeps a chat open across starts. */
async function expand() {
  const closed = screen.queryByLabelText("Show threads of harbor");
  if (closed) await fireEvent.press(closed);
}

async function openHarbor() {
  await launch();
  await shown();
  await fireEvent.press(screen.getByTestId("chat-c2"));
  await screen.findByText("Checkout is back to 0.3 s.");
}

/** harbor asks, with two buttons. */
async function openAsk() {
  server.messages.push(message(220, 2, "bot:harbor", "May I ship it?", { flags: { buttons: [["Ship it", "ship"], ["Not now", "wait"]] } as never }));
  await openHarbor();
}
const button = (name: string) => screen.getByRole("button", { name });
const stateOf = (name: string) => button(name).props.accessibilityState as { disabled: boolean; selected: boolean; busy: boolean };
const presses = () => server.messages.filter((m) => m.kind === "button");

test("a press shows on its button, and is made once", async () => {
  await openAsk();
  expect(stateOf("Ship it")).toEqual({ disabled: false, selected: false, busy: false });
  await fireEvent.press(button("Ship it"));
  await waitFor(() => expect(stateOf("Ship it")).toEqual({ disabled: true, selected: true, busy: false }));
  expect(stateOf("Not now")).toMatchObject({ disabled: true, selected: false });
  await fireEvent.press(button("Not now"));
  expect(presses()).toHaveLength(1);
});

test("a press whose answer is lost and is tried again counts once, whichever button is tried", async () => {
  await openAsk();
  server.mute = true;
  server.presses = ["lose-answer", "lose-answer", "lose-answer"];
  await fireEvent.press(button("Ship it"));
  expect(stateOf("Ship it")).toMatchObject({ disabled: true, busy: true });
  await pass(2000);
  expect(await screen.findByText("the server is unreachable")).toBeTruthy();
  expect(stateOf("Ship it")).toMatchObject({ disabled: false, selected: false });
  await fireEvent.press(button("Not now"));
  await waitFor(() => expect(stateOf("Ship it")).toMatchObject({ disabled: true, selected: true }));
  expect(stateOf("Not now")).toMatchObject({ disabled: true, selected: false });
  expect(presses().map((m) => m.text)).toEqual(["ship"]);
  expect(new Set(wrote(/\/press$/).map((b) => b.idempotency_key)).size).toBe(1);
});

test("a press that is refused says so, and can be tried again", async () => {
  await openAsk();
  server.presses = ["refuse"];
  await fireEvent.press(button("Ship it"));
  expect(await screen.findByText(/has no button/)).toBeTruthy();
  await fireEvent.press(button("Ship it"));
  await waitFor(() => expect(stateOf("Ship it").selected).toBe(true));
  expect(screen.queryByText(/has no button/)).toBeNull();
});

test("a press made on another device shows here live; new buttons can be pressed again", async () => {
  await openAsk();
  await act(async () => void server.press(220, "wait"));
  await waitFor(() => expect(stateOf("Not now")).toMatchObject({ disabled: true, selected: true }));
  expect(stateOf("Ship it")).toMatchObject({ disabled: true, selected: false });
  await act(async () => void server.change(220, { flags: { buttons: [["Ship now", "now"]] } as never }));
  await waitFor(() => expect(stateOf("Ship now")).toMatchObject({ disabled: false }));
});

test("in a chat one only reads, buttons are off and a message can only be copied", async () => {
  server.messages.push(message(401, 4, "bot:scout", "Shall I?", { flags: { buttons: [["Yes", "yes"]], reactions: { owner: "👍" } } as never }));
  await launch();
  await shown();
  await fireEvent.press(screen.getByTestId("chat-c4"));
  await screen.findByText("Shall I?");
  expect(stateOf("Yes").disabled).toBe(true);
  expect(button("👍 1").props.accessibilityState.disabled).toBe(true);
  await hold(401);
  expect(menu()).toEqual(["Copy text"]);
  expect(screen.queryByLabelText("React 👀")).toBeNull();
});

test("a reply shows its quote above the box, and keeps it through a failure and a retry", async () => {
  await openLedger();
  await hold(102);
  expect(menu()).toEqual(["Reply", "Reply in thread", "Copy text"]);
  await pick("Reply");
  expect(await screen.findByLabelText(/^Replying to ledger: December/)).toBeTruthy();
  server.sends = ["lose", "lose", "lose"];
  await write("Thanks!");
  expect(screen.queryByTestId("chip")).toBeNull();
  await pass(2000);
  await screen.findByText(/^Not sent/);
  const quote = () => screen.getByTestId("quote").props.accessibilityLabel as string;
  expect(quote()).toMatch(/^Reply to ledger: December/);
  await fireEvent.press(screen.getByRole("button", { name: "Edit" }));
  expect(screen.getByTestId("chip")).toBeTruthy();
  await fireEvent.press(button("Send"));
  await waitFor(() => expect(server.messages.at(-1)).toMatchObject({ text: "Thanks!", reply_to: 102 }));
  await waitFor(() => expect(screen.queryByTestId("pending")).toBeNull());
  expect(quote()).toMatch(/^Reply to ledger: December/);
  expect(new Set(wrote(/\/chats\/1\/messages$/).map((b) => `${String(b.idempotency_key)} ${String(b.reply_to)}`)).size).toBe(1);
});

test("a reply can be called off", async () => {
  await openLedger();
  await hold(101);
  await pick("Reply");
  expect(await screen.findByLabelText(/^Replying to yourself/)).toBeTruthy();
  await fireEvent.press(button("Cancel reply"));
  await write("Never mind.");
  await waitFor(() => expect(server.messages.at(-1)).toMatchObject({ text: "Never mind.", reply_to: null }));
});

test("one's own message: react, edit and delete, with Desktop's words", async () => {
  const ask = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  await openLedger();
  await hold(101);
  expect(menu()).toEqual(["Reply", "Reply in thread", "Copy text", "Edit", "Delete…"]);
  await fireEvent.press(screen.getByLabelText("React 👀"));
  expect(await screen.findByRole("button", { name: "👀 1" })).toBeTruthy();
  await fireEvent.press(button("👀 1"));
  await waitFor(() => expect(screen.queryByRole("button", { name: "👀 1" })).toBeNull());

  await fireEvent.changeText(box(), "A draft");
  await hold(101);
  await pick("Edit");
  const edit = await findBox("Edit message");
  expect(edit.props.value).toBe("How did December go?");
  await fireEvent.changeText(edit, "How did the year go?");
  await fireEvent.press(button("Save"));
  expect(await screen.findByText("How did the year go?")).toBeTruthy();
  expect(box().props.value).toBe("A draft");

  await hold(101);
  await pick("Delete…");
  expect(ask.mock.calls[0]!.slice(0, 2)).toEqual(["Delete this message?", "It is replaced by “Message deleted” for everyone in the chat."]);
  await act(async () => ask.mock.calls[0]![2]!.find((b) => b.text === "Delete")!.onPress!());
  expect(await screen.findByText("Message deleted")).toBeTruthy();
});

test("a thread starts from a message with its first reply, and keeps the text when it cannot", async () => {
  await openLedger();
  await hold(102);
  await pick("Reply in thread");
  expect(await screen.findByText("No replies yet")).toBeTruthy();
  const reply = () => getBox("Reply in thread");
  expect(wrote(/\/thread$/)).toHaveLength(0);
  server.up = false;
  await fireEvent.changeText(reply(), "And the refunds?");
  await fireEvent.press(button("Send"));
  expect(await screen.findByText("the server is unreachable")).toBeTruthy();
  expect(reply().props.value).toBe("And the refunds?");
  server.up = true;
  await fireEvent.press(button("Send"));
  await waitFor(() => expect(server.messages.at(-1)).toMatchObject({ chat_id: 50, text: "And the refunds?" }));
  expect(await screen.findByText("1 reply")).toBeTruthy();
  expect(reply().props.value).toBe("");
});

test("the title opens the chat's threads and runs; a thread can be archived there", async () => {
  await openHarbor();
  await fireEvent.press(button("harbor, 2 threads"));
  expect(await screen.findByText("All 2 threads · Filter…")).toBeTruthy();
  await pick("Runs");
  expect(await screen.findByLabelText(/^Slow checkout, Running · 6m 00s, Reading the slow query log, 6m$/)).toBeTruthy();
  expect(screen.getByLabelText(/^harbor, Done · 2m 00s, 20m$/)).toBeTruthy();
  expect(screen.getByLabelText(/^Background, Failed/)).toBeTruthy();
  await fireEvent.press(button("Back"));

  await fireEvent.press(await screen.findByRole("button", { name: "harbor, 2 threads" }));
  await fireEvent.press(await screen.findByTestId("thread-21"));
  expect(await screen.findByText("Is it safe?")).toBeTruthy();
  await fireEvent.press(button("Slow checkout, harbor"));
  await pick("Archive");
  expect(await screen.findByText("This thread is archived and cannot receive messages.")).toBeTruthy();
  expect(server.chats.find((c) => c.id === 21)!.archived_at).toBeTruthy();
});

test("a thread's first message leads back to its place in the chat, and its press shows there", async () => {
  server.messages[2] = { ...server.messages[2]!, flags: { buttons: [["Ship it", "ship"], ["Not now", "wait"]] } as never };
  await openHarbor();
  await act(async () => void server.press(201, "ship"));
  await fireEvent.press(await screen.findByText("1 reply"));
  await screen.findByText("Is it safe?");
  await waitFor(() => expect(screen.getAllByRole("button", { name: "Ship it" }).at(-1)!.props.accessibilityState).toMatchObject({ disabled: true, selected: true }));
  await fireEvent(screen.getAllByTestId("message-201").at(-1)!, "longPress", { nativeEvent: { pageY: 300 } });
  expect(menu()).toEqual(["Show in chat", "Copy text"]);
  await pick("Show in chat");
  await waitFor(() => expect(screen.queryByText("Is it safe?")).toBeNull());
  expect(getBox("Message harbor")).toBeTruthy();
  // Back leads to the list, not to the same chat again.
  await fireEvent.press(button("Back"));
  await waitFor(() => expect(queryBox("Message harbor")).toBeNull());
  expect(screen.getByText("Bots")).toBeTruthy();
});

test("all threads: the filter, the archived ones and the order are Desktop's", async () => {
  const thread = (id: number, title: string, ago: number, archived = false) =>
    chat(id, ["harbor"], ago, { kind: "thread", title, parent_chat_id: 2, root_message_id: 1000 + id, last_message: 1, ...(archived ? { archived_at: new Date(NOW).toISOString() } : {}) });
  server.chats.push(thread(22, "Calendar sync bug", 60), thread(23, "Checkout copy", 1, true), thread(24, "Old checkout test", 5000));
  server.chats[4] = { ...server.chats[4]!, last_message: 210 };
  for (const id of [22, 23, 24]) server.messages.unshift(message(id, id, "bot:harbor", "Done."));
  await launch();
  await shown();
  await expand();
  await fireEvent.press(await screen.findByTestId("all-threads"));
  // VoiceOver reads the placeholder of an empty box: that is its name then.
  const field = await findBox("Filter harbor threads…");
  // Desktop's page, for the same threads.
  const desktop = (query: string, includeArchived: boolean) => rankSidebarThreads(server.chats.filter((c) => c.parent_chat_id === 2), 2, { query, includeArchived }).map((t) => t.id);
  const rows = () => within(screen.getByTestId("threads")).getAllByTestId(/^thread-/).map((r) => Number((r.props.testID as string).slice(7)));
  const like = async (query: string, archived: boolean) => {
    await pass(300);
    await waitFor(() => expect(rows()).toEqual(desktop(query, archived)));
  };
  await like("", false);
  expect(rows()).toEqual([21, 22, 24]);
  await fireEvent(screen.getByLabelText("Include archived"), "valueChange", true);
  await like("", true);
  expect(screen.getByLabelText(/^Checkout copy, Archived/)).toBeTruthy();
  await fireEvent.changeText(field, "checkout");
  await like("checkout", true);
  expect(rows()).toEqual([23, 21, 24]);
  await fireEvent(screen.getByLabelText("Include archived"), "valueChange", false);
  await like("checkout", false);
  await fireEvent.changeText(field, "nothing");
  await pass(300);
  expect(await screen.findByText(noThreads("nothing"))).toBeTruthy();
});

test("a held thread in the chat list is archived; a failure says so", async () => {
  await launch();
  await shown();
  await expand();
  const row = await screen.findByTestId("thread-21");
  server.up = false;
  await fireEvent(row, "longPress", { nativeEvent: { pageY: 300 } });
  await pick("Archive");
  expect(await screen.findByText("the server is unreachable")).toBeTruthy();
  server.up = true;
  await fireEvent(screen.getByTestId("thread-21"), "longPress", { nativeEvent: { pageY: 300 } });
  await pick("Archive");
  await waitFor(() => expect(screen.queryByTestId("thread-21")).toBeNull());
});
