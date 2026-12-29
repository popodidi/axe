/** The whole app on a made-up server: connect, the list, a chat read live, a drop, the background. */
import { act, fireEvent, screen, waitFor } from "@testing-library/react-native";
import { renderRouter } from "expo-router/testing-library";
import * as SecureStore from "expo-secure-store";
import { AppState } from "react-native";
import { session } from "./session";
import { FakeServer, message, NOW } from "./test/fake-server";

jest.mock("expo-secure-store", () => {
  const kept = new Map<string, string>();
  return {
    WHEN_UNLOCKED_THIS_DEVICE_ONLY: 6,
    kept,
    getItemAsync: jest.fn(async (k: string) => kept.get(k) ?? null),
    setItemAsync: jest.fn(async (k: string, v: string) => void kept.set(k, v)),
    deleteItemAsync: jest.fn(async (k: string) => void kept.delete(k)),
  };
});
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
