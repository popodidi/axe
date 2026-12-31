// @vitest-environment jsdom
/**
 * Around the first run in the real App: Axe somewhere else instead, an Axe
 * that already runs on this Mac, and the log of one that did not start (the
 * way through is first-run.mbt.test.tsx); then the first chat with its three
 * starters, and renaming the bot; and what is open over the first run staying
 * open as it goes.
 */
import { act, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FRESH_UI_STATE } from "../shared/fresh-ui-state";
import { botOf, chatOf, MockApi, runtimeOf } from "../test/mock-api";
import { eventually, mountApp } from "../test/render";
import { goTo, openSettings, rail } from "../test/settings";
import { PLAIN_HTTP_WARNING } from "./components/profile-setup";

const KEY = "axe_v1_api_SECRETkey";
const run = () => screen.getByTestId("first-run");
const called = (api: MockApi, method: string) => api.calls.filter((c) => c.method === method);
const composer = () => document.querySelector<HTMLElement>('[data-testid="hud"] [data-pane="primary"] [data-composer="primary"]')!;

// Each test has a node with a key of its own.
beforeEach(() => localStorage.clear());

describe("Axe somewhere else", () => {
  async function elsewhere(api: MockApi) {
    const { user } = mountApp(api);
    await user.click(await screen.findByRole("button", { name: "Use Axe Cloud or your own server" }));
    return user;
  }

  it("opens Axe Cloud in the browser and saves nothing", async () => {
    const api = new MockApi().noProfiles();
    const user = await elsewhere(api);
    expect(run().textContent).toContain("Open it, then click Connect Axe Desktop.");
    await user.click(screen.getByRole("button", { name: "Open Axe Cloud" }));
    expect(called(api, "openExternal").map((c) => c.args)).toEqual([["https://cloud.axe-os.io"]]);
    expect(called(api, "createProfile")).toEqual([]);
    await user.click(screen.getByRole("button", { name: "← Back" }));
    expect(run().dataset.step).toBe("connect");
  });

  it("tests a server first: a refusal is said and saves nothing, then it connects", async () => {
    const api = new MockApi().noProfiles();
    const user = await elsewhere(api);
    api.probe = { ...api.probe, status: "unauthorized" };
    await user.type(screen.getByLabelText("Address"), "http://axe.example.com");
    expect(screen.getByRole("note").textContent).toBe(PLAIN_HTTP_WARNING);
    await user.clear(screen.getByLabelText("Address"));
    await user.type(screen.getByLabelText("Address"), "https://axe.example.com");
    expect(screen.queryByRole("note")).toBeNull();
    await user.type(screen.getByLabelText("API key"), KEY);
    await user.click(screen.getByRole("button", { name: "Connect" }));
    expect((await screen.findByRole("alert")).textContent).toBeTruthy();
    expect(called(api, "createProfile")).toEqual([]);

    api.probe = { ...api.probe, status: "connected" };
    await user.click(screen.getByRole("button", { name: "Connect" }));
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    expect(called(api, "createProfile")[0]!.args).toEqual(["remote", false, true]);
    expect(api.profiles.profiles.map((p) => p.server)).toMatchObject([{ mode: "remote", url: "https://axe.example.com", hasKey: true }]);
    expect(document.body.innerHTML).not.toContain(KEY);
  });

  it("takes no key where none can be kept", async () => {
    const api = new MockApi().noProfiles();
    api.setProfiles({ keyStore: "unavailable" });
    await elsewhere(api);
    expect(screen.getByLabelText<HTMLInputElement>("API key").disabled).toBe(true);
    expect(run().textContent).toContain("it cannot be saved");
  });
});

