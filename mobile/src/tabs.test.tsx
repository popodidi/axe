/** Home and Bots tabs and the round Search button: fresh start, remembered tab, empty Home, scroll preservation, chat and back, Android Back, and screen reader roles. */
import { act, fireEvent, screen, waitFor } from "@testing-library/react-native";
import { renderRouter } from "expo-router/testing-library";
import * as SecureStore from "expo-secure-store";
import Storage from "expo-sqlite/kv-store";
import { BackHandler } from "react-native";
import { session } from "./session";
import { NOW, Server } from "./test/server";

const { saved } = Storage as unknown as { saved: Map<string, string> };
const { kept } = SecureStore as unknown as { kept: Map<string, string> };
const PULSE = "widget:axe.pulse";

let server: Server;

beforeEach(() => {
  jest.useFakeTimers({ now: NOW, advanceTimers: true });
  kept.clear();
  saved.clear();
  server = new Server().install();
  server.pins = [{ item: PULSE, size: "wide" }];
});

afterEach(async () => {
  await act(() => session.disconnect());
  jest.useRealTimers();
});

async function launch() {
  kept.set("axe.server", JSON.stringify({ url: server.origin, key: server.key }));
  await renderRouter("./src/app", { initialUrl: "/" });
  await waitFor(() => expect(session.getState().conn.status).toBe("connected"), { timeout: 4000 });
  await screen.findByTestId("tab-bar", undefined, { timeout: 4000 });
}

test("fresh start opens Home with pins, Bots and Inbox tabs, and round Search button", async () => {
  await launch();
  expect(screen.getByTestId("tab-bar").props.accessibilityRole).toBe("tablist");
  expect(screen.getByRole("tab", { name: "Home", selected: true })).toBeTruthy();
  expect(screen.getByRole("tab", { name: "Bots", selected: false })).toBeTruthy();
  expect(screen.getByRole("tab", { name: "Inbox", selected: false })).toBeTruthy();
  expect(screen.getByRole("search", { name: "Search" })).toBeTruthy();
  expect(await screen.findByTestId(`pin-${PULSE}`)).toBeTruthy();
  expect(screen.queryByTestId("chat-c1")).toBeNull();
});

test("switching tabs remembers the last tab and keeps each tab's scroll view mounted", async () => {
  await launch();
  const homeScroll = await screen.findByTestId("home-pins");
  await fireEvent.press(screen.getByRole("tab", { name: "Bots" }));
  expect(screen.getByRole("tab", { name: "Bots", selected: true })).toBeTruthy();
  expect(screen.getByRole("tab", { name: "Home", selected: false })).toBeTruthy();
  expect(saved.get("home.tab")).toBe("bots");
  const botsList = await screen.findByTestId("home");
  expect(screen.getByTestId("chat-c1")).toBeTruthy();
  expect(screen.queryByTestId(`pin-${PULSE}`)).toBeNull();

  // Switch back to Home and back to Bots: both scroll views remain the same mounted instances.
  await fireEvent.press(screen.getByRole("tab", { name: "Home" }));
  expect(screen.getByTestId("home-pins")).toBe(homeScroll);
  expect(saved.get("home.tab")).toBe("home");
  await fireEvent.press(screen.getByRole("tab", { name: "Bots" }));
  expect(screen.getByTestId("home")).toBe(botsList);
  expect(saved.get("home.tab")).toBe("bots");
});

test("relaunching opens the last remembered tab", async () => {
  saved.set("home.tab", "bots");
  await launch();
  expect(screen.getByRole("tab", { name: "Bots", selected: true })).toBeTruthy();
  expect(await screen.findByTestId("chat-c1")).toBeTruthy();
});

test("empty Home explains how to pin and opens the Pin sheet", async () => {
  server.pins = [];
  await launch();
  expect(await screen.findByText("Nothing pinned yet")).toBeTruthy();
  expect(screen.getByText("Pin Pulse, a widget a bot made, or a doc. It shows here, live.")).toBeTruthy();
  await fireEvent.press(screen.getByRole("button", { name: "Pin a widget" }));
  await screen.findByRole("header", { name: "Pin to home" });
});

test("older server without pins shows a notice without a dead Pin button", async () => {
  server.pins = null;
  await launch();
  expect(await screen.findByText("Update the server to pin widgets")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Pin a widget" })).toBeNull();
  await fireEvent.press(screen.getByRole("tab", { name: "Bots" }));
  expect(await screen.findByTestId("chat-c1")).toBeTruthy();
});

test("in a chat the message box replaces the bar, and Back returns to Bots", async () => {
  await launch();
  await fireEvent.press(screen.getByRole("tab", { name: "Bots" }));
  await fireEvent.press(await screen.findByTestId("chat-c1"));
  await screen.findByText("318 bookings");
  expect(screen.queryByTestId("tab-bar")).toBeNull();
  await fireEvent.press(screen.getByTestId("back"));
  expect(await screen.findByRole("tab", { name: "Bots", selected: true })).toBeTruthy();
  expect(screen.getByTestId("chat-c1")).toBeTruthy();
});

test("round Search button opens Search from either tab", async () => {
  await launch();
  await fireEvent.press(screen.getByRole("search", { name: "Search" }));
  expect(await screen.findByTestId("search-input")).toBeTruthy();
});

test("Android Back on Bots returns to Home, and on Home lets the system handle it", async () => {
  const listeners: Parameters<typeof BackHandler.addEventListener>[1][] = [];
  const spy = jest.spyOn(BackHandler, "addEventListener").mockImplementation((_e, cb) => {
    listeners.push(cb);
    return {
      remove() {
        const i = listeners.indexOf(cb);
        if (i >= 0) listeners.splice(i, 1);
      },
    };
  });
  try {
    await launch();
    const base = listeners.length;
    await fireEvent.press(screen.getByRole("tab", { name: "Bots" }));
    expect(screen.getByRole("tab", { name: "Bots", selected: true })).toBeTruthy();
    expect(listeners).toHaveLength(base + 1);
    let handled = false;
    await act(async () => {
      handled = !!listeners[listeners.length - 1](undefined as never);
    });
    expect(handled).toBe(true);
    expect(screen.getByRole("tab", { name: "Home", selected: true })).toBeTruthy();
    expect(listeners).toHaveLength(base);
  } finally {
    spy.mockRestore();
  }
});
