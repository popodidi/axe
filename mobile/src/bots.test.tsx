/** Managing bots: the home screen's heading, + and held rows, a bot's page and its lists, and each change with success, a refusal and a lost connection. */
import { act, fireEvent, screen, waitFor } from "@testing-library/react-native";
import { renderRouter } from "expo-router/testing-library";
import * as SecureStore from "expo-secure-store";
import Storage from "expo-sqlite/kv-store";
import { AccessibilityInfo, Alert, View, type AlertButton } from "react-native";
import { session } from "./session";
import { Server, NOW } from "./test/server";
import { findBox } from "./test/box";

const { saved } = Storage as unknown as { saved: Map<string, string> };
const { kept } = SecureStore as unknown as { kept: Map<string, string> };
const LONG = { timeout: 4000 };
const BACKUP = { name: "nightly-backup", bot: "harbor", enabled: true, restart: "always", labels: [], status: { state: "running", restarts: 0, failures: 0 } } as never;

let server: Server;
let alert: jest.SpyInstance;
let said: jest.SpyInstance;
/** Each test starts a minute after the last: two quick taps count as one. */
let minute = 0;

beforeEach(() => {
  jest.useFakeTimers({ now: NOW + 60_000 * minute++, advanceTimers: true });
  kept.clear();
  saved.clear();
  alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  said = jest.spyOn(AccessibilityInfo, "announceForAccessibility").mockImplementation(() => {});
  jest.spyOn(View.prototype as never, "measureInWindow" as never).mockImplementation(((cb: (...at: number[]) => void) => cb(0, 300, 390, 60)) as never);
  server = new Server().install();
  server.nodes = [{ name: "office-mini", state: "active", connected: true } as never];
  server.runtimes = [
    { name: "claude-1", harness: "claude-code", state: "ok", healthy: true },
    { name: "codex-1", harness: "codex", state: "ok", healthy: true },
  ] as never;
  // Nothing of harbor's stands in the way unless a test says so.
  server.tasks = [];
  server.goals = [];
  server.routines = [];
  kept.set("axe.server", JSON.stringify({ url: server.origin, key: server.key }));
});
afterEach(async () => {
  await act(() => session.disconnect());
  jest.restoreAllMocks();
  jest.useRealTimers();
});

const tick = (ms = 600) => act(() => jest.advanceTimersByTimeAsync(ms));
async function launch() {
  await renderRouter("./src/app");
  await waitFor(() => expect(session.getState().conn.status).toBe("connected"), LONG);
  await fireEvent.press(await screen.findByTestId("tab-bots", undefined, LONG));
  await screen.findByTestId("chat-c2", undefined, LONG);
  await tick();
}
const row = () => screen.getByTestId("chat-c2");
const item = (name: string | RegExp) => screen.findByRole("menuitem", { name }, LONG);
async function hold(what: string | RegExp) {
  await fireEvent(row(), "longPress");
  await fireEvent.press(await item(what));
}
async function page(line?: string) {
  await hold("Settings");
  await screen.findByTestId("bot-page", undefined, LONG);
  await waitFor(() => expect(screen.getByTestId("line-runtime").props.accessibilityLabel).toBe("Runtime: Claude 1"), LONG);
  if (line) await fireEvent.press(screen.getByTestId(`line-${line}`));
}
/** The dialog that came up last: its words, and a press of one of its buttons. */
const dialog = () => {
  const [title, text, buttons] = alert.mock.calls.at(-1) as [string, string, AlertButton[]];
  return { title, text, labels: buttons.map((b) => b.text), press: (label: string) => act(async () => void buttons.find((b) => b.text === label)!.onPress?.()) };
};
const asked = (title: string) => waitFor(() => expect(alert.mock.calls.at(-1)?.[0]).toBe(title), LONG);
const writes = () => server.requests.filter((r) => r.method !== "GET" && r.url.includes("/api/bots")).map((r) => `${r.method} ${r.url.slice(server.origin.length + "/api/bots".length)}`);
const last = () => JSON.parse(server.requests.findLast((r) => r.method !== "GET" && r.url.includes("/api/bots"))!.body || "{}") as Record<string, unknown>;

