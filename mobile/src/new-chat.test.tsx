/** New chat: the button beside Search, its bots, and the chat that is made with its first message. */
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react-native";
import { renderRouter } from "expo-router/testing-library";
import * as SecureStore from "expo-secure-store";
import Storage from "expo-sqlite/kv-store";
import { session } from "./session";
import { chat, FakeServer, NOW } from "./test/fake-server";

const { saved } = Storage as unknown as { saved: Map<string, string> };
const { kept } = SecureStore as unknown as { kept: Map<string, string> };

let server: FakeServer;
/** Each test starts a minute after the last: two quick taps count as one. */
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
  jest.useRealTimers();
});

const button = () => screen.getByRole("button", { name: "New chat" });
const rows = () => screen.queryAllByTestId(/^bot-/).map((r) => r.props.accessibilityLabel);
const pairs = () => server.requests.filter((r) => r.url.endsWith("/api/chats/pair"));
const posts = () => server.requests.filter((r) => r.method === "POST" && /\/messages$/.test(r.url));
const box = () => screen.findByLabelText("Message front-desk");

async function launch() {
  await renderRouter("./src/app");
  await waitFor(() => expect(session.getState().conn.status).toBe("connected"), { timeout: 4000 });
}
/** The sheet opens; a quick second tap opens no other. */
async function open() {
  await launch();
  await screen.findByTestId("chat-bfront-desk", undefined, { timeout: 4000 });
  await fireEvent.press(button());
  await screen.findByTestId("bots", undefined, { timeout: 4000 });
}
/** The empty chat with the bot that has none, and words in its box. */
async function write(text = "Who rings the school?") {
  await open();
  await fireEvent.press(screen.getByTestId("bot-front-desk"));
  await fireEvent.changeText(await box(), text);
}
const send = () => fireEvent.press(screen.getByRole("button", { name: "Send" }));

test("lists the bots, those without a chat first, with words for a screen reader", async () => {
  await open();
  expect(rows()).toEqual(["front-desk, New", "ledger", "scout", "harbor"]);
  expect(screen.getByRole("header", { name: "New chat" })).toBeTruthy();
  expect(screen.getByText("Pick a bot to write to")).toBeTruthy();
  for (const row of screen.getAllByTestId(/^bot-/)) expect(row.props.accessibilityRole).toBe("button");
  expect(screen.queryByLabelText("Filter bots")).toBeNull();
  await fireEvent.press(screen.getByRole("button", { name: "Close" }));
  await waitFor(() => expect(screen.queryByTestId("bots")).toBeNull());
  expect(pairs()).toHaveLength(0);
});

test("a long list has a filter", async () => {
  server.bots = [...server.bots, "atlas", "cedar", "mason", "quill", "porter"];
  await open();
  await fireEvent.changeText(screen.getByLabelText("Filter bots"), "ER ");
  expect(rows()).toEqual(["porter, New", "ledger"]);
  await fireEvent.changeText(screen.getByLabelText("Filter bots"), "zz");
  expect(screen.getByText("No bots matching “zz”")).toBeTruthy();
  expect(screen.getByLabelText("Filter bots")).toBeTruthy();
});

test("a bot with a chat opens it, and nothing is made", async () => {
  await open();
  await fireEvent.press(screen.getByTestId("bot-ledger"));
  expect(await screen.findByText("318 bookings")).toBeTruthy();
  expect(screen.queryByTestId("bots")).toBeNull();
  expect(pairs()).toHaveLength(0);
});

