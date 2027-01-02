/**
 * UI tests for Sync 2: offline cold start, "Not saved on this device",
 * Settings storage size & Clear (keeping drafts), and revoked-key wipe.
 */
import { act, fireEvent, screen, waitFor } from "@testing-library/react-native";
import { renderRouter } from "expo-router/testing-library";
import * as SecureStore from "expo-secure-store";
import Storage from "expo-sqlite/kv-store";
import { Alert, AppState } from "react-native";
import { session } from "./session";
import { NOW, Server } from "./test/server";

const { saved } = Storage as unknown as { saved: Map<string, string> };
const { kept } = SecureStore as unknown as { kept: Map<string, string> };
const sqliteMock = require("expo-sqlite") as { __reset?: () => void };

let server: Server;

async function launch() {
  kept.set("axe.server", JSON.stringify({ url: server.origin, key: server.key }));
  jest.spyOn(AppState, "addEventListener").mockImplementation((() => ({ remove() {} })) as never);
  await renderRouter("./src/app");
  await fireEvent.press(await screen.findByTestId("tab-bots", undefined, { timeout: 4000 }));
}

beforeEach(() => {
  jest.useFakeTimers({ now: NOW, advanceTimers: true });
  kept.clear();
  saved.clear();
  sqliteMock.__reset?.();
  server = new Server().install();
});

afterEach(async () => {
  await act(() => session.disconnect());
  jest.useRealTimers();
});

test("Settings shows saved size and Clear removes cached data while keeping drafts", async () => {
  await launch();
  await fireEvent.press(await screen.findByRole("tab", { name: "Bots" }));
  expect(await screen.findByTestId("chat-c1", undefined, { timeout: 4000 })).toBeTruthy();
  await fireEvent.press(screen.getByRole("tab", { name: "Home" }));

  // Write a draft in chat 1.
  session.writing.setDraft(1, "Keep this draft after clear");
  session.writing.flush();

  // Flush store so chats are persisted, then open Server settings.
  session.hub.flushStore();
  expect(session.storageUsage().totalBytes).toBeGreaterThan(0);

  // Navigate to Server screen via the server button on Home.
  await fireEvent.press(await screen.findByTestId("tab-home"));
  await fireEvent.press(await screen.findByText(/localhost|axe\.example/i));
  const sizeEl = await screen.findByTestId("storage-size");
  expect(sizeEl.props.children).not.toBe("0 B");

  // Go offline before clearing so the online hub doesn't immediately re-download chats.
  await act(async () => {
    server.up = false;
    server.drop();
  });

  // Press Clear and confirm Alert.
  const alertSpy = jest.spyOn(Alert, "alert").mockImplementation((_t, _m, buttons) => {
    buttons?.find((b) => b.text === "Clear")?.onPress?.();
  });
  await fireEvent.press(await screen.findByTestId("clear-cache"));
  alertSpy.mockRestore();

  await waitFor(() => expect(screen.getByTestId("storage-size").props.children).toBe("0 B"));
  expect(session.storageUsage().totalBytes).toBe(0);
  // Draft stays intact!
  expect(session.writing.draft(1)).toBe("Keep this draft after clear");
});

test("unopened chat offline says 'Not saved on this device'", async () => {
  await launch();
  await fireEvent.press(await screen.findByRole("tab", { name: "Bots" }));
  expect(await screen.findByTestId("chat-c1", undefined, { timeout: 4000 })).toBeTruthy();

  // Drop the server so the app goes offline.
  await act(async () => {
    server.up = false;
    server.drop();
    jest.advanceTimersByTime(6_000);
  });

  // Open chat 2 which was never opened while online.
  await fireEvent.press(await screen.findByTestId("chat-c2"));
  expect(await screen.findByText("Not saved on this device")).toBeTruthy();
});