test("home is headed Bots, with + for a new one, and a paused bot says so", async () => {
  server.about.scout = { state: "paused" };
  await launch();
  expect(screen.getByRole("header", { name: "Bots" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "New bot" })).toBeTruthy();
  expect(screen.getByTestId("chat-c3").props.accessibilityLabel).toMatch(/^scout, Paused/);
});

test("the words of a row and of a chat's header stop growing at the gallery's size", async () => {
  await launch();
  for (const words of ["harbor", "Working… · 2 threads"]) expect(screen.getByText(words).props.maxFontSizeMultiplier).toBe(1.55);
  expect(screen.getByText("6m").props.maxFontSizeMultiplier).toBe(1.55);
  await fireEvent.press(row());
  const title = await screen.findByRole("header", { name: "harbor" }, LONG);
  expect(title.props.allowFontScaling).toBe(false);
});

test("a held bot shows its menu, and so does a screen reader's action", async () => {
  await launch();
  expect(row().props.accessibilityActions).toEqual([{ name: "longpress", label: "Actions for harbor" }]);
  await fireEvent(row(), "accessibilityAction", { nativeEvent: { actionName: "longpress" } });
  await item("Settings");
  expect(screen.getAllByRole("menuitem").map((m) => m.props.accessibilityLabel)).toEqual(["Settings", "Pause", "Stop run, 2 live", "Archive…"]);
  // A chat between two bots is nobody's own.
  expect(screen.getByTestId("chat-c4").props.accessibilityActions).toBeUndefined();
});

test("nothing to stop is said and cannot be pressed", async () => {
  await launch();
  await fireEvent(screen.getByTestId("chat-c3"), "longPress");
  expect((await item("Stop run, Nothing is running")).props.accessibilityState).toEqual({ disabled: true });
});

test("the page tells what it does, runs on and has going, with words for a screen reader", async () => {
  Object.assign(server, { goals: new Server().goals, routines: new Server().routines });
  await launch();
  await page();
  await waitFor(() => expect(screen.getByTestId("line-cost").props.accessibilityLabel).toBe("Cost: $12.40 this week"), LONG);
  expect(screen.getByText(/^Working on 2 things/)).toBeTruthy();
  const lines = screen.getAllByTestId(/^line-/).map((l) => l.props.accessibilityLabel);
  expect(lines).toEqual([
    "Runtime: Claude 1",
    "Backup: Codex 1",
    "Runs: 2 live",
    "Goals: 1 active",
    "Services: None",
    expect.stringMatching(/^Routines: Next /),
    expect.stringMatching(/^Next wake: in \d+ min$/),
    "Cost: $12.40 this week",
    "Name: harbor",
    "Identity: Runs the web shop: orders, stock and the calendar.",
    "Conduct: Ask before anything customers see changes.",
    "Telegram: Connected · @harbor_shop_bot",
  ]);
  for (const id of ["runtime", "goals", "name"]) expect(screen.getByTestId(`line-${id}`).props.accessibilityRole).toBe("button");
  // What is changed on a computer only is read here.
  expect(screen.getByTestId("line-telegram").props.accessibilityRole).toBe("text");
});