describe("Axe on this Mac", () => {
  /** Main started the first run already. */
  async function started() {
    const api = new MockApi().noProfiles();
    await api.startSetup();
    api.bots = [];
    api.chats = [];
    api.calls.length = 0;
    return api;
  }

  it("says why it did not start, opens its log, and tries again", async () => {
    const api = await started();
    const activation = { activeId: "this-mac", phase: "failed", server: "failed", node: "off", error: "Server: Address already in use (os error 48)" } as const;
    api.setProfiles({ activation });
    const { user } = mountApp(api);
    const problem = await screen.findByTestId("login-problem");
    expect(problem.textContent).toContain("Another program uses the port Axe needs.");
    expect(screen.getByRole<HTMLButtonElement>("button", { name: /^Claude/ }).disabled).toBe(true);
    await user.click(screen.getByRole("button", { name: "Show log" }));
    expect(called(api, "revealDir")[0]!.args).toEqual(["this-mac", "server", "log"]);
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await eventually(() => expect(screen.queryByTestId("login-problem")).toBeNull());
    expect(called(api, "startSetup")).toHaveLength(1);
  });

  it.each([
    ["Claude", "use an API key", "Use an API key instead"],
    ["Google", "choose another account", null],
    ["Another provider", "choose another account", null],
  ])("a sign-in to %s that cannot start offers only what that account has", async (name, words, way) => {
    const api = await started();
    api.runtimes = [];
    api.failing.set("loginRuntime", { status: 500, error: "boom" });
    const { user } = mountApp(api);
    if (way === null) await user.click(await screen.findByRole("button", { name: /^More/ }));
    await user.click(await screen.findByRole("button", { name: new RegExp(`^${name}`) }));
    if (name === "Another provider") {
      await user.click(await screen.findByRole("combobox", { name: "Provider" }));
      await user.click(await screen.findByRole("option", { name: "OpenRouter" }));
    }
    const problem = await screen.findByTestId("login-problem");
    expect(problem.textContent).toContain(`The sign-in to ${name} could not start. Try again, or ${words}.`);
    expect(screen.queryAllByRole("button", { name: /instead$/ }).map((b) => b.textContent)).toEqual(way ? [way] : []);
    expect(screen.getByRole("button", { name: "Choose another account" })).toBeTruthy();
    if (!way) return;
    // By key the other way in is the browser.
    await user.click(screen.getByRole("button", { name: way }));
    await eventually(() => expect(screen.getByTestId("login-problem").textContent).toContain("Try again, or sign in with your browser."));
  });

  it("names one that runs already in one line, with Change", async () => {
    const api = await started();
    api.setProfiles({ activation: { ...api.profiles.activation, server: "external" } });
    const { user } = mountApp(api);
    const line = await screen.findByTestId("found-axe");
    expect(line.textContent).toBe("Using the Axe already running on this Mac. Change");
    await user.click(within(line).getByRole("button", { name: "Change" }));
    expect(run().dataset.step).toBe("elsewhere");
  });

  it("goes straight in when that one has bots, and says so once", async () => {
    const api = await started();
    api.bots = [botOf("cos")];
    api.setProfiles({ activation: { ...api.profiles.activation, server: "external" } });
    const { user } = mountApp(api);
    const card = await screen.findByTestId("found-axe-card");
    expect(screen.queryByTestId("first-run")).toBeNull();
    expect(called(api, "finishSetup")).toHaveLength(1);
    expect(api.created).toEqual([]);
    await user.click(within(card).getByRole("button", { name: "Change" }));
    expect(await screen.findByRole("dialog", { name: "New Profile" })).toBeTruthy();
  });
});

