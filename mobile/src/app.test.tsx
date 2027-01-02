/** The whole app on a server the shared models play: connect, the list, a chat read live, a drop, the background, threads and buttons. */
import { noThreads, rankSidebarThreads } from "@axe-os/client-core";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react-native";
import { renderRouter } from "expo-router/testing-library";
import * as Clipboard from "expo-clipboard";
import * as SecureStore from "expo-secure-store";
import Storage from "expo-sqlite/kv-store";
import { Alert, AppState, StyleSheet } from "react-native";
import { redirectSystemPath } from "./app/+native-intent";
import { session } from "./session";
import { NOW, Server } from "./test/server";
import { findBox, getBox, queryBox, spoken } from "./test/box";

const { saved } = Storage as unknown as { saved: Map<string, string> };
const { kept } = SecureStore as unknown as { kept: Map<string, string> };

let server: Server;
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
const shown = async () => {
  await fireEvent.press(await screen.findByTestId("tab-bots", undefined, { timeout: 4000 }));
  expect(await screen.findByTestId("chat-c1", undefined, { timeout: 4000 })).toBeTruthy();
};

beforeEach(() => {
  jest.useFakeTimers({ now: NOW, advanceTimers: true });
  kept.clear();
  saved.clear();
  appState = undefined as never;
  server = new Server().install();
});
afterEach(async () => {
  await act(() => session.disconnect());
  jest.useRealTimers();
});

const pair = `axe_p_${"a".repeat(43)}`;
const link = `axe-desktop://connect?server=axe.example.com&pair=${pair}`;
const paste = async (text: string) => {
  jest.mocked(Clipboard.getStringAsync).mockResolvedValueOnce(text);
  await fireEvent.press(await screen.findByRole("button", { name: "Paste pairing link" }));
};

test("pasting a link asks before any request, then trades the code once and saves only the key", async () => {
  await launch(false);
  await paste(link);
  expect(await screen.findByText("axe.example.com")).toBeTruthy();
  expect(screen.queryByText(/axe_p_/)).toBeNull();
  expect(server.requests).toEqual([]);
  await fireEvent.press(screen.getByRole("button", { name: "Connect" }));
  await shown();
  expect(server.requests[0].url).toBe("https://axe.example.com/healthz");
  const posts = server.requests.filter((r) => r.url.endsWith("/pairing/redeem"));
  expect(posts).toHaveLength(1);
  expect(posts[0].method).toBe("POST");
  expect(posts[0].headers.authorization).toBeUndefined();
  expect(JSON.parse(posts[0].body!)).toEqual({ code: pair, label: "Axe on phone" });
  expect(JSON.parse(kept.get("axe.server")!)).toEqual({ url: server.origin, key: server.key });
  expect(JSON.stringify([...saved])).not.toContain(pair);
});

test("a link pasted in the key box is never sent as a key to the typed host", async () => {
  await launch(false);
  await fireEvent.changeText(await screen.findByLabelText("Address"), "other.example.com");
  await fireEvent.changeText(screen.getByLabelText("API key"), link);
  expect(screen.getByText("axe.example.com")).toBeTruthy();
  await fireEvent.press(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.getByLabelText("API key").props.value).toBe("");
  expect(server.requests).toEqual([]);
});

test("an opened link at launch or while running stays out of navigation, and Cancel sends nothing", async () => {
  expect(redirectSystemPath({ path: link, initial: true })).toBe("/");
  await launch(false);
  expect(await screen.findByText("axe.example.com")).toBeTruthy();
  await act(async () => {
    expect(redirectSystemPath({ path: link.replace("axe.example.com", "other.local"), initial: false })).toBeNull();
  });
  expect(screen.getByText("axe.example.com")).toBeTruthy();
  await fireEvent.press(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.getByLabelText("Address").props.value).toBe("");
  await act(async () => {
    redirectSystemPath({ path: link.replace("axe-desktop:", "axe-desktop-edge:"), initial: false });
  });
  expect(await screen.findByText("axe.example.com")).toBeTruthy();
  await fireEvent.press(screen.getByRole("button", { name: "Cancel" }));
  expect(server.requests).toEqual([]);
  expect(kept.size).toBe(0);
});