test.each([
  ["runs", "Runs", "Background, Failed · 2m 00s, 1h"],
  ["goals", "Goals", "faster-checkout, Active · Checkout answers in under half a second, also on a Saturday."],
  ["services", "Services", /^nightly-backup, Running/],
  ["routines", "Routines", /^evening-check, Next .* · Check the day's orders$/],
  ["cost", "Cost", "Last 30 days: $49.60"],
])("the line %s opens its list, with a way back", async (line, title, words) => {
  const more = new Server();
  Object.assign(server, { goals: more.goals, routines: more.routines });
  server.services = [BACKUP];
  await launch();
  await page(line);
  expect(await screen.findByRole("header", { name: title }, LONG)).toBeTruthy();
  expect(await screen.findByLabelText(words, undefined, LONG)).toBeTruthy();
  await fireEvent.press(screen.getByTestId("sheet-back"));
  expect(screen.queryByRole("header", { name: title })).toBeNull();
});

test("its page opens from its name in the chat", async () => {
  await launch();
  await fireEvent.press(row());
  await fireEvent.press(await screen.findByRole("button", { name: /^harbor, 2 threads/ }, LONG));
  await fireEvent.press(await item("Settings"));
  expect(await screen.findByTestId("bot-page", undefined, LONG)).toBeTruthy();
});

/** Each change that is asked first: how to it, what it asks, what goes to the server and what is said after. */
const ACTIONS = [
  { name: "pause", start: () => hold("Pause"), title: "Pause harbor?", confirm: "Pause harbor", request: "POST /harbor/pause", after: "harbor is paused", failed: "Could not pause harbor", may: "pause bots" },
  { name: "stop run", start: () => hold(/^Stop run/), title: "Stop harbor?", confirm: "Stop run", request: "POST /harbor/stop", after: "Stopped what harbor was doing", failed: "Could not stop harbor", may: "stop a run" },
  { name: "archive", start: () => hold("Archive…"), title: "Archive harbor?", confirm: "Archive harbor", request: "POST /harbor/archive", after: "harbor is archived", failed: "Could not archive harbor", may: "archive bots" },
] as const;

describe.each(ACTIONS)("$name", ({ start, title, confirm, request, after, failed, may }) => {
  test("says what it stops, and is sent only then", async () => {
    await launch();
    await start();
    await asked(title);
    expect(dialog().text).toMatch(/[Ee]nds its run in a chat/);
    expect(dialog().labels).toEqual(["Cancel", confirm]);
    await dialog().press("Cancel");
    expect(writes()).toEqual([]);
    await dialog().press(confirm);
    await waitFor(() => expect(said).toHaveBeenCalledWith(after), LONG);
    expect(writes()).toEqual([request]);
  });

  test("without the permission it is off, with the reason", async () => {
    server.changes = [{ status: 403, error: "forbidden: missing_perm bot.control" }];
    await launch();
    await start();
    await asked(title);
    await dialog().press(confirm);
    await asked(failed);
    expect(dialog().text).toBe(`The key this app signed in with may not ${may}.`);
    await fireEvent(row(), "longPress");
    expect((await item(new RegExp(`^${confirm.split(" ")[0]}`))).props.accessibilityState).toEqual({ disabled: true });
    expect(screen.getByText(`The key this app signed in with may not ${may}.`)).toBeTruthy();
  });

  test("with the connection lost nothing is sent, then or later", async () => {
    await launch();
    await start();
    await asked(title);
    await act(async () => {
      server.up = false;
      server.drop();
    });
    await waitFor(() => expect(session.getState().conn.status).not.toBe("connected"), LONG);
    await dialog().press(confirm);
    await asked(failed);
    expect(dialog().text).toBe("The server is offline. Nothing was sent.");
    server.up = true;
    await act(() => session.retry());
    await tick(3000);
    expect(writes()).toEqual([]);
  });

  test("an answer that never came is told", async () => {
    server.changes = ["lose"];
    await launch();
    await start();
    await asked(title);
    await dialog().press(confirm);
    await asked(failed);
    expect(writes()).toEqual([request]);
  });

  test("an older server does not show it", async () => {
    server.lacks = [request.split("/").at(-1)!];
    await launch();
    await start();
    await asked(title);
    await dialog().press(confirm);
    await asked(failed);
    expect(dialog().text).toBe("This server is too old for that. Update it to use it here.");
    await fireEvent(row(), "longPress");
    await item("Settings");
    expect(screen.queryByRole("menuitem", { name: new RegExp(`^${confirm.split(" ")[0]}`) })).toBeNull();
  });
});

describe("resume", () => {
  beforeEach(() => {
    server.about.harbor = { ...server.about.harbor, state: "paused" };
    server.botRuns = [];
  });
  test("goes at once, without a question", async () => {
    await launch();
    await page();
    await fireEvent.press(screen.getByRole("button", { name: "Resume" }));
    expect(await screen.findByRole("button", { name: "Pause" }, LONG)).toBeTruthy();
    expect(alert).not.toHaveBeenCalled();
    expect(writes()).toEqual(["POST /harbor/resume"]);
    expect(said).toHaveBeenCalledWith("harbor is back at work");
  });
  test.each([
    [{ status: 403, error: "forbidden" }, "The key this app signed in with may not resume bots."],
    [{ status: 409, error: "bot harbor is archived" }, "Bot harbor is archived"],
  ])("tells a refusal %#", async (refusal, words) => {
    server.changes = [refusal];
    await launch();
    await page();
    await fireEvent.press(screen.getByRole("button", { name: "Resume" }));
    await asked("Could not resume harbor");
    expect(dialog().text).toBe(words);
    expect(screen.getByRole("button", { name: "Resume" }).props.accessibilityState).toMatchObject({ disabled: refusal.status === 403 });
  });
  test("is off without the connection", async () => {
    await launch();
    await page();
    await act(async () => {
      server.up = false;
      server.drop();
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "Resume" }).props.accessibilityState).toMatchObject({ disabled: true }), LONG);
    await fireEvent.press(screen.getByRole("button", { name: "Resume" }));
    expect(writes()).toEqual([]);
  });
});