describe("what is open while the first run goes", () => {
  /** The one over the window; a server without bots has it in its chat card too. */
  const overWindow = () => document.querySelector('[data-testid="first-run"]:not([data-embedded])');
  /** Unfinished: a server that has bots already would end it. */
  async function unfinished() {
    const api = new MockApi().noProfiles();
    api.bots = [];
    api.chats = [];
    await api.startSetup();
    return api;
  }
  /** The first run's profile is active, and another one takes its place next. */
  async function handingOver() {
    const api = await unfinished();
    const [setup] = api.profiles.profiles;
    const next = { ...setup!, id: "this-mac-2", setup: undefined };
    api.setProfiles({ profiles: [setup!, next] });
    const { user } = mountApp(api);
    await screen.findByTestId("first-run");
    const handOver = async () => {
      expect(overWindow()).toBeTruthy();
      await act(async () => api.setProfiles({ activation: { ...api.profiles.activation, activeId: next.id } }));
      expect(overWindow()).toBeNull();
    };
    return { user, handOver };
  }

  it("keeps Settings on its section when another profile takes over", async () => {
    const { user, handOver } = await handingOver();
    const dialog = await openSettings(user, "CLI");
    await handOver();
    expect(dialog.isConnected).toBe(true);
    expect(within(rail(dialog)).getByRole("button", { name: "CLI" }).getAttribute("aria-current")).toBeTruthy();
  });

  it("keeps the profile menu open when another profile takes over", async () => {
    const { user, handOver } = await handingOver();
    await user.click(screen.getByRole("button", { name: /^Profile: / }));
    const row = await screen.findByRole("menuitem", { name: "Settings" });
    await handOver();
    expect(row.isConnected).toBe(true);
  });

  it("keeps unsaved edits in Settings when the first run ends", async () => {
    const api = await unfinished();
    const { user } = mountApp(api);
    await screen.findByTestId("first-run");
    await act(async () => api.emitOpenSettings(null));
    const dialog = await screen.findByRole("dialog", { name: "Settings" });
    await goTo(user, dialog, "Connection");
    const name = within(dialog).getByRole<HTMLInputElement>("textbox", { name: "Profile name" });
    await user.type(name, " edited");
    expect(overWindow()).toBeTruthy();
    await act(async () => void (await api.finishSetup("this-mac")));
    expect(overWindow()).toBeNull();
    expect(name.isConnected).toBe(true);
    expect(name.value).toBe("This Mac edited");
  });
});