test("opening a link over a chat leaves the saved connection alone", async () => {
  const ask = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  const path = link.replace("axe.example.com", "other.example.com");
  await openLedger();
  await act(async () => {
    redirectSystemPath({ path, initial: false });
  });
  expect(ask).toHaveBeenCalledWith("Already connected", expect.stringContaining("other.example.com"));
  expect(screen.getByText("318 bookings")).toBeTruthy();
  expect(JSON.stringify(ask.mock.calls)).not.toContain(pair);
  expect(server.requests.some((r) => r.url.includes("other.example.com"))).toBe(false);
  expect(JSON.parse(kept.get("axe.server")!)).toEqual({ url: server.origin, key: server.key });
  ask.mockRestore();
});

test("a link cannot allow plain HTTP, even when it names a local server", async () => {
  server.origin = "http://axe.local:7878";
  await launch(false);
  await paste(link.replace("axe.example.com", "axe.local%3A7878"));
  await fireEvent.press(screen.getByRole("button", { name: "Connect" }));
  expect(await screen.findByText("This connection is not encrypted")).toBeTruthy();
  expect(server.requests.map((r) => r.url)).toEqual(["https://axe.local:7878/healthz"]);
  await fireEvent(screen.getByTestId("allow-http"), "valueChange", true);
  await fireEvent.press(screen.getByRole("button", { name: "Connect" }));
  await shown();
  expect(server.requests.filter((r) => r.body?.includes(pair)).map((r) => r.url)).toEqual([server.origin + "/api/tokens/pairing/redeem"]);
});

test("a bad link, a node join code and an ambiguous address never reach the server", async () => {
  await launch(false);
  for (const bad of [link + "x", link.replace(`pair=${pair}`, "code=ABCD"), link.replace("axe.example.com", "010.0.0.1"), link.replace("axe.example.com", "host/path")]) {
    await paste(bad);
    expect(await screen.findByText(/This is not a pairing link/)).toBeTruthy();
  }
  expect(server.requests).toEqual([]);
});