test("a bot with open work is not archived: it says what, and where that is handed over", async () => {
  server.tasks = [{ ...new Server().tasks[0]! }];
  await launch();
  await hold("Archive…");
  await asked("harbor still has open work");
  expect(dialog().text).toBe("It owns 1 open task (#418). Another bot has to take that over first. Archive it in Axe on a computer, where you choose who gets it.");
  expect(dialog().labels).toEqual(["OK"]);
  expect(writes()).toEqual([]);
});

test("work it got since its page was read counts too", async () => {
  await launch();
  await page();
  expect(screen.getByLabelText("Services: None")).toBeTruthy();
  await fireEvent.press(screen.getByRole("button", { name: "Close" }));
  server.services = [BACKUP];
  await hold("Archive…");
  await asked("harbor still has open work");
  expect(dialog().text).toMatch(/^It owns 1 service \(nightly-backup\)\. /);
});

test("open work that only the server knows of is told the same way", async () => {
  server.changes = [{ status: 409, error: "cannot archive harbor: it owns 2 open task(s); give them to another bot" }];
  await launch();
  await hold("Archive…");
  await asked("Archive harbor?");
  await dialog().press("Archive harbor");
  await asked("harbor still has open work");
  expect(dialog().text).toMatch(/^It owns 2 open task\(s\)\. /);
});

test("archived from its page, it leaves the page and the list", async () => {
  await launch();
  await page();
  await fireEvent.press(screen.getByRole("button", { name: "More" }));
  await fireEvent.press(await item("Archive…"));
  await asked("Archive harbor?");
  await dialog().press("Archive harbor");
  await waitFor(() => expect(screen.queryByTestId("bot-page")).toBeNull(), LONG);
  await waitFor(() => expect(screen.queryByTestId("chat-c2")).toBeNull(), LONG);
});