describe("the way to the bot", () => {
  async function picked(api: MockApi, account = /^Claude/) {
    const app = mountApp(api);
    await app.user.click(await screen.findByRole("button", { name: account }));
    return app;
  }
  async function fresh() {
    const api = new MockApi().noProfiles();
    api.bots = [];
    api.chats = [];
    await api.startSetup();
    return api;
  }

  it("a refused code is said also by a node that only drops the runtime", async () => {
    const api = await fresh();
    api.runtimes = [];
    api.oldNode = true;
    const { user } = await picked(api);
    await user.click(await screen.findByRole("button", { name: "Open sign-in page ↗" }));
    api.probeFails = true;
    await user.type(await screen.findByLabelText("Code from Claude"), "wrong-code");
    await user.click(screen.getByRole("button", { name: "Finish signing in" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Claude did not accept the code.");
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await user.click(await screen.findByRole("button", { name: "Open sign-in page ↗" }));
    await user.type(await screen.findByLabelText("Code from Claude"), "right-code");
    await user.click(screen.getByRole("button", { name: "Finish signing in" }));
    await user.click(await screen.findByRole("button", { name: "Create bot" }));
    await eventually(() => expect(screen.getByTestId("first-chat")).toBeTruthy());
  });

  it("an Axe that was here and wants a key says so, and asks for it with its address filled in", async () => {
    const api = await fresh();
    api.setProfiles({ activation: { ...api.profiles.activation, server: "external", node: "failed", nodeError: "401" } });
    api.setConn({ status: "unauthorized", host: "127.0.0.1:8790", serverUrl: "http://127.0.0.1:8790" });
    // The connection state comes after the profiles: until then no other reason is given.
    let answer = () => {};
    const known = new Promise<void>((resolve) => (answer = resolve));
    vi.spyOn(api, "getState").mockImplementation(async () => (await known, api.state));
    const { user } = mountApp(api);
    await screen.findByTestId("first-run");
    expect(screen.queryByTestId("login-problem")).toBeNull();
    await act(async () => answer());
    expect((await screen.findByTestId("login-problem")).textContent).toContain("needs its API key");
    await user.click(screen.getByRole("button", { name: "Enter its API key" }));
    expect(screen.getByLabelText<HTMLInputElement>("Address").value).toBe("http://127.0.0.1:8790");
  });

  it("an Axe of another version says what to update instead of waiting", async () => {
    const api = await fresh();
    api.setProfiles({ activation: { ...api.profiles.activation, server: "external" } });
    api.setConn({ status: "server_too_old", detail: "Update the server." });
    mountApp(api);
    const problem = await screen.findByTestId("login-problem");
    expect(problem.textContent).toContain("has another version");
    expect(problem.textContent).toContain("Update the server.");
  });

  it("says when nothing comes up for long, and goes on by itself once it does", async () => {
    const api = await fresh();
    api.nodes = [];
    api.runtimes = [];
    api.setProfiles({ activation: { ...api.profiles.activation, nodeError: "cannot reach the server" } });
    const app = mountApp(api);
    const account = await screen.findByRole("button", { name: /^Claude/ });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    try {
      act(() => account.click());
      await act(async () => void vi.advanceTimersByTime(44_000));
      expect(screen.queryByTestId("login-problem")).toBeNull();
      await act(async () => void vi.advanceTimersByTime(2000));
      expect(screen.getByTestId("login-problem").textContent).toContain("cannot reach the server");
    } finally {
      vi.useRealTimers();
    }
    api.nodes = [{ name: "mac", state: "active", connected: true }] as typeof api.nodes;
    await act(async () => api.emit({ type: "topics_changed", seq: 1, topics: ["node", "runtimes"] }));
    expect(await screen.findByRole("button", { name: "Open sign-in page ↗" })).toBeTruthy();
    app.unmount();
  });

  it("makes no bot where one turns out to be", async () => {
    const api = await fresh();
    api.runtimes = [runtimeOf("claude-code", "claude-1", true)];
    api.holding.add("listBots");
    await picked(api);
    await eventually(() => expect(called(api, "listBots").length).toBeGreaterThan(0));
    api.bots = [botOf("cos")];
    api.holding.clear();
    act(() => api.release());
    await eventually(() => expect(screen.queryByTestId("first-run")).toBeNull());
    expect(api.created).toEqual([]);
  });

  it("keeps its place when the connection drops in the middle of signing in", async () => {
    const api = await fresh();
    api.runtimes = [];
    const { user } = await picked(api);
    await user.click(await screen.findByRole("button", { name: "Open sign-in page ↗" }));
    await user.type(await screen.findByLabelText("Code from Claude"), "half");
    act(() => api.setConn({ status: "reconnecting" }));
    act(() => api.setConn({ status: "connected" }));
    expect(screen.getByLabelText<HTMLInputElement>("Code from Claude").value).toBe("half");
    expect(called(api, "loginRuntime")).toHaveLength(1);
  });
});

describe("the first chat", () => {
  async function chat({ remote = false } = {}) {
    const api = new MockApi();
    api.bots = [botOf("scout")];
    api.runtimes = [runtimeOf("claude-code", "claude-1", true)];
    api.chats = [chatOf(1, ["owner", "bot:scout"])];
    if (remote) api.setProfiles({ profiles: [{ ...api.profiles.profiles[0]!, server: { mode: "remote", url: "https://axe.example.com", hasKey: true } }] });
    api.uiStates.set(api.profiles.activation.activeId!, structuredClone(FRESH_UI_STATE));
    const app = mountApp(api);
    const greeting = await screen.findByTestId("first-chat");
    return { api, ...app, greeting };
  }
  const starter = (name: RegExp) => screen.getByRole("button", { name });

  it("greets in full chat without a model, and says when bots work", async () => {
    const { greeting, hud, api } = await chat();
    expect(hud.getState().form).toBe("full");
    expect(within(greeting).getByRole("heading").textContent).toBe("Start with one thing on your list.");
    expect(greeting.textContent).toContain("Give scout something you were going to do today");
    expect(greeting.textContent).toContain("Work runs while this Mac is awake and Axe is running.");
    expect(called(api, "sendMessage")).toEqual([]);
  });

  it("leaves the awake line out for a bot that works elsewhere", async () => {
    const { greeting } = await chat({ remote: true });
    expect(greeting.textContent).not.toContain("awake");
  });

  it("Show me around opens the tour, asks nothing yet, and says what it allows", async () => {
    const { api, user, greeting } = await chat();
    expect(within(greeting).getByText("A short tour with a real result. Lets scout control this window until it ends.")).toBeTruthy();
    await user.click(starter(/^Show me around/));
    expect((await screen.findByTestId("tour")).textContent).toContain("What are you working on?");
    expect(called(api, "sendMessage")).toEqual([]);
    expect(called(api, "startThread")).toEqual([]);
  });

  it("Work on a folder puts the picked one in the composer; nothing when none is picked", async () => {
    const { api, user } = await chat();
    api.folder = null;
    await user.click(starter(/^Work on a folder/));
    expect(composer().textContent).not.toContain("Work in");
    api.folder = "/Users/me/Projects/site";
    await user.click(starter(/^Work on a folder/));
    await eventually(() => expect(composer().textContent).toContain("Work in /Users/me/Projects/site."));
    // The cursor is after the draft, so that typing goes on from it.
    await eventually(() => {
      const at = window.getSelection()!;
      expect(composer().contains(at.anchorNode)).toBe(true);
      expect(at.anchorNode!.textContent!.slice(0, at.anchorOffset)).toContain("Work in /Users/me/Projects/site.");
    });
    expect(called(api, "sendMessage")).toEqual([]);
  });

  it("an example fills the message box, sends nothing, and makes way for the other one", async () => {
    const { api, user } = await chat();
    await user.click(starter(/^Product/));
    await eventually(() => expect(composer().textContent).toContain("Fix [bug] in [project folder] and open the preview."));
    await waitFor(() => expect(composer().contains(document.activeElement)).toBe(true));
    await user.click(starter(/^Launch/));
    await eventually(() => expect(composer().textContent).toContain("Draft the launch post from this week's changes in [project folder]"));
    expect(composer().textContent).not.toContain("Fix [bug]");
    api.folder = "/Users/me/Projects/site";
    await user.click(starter(/^Work on a folder/));
    await eventually(() => expect(composer().textContent).toContain("changes in /Users/me/Projects/site and open the draft."));
    expect(composer().textContent).not.toContain("[project folder]");
    expect(called(api, "sendMessage")).toEqual([]);
  });

  it("an example keeps what the owner already wrote", async () => {
    const { api, user } = await chat();
    api.folder = "/Users/me/Projects/site";
    await user.click(starter(/^Work on a folder/));
    await user.click(starter(/^Product/));
    await eventually(() => expect(composer().textContent).toContain("Fix [bug]"));
    expect(composer().textContent).toContain("Work in /Users/me/Projects/site.");
    expect(called(api, "sendMessage")).toEqual([]);
  });

  it("the bot's own word leaves the hint", async () => {
    const { api } = await chat();
    await act(async () => void api.say(1, "bot:scout", "Hello, I am here."));
    await eventually(() => expect(screen.getByText("Hello, I am here.")).toBeTruthy());
    expect(screen.getByTestId("first-chat")).toBeTruthy();
  });

  it("opens the chat list with the second chat, and stops greeting", async () => {
    const { api, hud } = await chat();
    expect(hud.getState().railCollapsed).toBe(true);
    api.chats = [...api.chats, chatOf(2, ["owner", "bot:ops"])];
    await act(async () => void api.hubTouch("chats", { force: true }));
    await eventually(() => expect(hud.getState()).toMatchObject({ fresh: false, railCollapsed: false }));
    expect(screen.queryByTestId("first-chat")).toBeNull();
  });

  it("renames the bot from its chat's title", async () => {
    const { api, user } = await chat();
    await user.click(screen.getByTestId("chat-title-trigger"));
    await user.click(await screen.findByRole("button", { name: "Rename…" }));
    const dialog = await screen.findByRole("dialog", { name: "Rename scout" });
    const name = within(dialog).getByLabelText("Name");
    api.failing.set("renameBot", { status: 409, error: "bot scout is running" });
    await user.clear(name);
    await user.type(name, "ada");
    await user.click(within(dialog).getByRole("button", { name: "Rename" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe("scout is working right now. Try again once it is done.");
    api.failing.clear();
    await user.click(within(dialog).getByRole("button", { name: "Rename" }));
    await eventually(() => expect(screen.queryByRole("dialog")).toBeNull());
    await eventually(() => expect(screen.getByTestId("chat-title-trigger").textContent).toContain("ada"));
  });
});