test("a spent link is forgotten, and the key is never put in a field even if saving fails", async () => {
  await launch(false);
  jest.mocked(SecureStore.setItemAsync).mockRejectedValueOnce(new Error("locked"));
  await paste(link);
  await fireEvent.press(screen.getByRole("button", { name: "Connect" }));
  expect(await screen.findByText(/could not be saved/)).toBeTruthy();
  expect(screen.getByLabelText("API key").props.value).toBe("");
  await paste(link);
  await fireEvent.press(screen.getByRole("button", { name: "Connect" }));
  expect(await screen.findByText(/expired or was already used/)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Connect" })).toBeDisabled();
  expect(kept.size).toBe(0);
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
  await act(async () => server.post("bot:ledger", 1, "The January sheet is ready."));
  expect(await screen.findByText("The January sheet is ready.")).toBeTruthy();
  await waitFor(() => expect(server.requests.filter((r) => r.url.endsWith("/api/chats/1/read")).at(-1)?.body).toContain(String(server.messages(1).at(-1)!.id)));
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
const SEND = /POST .*\/messages$/;
const pass = (ms: number) => act(async () => jest.advanceTimersByTime(ms));
const posted = () => server.messages().filter((m) => m.sender === "owner" && m.chat_id === 1).map((m) => m.text);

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

test("the keyboard sends the whole draft once and leaves the next one alone while Send is off", async () => {
  await openLedger();
  await fireEvent.changeText(box(), "  ");
  await fireEvent(box(), "sendCommand");
  expect(box().props.value).toBe("  ");
  let done = () => {};
  server.wait = (url) => (url.endsWith("/messages") ? new Promise<void>((go) => (done = go)) : undefined);
  await fireEvent.changeText(box(), "January\nFebruary");
  await fireEvent(box(), "sendCommand");
  expect(box().props.value).toBe("");
  await fireEvent.changeText(box(), "March");
  expect(button("Send")).toBeDisabled();
  await fireEvent(box(), "sendCommand");
  expect(box().props.value).toBe("March");
  await act(async () => done());
  await waitFor(() => expect(posted()).toEqual(["How did December go?", "January\nFebruary"]));
});

test("the keyboard saves an edit and leaves the draft underneath it", async () => {
  await openLedger();
  await fireEvent.changeText(box(), "A draft");
  await hold(101);
  await pick("Edit");
  const edit = await findBox("Edit message");
  await fireEvent.changeText(edit, "How did the year go?");
  await fireEvent(edit, "sendCommand");
  expect(await screen.findByText("How did the year go?")).toBeTruthy();
  expect(box().props.value).toBe("A draft");
});

test("a send whose answers are lost, then sent again, is there once", async () => {
  await openLedger();
  server.mute = true;
  server.fail(SEND, "lose-answer", "lose-answer", "lose-answer");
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

test("a message that was there after all is not listed as not sent once its chat is read again", async () => {
  await openLedger();
  server.mute = true;
  server.fail(SEND, "lose-answer", "lose-answer", "lose-answer");
  await write("Send the sheet.");
  await pass(2000);
  await screen.findByText(/^Not sent/);
  expect(session.writing.unsentIn(1)).toHaveLength(1);
  await act(async () => session.hub.applyEvent({ type: "resync" }));
  await waitFor(() => expect(screen.queryByTestId("pending")).toBeNull());
  expect(screen.getAllByText("Send the sheet.")).toHaveLength(1);
  expect(session.writing.unsentIn(1)).toEqual([]);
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
  server.fail(SEND, { status: 400, error: "text is over 32768 bytes" });
  await write("Too long.");
  expect(await screen.findByText("Not sent: text is over 32768 bytes")).toBeTruthy();
  await fireEvent.changeText(box(), "Next.");
  await fireEvent.press(screen.getByRole("button", { name: "Edit" }));
  expect(box().props.value).toBe("Too long.\nNext.");
  expect(screen.queryByTestId("pending")).toBeNull();
});

test("the message box: not in a chat one only reads, and the list tells what was not sent", async () => {
  await openLedger();
  server.fail(SEND, "lose", "lose", "lose");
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
  await act(async () => server.post("bot:ledger", 1, "## Before\n\n> [!WARNING]\n> Stop at one second."));
  const own = StyleSheet.flatten((await screen.findByText("Before")).props.style) ?? {};
  expect([own.fontSize, own.fontWeight]).toEqual([undefined, undefined]);
  expect(screen.getByRole("header", { name: "Before" })).toHaveStyle({ fontSize: 18, fontWeight: "600" });
  expect(screen.getByText("Warning")).toBeTruthy();
  expect(screen.getByText("Stop at one second.")).toBeTruthy();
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
  server.says("bot:harbor", 2, "May I ship it?", { id: 220, buttons: true });
  await openHarbor();
}
const button = (name: string) => screen.getByRole("button", { name });
const stateOf = (name: string) => button(name).props.accessibilityState as { disabled: boolean; selected: boolean; busy: boolean };
const presses = () => server.messages().filter((m) => m.kind === "button");

test("a press shows on its button, and is made once", async () => {
  await openAsk();
  expect(stateOf("YES")).toEqual({ disabled: false, selected: false, busy: false });
  await fireEvent.press(button("YES"));
  await waitFor(() => expect(stateOf("YES")).toEqual({ disabled: true, selected: true, busy: false }));
  expect(stateOf("NO")).toMatchObject({ disabled: true, selected: false });
  await fireEvent.press(button("NO"));
  expect(presses()).toHaveLength(1);
});

test("a press whose answer is lost and is tried again counts once, whichever button is tried", async () => {
  await openAsk();
  server.mute = true;
  server.fail(/\/press$/, "lose-answer", "lose-answer", "lose-answer");
  await fireEvent.press(button("YES"));
  expect(stateOf("YES")).toMatchObject({ disabled: true, busy: true });
  await pass(2000);
  expect(await screen.findByText("the server is unreachable")).toBeTruthy();
  expect(stateOf("YES")).toMatchObject({ disabled: false, selected: false });
  await fireEvent.press(button("NO"));
  await waitFor(() => expect(stateOf("YES")).toMatchObject({ disabled: true, selected: true }));
  expect(stateOf("NO")).toMatchObject({ disabled: true, selected: false });
  expect(presses().map((m) => m.text)).toEqual(["yes"]);
  expect(new Set(wrote(/\/press$/).map((b) => b.idempotency_key)).size).toBe(1);
});

test("a press that is refused says so, and can be tried again", async () => {
  await openAsk();
  server.fail(/\/press$/, { status: 400, error: `message 220 has no button "yes"` });
  await fireEvent.press(button("YES"));
  expect(await screen.findByText(/has no button/)).toBeTruthy();
  await fireEvent.press(button("YES"));
  await waitFor(() => expect(stateOf("YES").selected).toBe(true));
  expect(screen.queryByText(/has no button/)).toBeNull();
});

test("a press made on another device shows here live; new buttons can be pressed again", async () => {
  await openAsk();
  await act(async () => void server.press(220, "no"));
  await waitFor(() => expect(stateOf("NO")).toMatchObject({ disabled: true, selected: true }));
  expect(stateOf("YES")).toMatchObject({ disabled: true, selected: false });
  await act(async () => void server.change(220, { flags: { buttons: [["Ship now", "now"]] } }));
  await waitFor(() => expect(stateOf("Ship now")).toMatchObject({ disabled: false }));
});

test("in a chat one only reads, buttons are off and a message can only be copied", async () => {
  server.says("bot:scout", 4, "Shall I?", { id: 401, buttons: true, flags: { reactions: { owner: "👍" } } });
  await launch();
  await shown();
  await fireEvent.press(screen.getByTestId("chat-c4"));
  await screen.findByText("Shall I?");
  expect(stateOf("YES").disabled).toBe(true);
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
  server.fail(SEND, "lose", "lose", "lose");
  await write("Thanks!");
  expect(screen.queryByTestId("chip")).toBeNull();
  await pass(2000);
  await screen.findByText(/^Not sent/);
  const quote = () => screen.getByTestId("quote").props.accessibilityLabel as string;
  expect(quote()).toMatch(/^Reply to ledger: December/);
  await fireEvent.press(screen.getByRole("button", { name: "Edit" }));
  expect(screen.getByTestId("chip")).toBeTruthy();
  await fireEvent.press(button("Send"));
  await waitFor(() => expect(server.messages().at(-1)).toMatchObject({ text: "Thanks!", reply_to: 102 }));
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
  await waitFor(() => expect(server.messages().at(-1)).toMatchObject({ text: "Never mind.", reply_to: null }));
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
  await waitFor(() => expect(server.messages().at(-1)).toMatchObject({ chat_id: 22, text: "And the refunds?" }));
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
  expect(server.chats().find((c) => c.id === 21)!.archived_at).toBeTruthy();
});

test("a thread's first message leads back to its place in the chat, and its press shows there", async () => {
  server.says("bot:harbor", 2, "May I ship it?", { id: 220, buttons: true });
  server.thread(2, 220, 22);
  server.says("owner", 22, "Is it tested?");
  server.archive(21);
  await openHarbor();
  await act(async () => void server.press(220, "yes"));
  await fireEvent.press(await screen.findByText("1 reply"));
  await screen.findByText("Is it tested?");
  await waitFor(() => expect(screen.getAllByRole("button", { name: "YES" }).at(-1)!.props.accessibilityState).toMatchObject({ disabled: true, selected: true }));
  await fireEvent(screen.getAllByTestId("message-220").at(-1)!, "longPress", { nativeEvent: { pageY: 300 } });
  expect(menu()).toEqual(["Show in chat", "Copy text"]);
  await pick("Show in chat");
  await waitFor(() => expect(screen.queryByText("Is it tested?")).toBeNull());
  expect(getBox("Message harbor")).toBeTruthy();
  // Back leads to the list, not to the same chat again.
  await fireEvent.press(button("Back"));
  await waitFor(() => expect(queryBox("Message harbor")).toBeNull());
  expect(screen.getByRole("header", { name: "Bots" })).toBeTruthy();
});

test("all threads: the filter, the archived ones and the order are Desktop's", async () => {
  server = new Server((s) => {
    s.at(9999);
    for (const bot of ["ledger", "harbor"]) s.makes("owner", bot);
    const titles = ["Slow checkout", "Calendar sync bug", "Checkout copy", "Old checkout test"];
    titles.forEach((t, i) => s.thread(2, s.says("bot:harbor", 2, t).id, 21 + i));
    for (const [id, ago] of [[24, 5000], [22, 60], [21, 6], [23, 1]] as const) {
      s.at(ago);
      s.says("bot:harbor", id, "Done.");
    }
    s.archive(23);
    s.rest();
  }).install();
  await launch();
  await shown();
  await expand();
  await fireEvent.press(await screen.findByTestId("all-threads"));
  // VoiceOver reads the placeholder of an empty box: that is its name then.
  const field = await findBox("Filter harbor threads…");
  // Desktop's page, for the same threads.
  const desktop = (query: string, includeArchived: boolean) => rankSidebarThreads(server.chats().filter((c) => c.parent_chat_id === 2), 2, { query, includeArchived }).map((t) => t.id);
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

const holdThread = async (id: number) => fireEvent(await screen.findByTestId(`thread-${id}`), "longPress", { nativeEvent: { pageY: 300 } });

test("rename an untitled thread from the list, then change it from its header", async () => {
  server.thread(2, server.says("owner", 2, "What next?").id, 22, { title: "" });
  server.says("owner", 22, "Two ideas.");
  await launch();
  await shown();
  await expand();
  await holdThread(22);
  await pick("Rename");
  const title = await findBox("Title");
  expect(title.props.value).toBe("");
  await fireEvent.changeText(title, "   ");
  expect(stateOf("Save").disabled).toBe(true);
  await fireEvent.changeText(title, "  Plans  ");
  await fireEvent.press(button("Save"));
  await fireEvent.press(await screen.findByLabelText(/^Plans, /));
  await fireEvent.press(await screen.findByRole("button", { name: "Plans, harbor" }));
  await pick("Rename");
  const again = await findBox("Title");
  expect(again.props.value).toBe("Plans");
  await fireEvent.changeText(again, "Autumn plans");
  server.fail(/^PATCH \/api\/chats\/22$/, { status: 403, error: "Cannot rename this thread" });
  await fireEvent.press(button("Save"));
  expect(await screen.findByText("Cannot rename this thread")).toBeTruthy();
  expect(server.chats().find((c) => c.id === 22)?.title).toBe("Plans");
  await fireEvent.press(button("Save"));
  expect(await screen.findByRole("button", { name: "Autumn plans, harbor" })).toBeTruthy();
  await fireEvent.press(button("Back"));
  expect(await screen.findByLabelText(/^Autumn plans, /)).toBeTruthy();
});

test("Archived has chats and threads across bots, and restores a thread from its header or its row", async () => {
  server.archive(21);
  server.thread(1, 101, 22, { title: "Receipts" });
  server.says("owner", 22, "Paid.");
  server.archive(22);
  server.archive(3);
  await launch();
  await shown();
  expect(server.requests.some((r) => r.url.endsWith("/api/chats?archived=true"))).toBe(false);
  await fireEvent.press(button("Archived"));
  expect(await screen.findByLabelText(/^Receipts, ledger,/)).toBeTruthy();
  expect(screen.getByLabelText(/^scout, Chat,/)).toBeTruthy();
  expect(screen.queryByTestId("thread-20")).toBeNull();
  await fireEvent.press(screen.getByLabelText(/^Slow checkout, harbor,/));
  await screen.findByText("This thread is archived and cannot receive messages.");
  await fireEvent.press(button("Slow checkout, harbor"));
  server.fail(/^PATCH \/api\/chats\/21$/, "lose");
  await pick("Unarchive");
  expect(await screen.findByText("the server is unreachable")).toBeTruthy();
  expect(queryBox("Reply in thread")).toBeNull();
  await fireEvent.press(button("Slow checkout, harbor"));
  await pick("Unarchive");
  expect(await findBox("Reply in thread")).toBeTruthy();
  await fireEvent.press(button("Back"));
  await waitFor(() => expect(screen.queryByTestId("thread-21")).toBeNull());
  await holdThread(22);
  await pick("Unarchive");
  await waitFor(() => expect(screen.queryByTestId("thread-22")).toBeNull());
  expect(server.chats().find((c) => c.id === 22)?.archived_at).toBeNull();
  await fireEvent.press(screen.getByTestId("archived-chat-3"));
  await screen.findByText("This chat is archived and cannot receive messages.");
  await fireEvent.press(button("scout"));
  expect(menu()).not.toContain("Rename");
  await pick("Unarchive");
  expect(await findBox("Message scout")).toBeTruthy();
  await fireEvent.press(button("Back"));
  expect(await screen.findByText("No archived chats or threads")).toBeTruthy();
});

test("a read-only chat stays read-only in Archived", async () => {
  server.archive(4);
  await launch();
  await shown();
  await fireEvent.press(button("Archived"));
  const row = await screen.findByTestId("archived-chat-4");
  expect(row.props.onLongPress).toBeUndefined();
  await fireEvent.press(row);
  await fireEvent.press(await screen.findByRole("button", { name: /Read-only$/ }));
  expect(menu()).not.toContain("Unarchive");
});

test("Include archived lets a held thread back into the ordinary list", async () => {
  server.archive(21);
  await launch();
  await shown();
  await expand();
  await fireEvent.press(await screen.findByTestId("all-threads"));
  await fireEvent(await screen.findByLabelText("Include archived"), "valueChange", true);
  await holdThread(21);
  await pick("Unarchive");
  await waitFor(() => expect(screen.queryByLabelText(/^Slow checkout, Archived/)).toBeNull());
  await fireEvent(screen.getByLabelText("Include archived"), "valueChange", false);
  expect(await screen.findByLabelText(/^Slow checkout, /)).toBeTruthy();
});