describe("rename", () => {
  const input = () => screen.findByTestId("rename-input", undefined, LONG);
  const save = () => screen.getByTestId("rename-save");
  const rename = async (to: string) => {
    await launch();
    await page("name");
    await fireEvent.changeText(await input(), to);
    await fireEvent.press(save());
  };
  test("the page goes on under the new name", async () => {
    await rename("dock");
    expect(await screen.findByLabelText("Name: dock", undefined, LONG)).toBeTruthy();
    expect(writes()).toEqual(["POST /harbor/rename"]);
    expect(last()).toMatchObject({ to: "dock" });
    expect(said).toHaveBeenCalledWith("harbor is now dock");
    expect(screen.queryByTestId("rename-input")).toBeNull();
  });
  test("a name no bot can have is told before it is sent", async () => {
    await rename("Dock 7");
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(save().props.accessibilityState).toEqual({ disabled: true });
    expect(writes()).toEqual([]);
  });
  test("a name that is taken is told beside it, and the words stay", async () => {
    await rename("scout");
    expect(await screen.findByText("scout is taken. Pick another name.", undefined, LONG)).toBeTruthy();
    expect((await input()).props.value).toBe("scout");
  });
  test("a refusal turns it off", async () => {
    server.changes = [{ status: 403, error: "forbidden" }];
    await rename("dock");
    await waitFor(() => expect(screen.getAllByText("The key this app signed in with may not rename bots.").length).toBeGreaterThan(0), LONG);
    expect(save().props.accessibilityState).toEqual({ disabled: true });
  });
  test("a lost connection is told, and nothing is kept for later", async () => {
    server.changes = ["lose"];
    await rename("dock");
    expect(await screen.findByText(/^Could not rename harbor: |^The server|^Could not reach/, undefined, LONG)).toBeTruthy();
    server.up = true;
    await act(() => session.retry());
    await tick(3000);
    expect(writes()).toEqual(["POST /harbor/rename"]);
  });
});

describe("runtime and backup", () => {
  beforeEach(() => void (server.botRuns = []));
  const save = () => screen.getByTestId("save-runtime");
  const pick = async (part: "runtime" | "backup", value: string) => {
    await launch();
    await page(part);
    await fireEvent.press(await screen.findByTestId(`pick-${value}`, undefined, LONG));
    expect(screen.getByTestId(`pick-${value}`).props.accessibilityState).toEqual({ checked: true, disabled: false });
    await fireEvent.press(save());
  };
  test("another runtime is set and shown", async () => {
    await pick("runtime", "codex-1");
    await waitFor(() => expect(screen.getByTestId("line-runtime").props.accessibilityLabel).toBe("Runtime: Codex 1"), LONG);
    expect(writes()).toEqual(["PATCH /harbor"]);
    expect(last()).toMatchObject({ agent: "codex-1" });
    expect(said).toHaveBeenCalledWith("harbor runs on Codex 1");
  });
  test("the backup can be none", async () => {
    await pick("backup", "none");
    await waitFor(() => expect(screen.getByTestId("line-backup").props.accessibilityLabel).toBe("Backup: None"), LONG);
    expect(last()).toMatchObject({ backup: "none" });
  });
  test("not while it works", async () => {
    server.botRuns = new Server().botRuns;
    await launch();
    await page("runtime");
    await fireEvent.press(await screen.findByTestId("pick-codex-1", undefined, LONG));
    expect(screen.getByText(/^harbor is working right now\./)).toBeTruthy();
    expect(save().props.accessibilityState).toEqual({ disabled: true });
  });
  test("a refusal turns it off, with the reason", async () => {
    server.changes = [{ status: 403, error: "forbidden" }];
    await pick("runtime", "codex-1");
    await waitFor(() => expect(screen.getAllByText("The key this app signed in with may not change a bot's runtime.").length).toBeGreaterThan(0), LONG);
    expect(save().props.accessibilityState).toEqual({ disabled: true });
  });
  test("a lost connection is told, and nothing is kept for later", async () => {
    server.changes = ["lose"];
    await pick("runtime", "codex-1");
    expect(await screen.findByRole("alert", undefined, LONG)).toBeTruthy();
    server.up = true;
    await act(() => session.retry());
    await tick(3000);
    expect(writes()).toEqual(["PATCH /harbor"]);
  });
});

