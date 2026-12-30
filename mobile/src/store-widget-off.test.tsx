/** A build without the widgets bots make (EXPO_PUBLIC_STORE_WIDGETS=off): each is offered on a Mac, and none is listed. */
import { act, fireEvent, screen, waitFor } from "@testing-library/react-native";
import { router } from "expo-router";
import { renderRouter } from "expo-router/testing-library";
import * as SecureStore from "expo-secure-store";
import { session } from "./session";
import { FakeServer, message, NOW } from "./test/fake-server";

// Read when the app's screens load, which is after this line.
process.env.EXPO_PUBLIC_STORE_WIDGETS = "off";

const { kept } = SecureStore as unknown as { kept: Map<string, string> };
let server: FakeServer;
let hour = 0;
beforeEach(() => {
  // Each test at its own hour: a tap in the last one is long ago.
  jest.useFakeTimers({ now: NOW + ++hour * 3_600_000, advanceTimers: true });
  kept.clear();
  server = new FakeServer().install();
  server.docs["widgets/school-map/manifest.json"] = { content: "{}", author: "bot:scout" };
});
afterEach(async () => {
  await act(() => session.disconnect());
  jest.useRealTimers();
});

async function start(initialUrl: string) {
  kept.set("axe.server", JSON.stringify({ url: server.origin, key: server.key }));
  await renderRouter("./src/app", { initialUrl });
  await act(async () => jest.advanceTimersByTime(600));
}
async function openMap() {
  server.messages.push(message(230, 2, "bot:harbor", "Map.", { refs: [{ kind: "widget", id: "school-map" }] as never }));
  await start("/chat/2");
  await fireEvent.press(await screen.findByRole("button", { name: /School map/ }));
}

test("a widget says so and opens on a Mac", async () => {
  await openMap();
  await fireEvent.press(await screen.findByRole("button", { name: "Open on Studio Mac" }));
  expect(await screen.findByText("Opened on Studio Mac.")).toBeTruthy();
  expect(server.requests.at(-1)).toMatchObject({ method: "POST", url: `${server.origin}/api/rc/clients/mac-1/actions/ui.preview`, body: '{"args":{"target":"widget:school-map"}}' });
});

test("a key that may not drive a Mac gets only the link", async () => {
  server.desktops = null;
  await openMap();
  expect(await screen.findByText("This version of Axe can’t show widgets yet.")).toBeTruthy();
  await waitFor(() => expect(server.requests.some((r) => r.url.endsWith("/api/rc/clients"))).toBe(true));
  expect(screen.queryByRole("button", { name: /Open on/ })).toBeNull();
});

test("the pin sheet lists none", async () => {
  server.pins = [{ item: "widget:axe.fleet", size: "small" }];
  await start("/");
  await act(async () => router.replace("/pins"));
  expect(await screen.findByLabelText(/^Pin Pulse/)).toBeTruthy();
  expect(screen.queryByLabelText(/school-map|School map/)).toBeNull();
});
