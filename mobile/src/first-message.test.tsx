/** A bot without a chat: its row opens an empty one, which is made with its first message. */
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react-native";
import { renderRouter } from "expo-router/testing-library";
import * as SecureStore from "expo-secure-store";
import Storage from "expo-sqlite/kv-store";
import { session } from "./session";
import { NOW, Server } from "./test/server";
import { findBox } from "./test/box";

const { saved } = Storage as unknown as { saved: Map<string, string> };
const { kept } = SecureStore as unknown as { kept: Map<string, string> };

let server: Server;
/** Each test starts a minute after the last: two quick taps count as one. */
let minute = 0;

beforeEach(() => {
  jest.useFakeTimers({ now: NOW + 60_000 * minute++, advanceTimers: true });
  kept.clear();
  saved.clear();
  server = new Server().install();
  kept.set("axe.server", JSON.stringify({ url: server.origin, key: server.key }));
});
afterEach(async () => {
  await act(() => session.disconnect());
  jest.useRealTimers();
});

const pairs = () => server.requests.filter((r) => r.url.endsWith("/api/chats/pair"));
const posts = () => server.requests.filter((r) => r.method === "POST" && /\/messages$/.test(r.url));
const box = () => findBox("Message front-desk");

async function launch() {
  await renderRouter("./src/app");
  await waitFor(() => expect(session.getState().conn.status).toBe("connected"), { timeout: 4000 });
  await fireEvent.press(await screen.findByTestId("tab-bots"));
}
/** The empty chat with the bot that has none, and words in its box. */
async function write(text = "Who rings the school?") {
  await launch();
  await fireEvent.press(await screen.findByTestId("chat-bfront-desk", undefined, { timeout: 4000 }));
  await fireEvent.changeText(await box(), text);
}
const send = () => fireEvent.press(screen.getByRole("button", { name: "Send" }));

test("its chat is empty, and made with the first message", async () => {
  await write();
  // Capped: at an iPhone's largest text it would be cut off above the keyboard.
  expect(screen.getByText("Start a conversation with front-desk").props.maxFontSizeMultiplier).toBe(1.6);
  expect(pairs()).toHaveLength(0);
  await send();
  await waitFor(() => expect(posts()).toHaveLength(1));
  expect(posts()[0].url).toContain("/api/chats/22/messages");
  expect(within(await screen.findByTestId("messages")).getByText("Who rings the school?")).toBeTruthy();
  expect((await box()).props.value).toBe("");
  await fireEvent.changeText(await box(), "And when?");
  await waitFor(() => expect(screen.getByRole("button", { name: "Send" })).toBeEnabled());
  await send();
  await waitFor(() => expect(posts()).toHaveLength(2));
  expect(posts()[1].url).toContain("/api/chats/22/messages");
  expect(pairs()).toHaveLength(1);
  expect(server.chats().filter((c) => c.members.some((m) => m.principal === "bot:front-desk"))).toHaveLength(1);
  await fireEvent.press(screen.getByRole("button", { name: "Back" }));
  expect(await screen.findByTestId("chat-c22")).toBeTruthy();
  expect(screen.queryByTestId("chat-bfront-desk")).toBeNull();
});

test("a lost answer keeps the words, and sending again finds the same chat", async () => {
  await write();
  // The server makes the chat; its answer never comes.
  server.wait = async (url) => {
    if (!url.endsWith("/api/chats/pair")) return;
    server.wait = undefined;
    server.makes("owner", "front-desk", 70);
    throw new TypeError("Network request failed");
  };
  await send();
  expect(await screen.findByText(/^Could not open a chat with front-desk: the server is unreachable/)).toBeTruthy();
  expect((await box()).props.value).toBe("Who rings the school?");
  await send();
  await waitFor(() => expect(posts()).toHaveLength(1));
  expect(posts()[0].url).toContain("/api/chats/70/messages");
  expect(server.chats().filter((c) => c.members.some((m) => m.principal === "bot:front-desk"))).toHaveLength(1);
});

test("a chat made elsewhere meanwhile takes over, with what was written", async () => {
  await write();
  await act(async () => void server.live(() => server.makes("owner", "front-desk", 70)));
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