describe("stop in the chat", () => {
  const stops = () => server.requests.filter((r) => r.url.endsWith("/stop"));
  const press = async () => {
    await launch();
    await fireEvent.press(row());
    await fireEvent.press(await screen.findByRole("button", { name: "Stop run" }, LONG));
    await asked("Stop harbor?");
  };
  test("ends this chat's run and no other", async () => {
    await press();
    expect(dialog().text).toMatch(/^Ends its run in a chat/);
    await dialog().press("Stop run");
    await waitFor(() => expect(said).toHaveBeenCalledWith("Stopped what harbor was doing here"), LONG);
    expect(stops().map((r) => JSON.parse(r.body!))).toEqual([{ context: "axe_chat:2" }]);
    expect(server.botRuns.find((r) => r.id === 9)?.ended_at).toBeNull();
  });
  test("a refusal turns it off", async () => {
    await press();
    server.refused = ["/api/bots/harbor/stop"];
    await dialog().press("Stop run");
    await asked("Could not stop harbor");
    expect(dialog().text).toBe("The key this app signed in with may not stop a run.");
    expect(screen.getByRole("button", { name: "Stop run" }).props.accessibilityState).toEqual({ disabled: true });
  });
  test("a lost connection sends nothing", async () => {
    await press();
    await act(async () => {
      server.up = false;
      server.drop();
    });
    await waitFor(() => expect(session.getState().conn.status).not.toBe("connected"), LONG);
    await dialog().press("Stop run");
    await asked("Could not stop harbor");
    expect(stops()).toHaveLength(0);
  });
});

describe("a new bot", () => {
  const button = () => screen.getByTestId("create-bot");
  const fill = async (name = "atlas") => {
    await launch();
    await fireEvent.press(screen.getByRole("button", { name: "New bot" }));
    await screen.findByTestId("runtime-claude-1", undefined, LONG);
    await fireEvent.changeText(screen.getByLabelText("Name"), name);
    await fireEvent.changeText(screen.getByLabelText("What is it for?"), "Plans the routes");
  };
  test("is made on the picked runtime, and its chat opens", async () => {
    await fill("Atlas");
    await fireEvent.press(screen.getByTestId("runtime-codex-1"));
    await fireEvent.press(button());
    expect(await findBox("Message atlas", LONG)).toBeTruthy();
    expect(last()).toEqual({ bot: { name: "atlas", agent: "codex-1", identity: "Plans the routes" }, node: "office-mini" });
    expect(said).toHaveBeenCalledWith("atlas is ready");
  });
  test("a taken name is told beside it, and the words stay", async () => {
    await fill("scout");
    await fireEvent.press(button());
    expect(await screen.findByText("scout is taken. Pick another name.", undefined, LONG)).toBeTruthy();
    expect(screen.getByLabelText("What is it for?").props.value).toBe("Plans the routes");
  });
  test("without a runtime at work it says what is missing", async () => {
    server.runtimes = [{ name: "claude-1", harness: "claude-code", state: "needs_login" }] as never;
    await launch();
    await fireEvent.press(screen.getByRole("button", { name: "New bot" }));
    expect(await screen.findByText(/^None is ready on .*Log one in in Axe on a computer/, undefined, LONG)).toBeTruthy();
    expect(button().props.accessibilityState).toEqual({ disabled: true });
  });
  test("a refusal turns it off, with the reason", async () => {
    server.changes = [{ status: 403, error: "forbidden" }];
    await fill();
    await fireEvent.press(button());
    expect(await screen.findByText("The key this app signed in with may not make bots.", undefined, LONG)).toBeTruthy();
    expect(button().props.accessibilityState).toEqual({ disabled: true });
  });
  test("a lost connection is told, and nothing is kept for later", async () => {
    server.changes = ["lose"];
    await fill();
    await fireEvent.press(button());
    await waitFor(() => expect(screen.getAllByRole("alert").length).toBeGreaterThan(0), LONG);
    server.up = true;
    await act(() => session.retry());
    await tick(3000);
    expect(server.bots).not.toContain("atlas");
    expect(writes()).toEqual(["POST "]);
  });
  test("an older server shows no + after it said so", async () => {
    server.lacks = ["create"];
    await fill();
    await fireEvent.press(button());
    expect(await screen.findByText("This server is too old for that. Update it to use it here.", undefined, LONG)).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "New bot" })).toBeNull(), LONG);
  });
});