test("a bot without one opens an empty chat, made with the first message", async () => {
  await write();
  // Capped: at an iPhone's largest text it would be cut off above the keyboard.
  expect(screen.getByText("Start a conversation with front-desk").props.maxFontSizeMultiplier).toBe(1.6);
  expect(pairs()).toHaveLength(0);
  await send();
  await waitFor(() => expect(posts()).toHaveLength(1));
  expect(posts()[0].url).toContain("/api/chats/60/messages");
  expect(within(await screen.findByTestId("messages")).getByText("Who rings the school?")).toBeTruthy();
  expect((await box()).props.value).toBe("");
  await fireEvent.changeText(await box(), "And when?");
  await waitFor(() => expect(screen.getByRole("button", { name: "Send" })).toBeEnabled());
  await send();
  await waitFor(() => expect(posts()).toHaveLength(2));
  expect(posts()[1].url).toContain("/api/chats/60/messages");
  expect(pairs()).toHaveLength(1);
  expect(server.chats.filter((c) => c.members.some((m) => m.principal === "bot:front-desk"))).toHaveLength(1);
  await fireEvent.press(screen.getByRole("button", { name: "Back" }));
  expect(await screen.findByTestId("chat-c60")).toBeTruthy();
  expect(screen.queryByTestId("chat-bfront-desk")).toBeNull();
});

test("the chat list's own row does the same", async () => {
  await launch();
  await fireEvent.press(await screen.findByTestId("chat-bfront-desk", undefined, { timeout: 4000 }));
  expect(await box()).toBeTruthy();
  expect(pairs()).toHaveLength(0);
});

test("a lost answer keeps the words, and sending again finds the same chat", async () => {
  await write();
  // The server makes the chat; its answer never comes.
  server.wait = async (url) => {
    if (!url.endsWith("/api/chats/pair")) return;
    server.wait = undefined;
    server.chats.push(chat(70, ["front-desk"], 0));
    throw new TypeError("Network request failed");
  };
  await send();
  expect(await screen.findByText(/^Could not open a chat with front-desk: the server is unreachable/)).toBeTruthy();
  expect((await box()).props.value).toBe("Who rings the school?");
  await send();
  await waitFor(() => expect(posts()).toHaveLength(1));
  expect(posts()[0].url).toContain("/api/chats/70/messages");
  expect(server.chats.filter((c) => c.members.some((m) => m.principal === "bot:front-desk"))).toHaveLength(1);
});

test("a chat made elsewhere meanwhile takes over, with what was written", async () => {
  await write();
  await act(async () => server.addChat(chat(70, ["front-desk"], 0)));
  await waitFor(() => expect(session.writing.draft(70)).toBe("Who rings the school?"));
  expect((await box()).props.value).toBe("Who rings the school?");
  await send();
  await waitFor(() => expect(posts()[0]?.url).toContain("/api/chats/70/messages"));
  expect(pairs()).toHaveLength(0);
});

test("a key that may not write to the bot says so and keeps the words", async () => {
  server.unreachable = ["front-desk"];
  await write();
  await send();
  expect(await screen.findByText("Could not open a chat with front-desk: your API key does not allow it")).toBeTruthy();
  expect((await box()).props.value).toBe("Who rings the school?");
  expect(posts()).toHaveLength(0);
});

test("a server without bots says so", async () => {
  server.bots = [];
  await launch();
  await screen.findByTestId("chat-c1");
  await fireEvent.press(button());
  expect(await screen.findByText(/There are no bots on this server yet/)).toBeTruthy();
});

test("bots this key may not read say so", async () => {
  server.refused = ["/api/bots"];
  await launch();
  await fireEvent.press(button());
  expect(await screen.findByText("Your API key does not allow reading this server's bots.")).toBeTruthy();
  server.refused = [];
  await fireEvent.press(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByTestId("bot-front-desk")).toBeTruthy();
});

test("without a connection the sheet says so and still lists what it knows", async () => {
  await launch();
  await screen.findByTestId("chat-bfront-desk", undefined, { timeout: 4000 });
  server.up = false;
  await act(async () => server.drop());
  await waitFor(() => expect(session.getState().conn.status).toBe("offline"), { timeout: 4000 });
  await fireEvent.press(button());
  await screen.findByTestId("bots");
  expect(screen.getAllByText("Can't reach axe.example.com").length).toBeGreaterThan(0);
  expect(rows()[0]).toBe("front-desk, New");
});
