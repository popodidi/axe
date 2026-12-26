// @vitest-environment jsdom
/**
 * Around the first run in the real App: Axe somewhere else instead, an Axe
 * that already runs on this Mac, and the log of one that did not start (the
 * way through is first-run.mbt.test.tsx); then the first chat with its three
 * starters, and renaming the bot.
 */
import { act, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { FRESH_UI_STATE } from "../shared/fresh-ui-state";
import { botOf, chatOf, MockApi, runtimeOf } from "../test/mock-api";
import { eventually, mountApp } from "../test/render";
import { TOUR_MESSAGE } from "./components/first-chat";
import { PLAIN_HTTP_WARNING } from "./components/profile-setup";

const KEY = "axe_v1_api_SECRETkey";
const run = () => screen.getByTestId("first-run");
const called = (api: MockApi, method: string) => api.calls.filter((c) => c.method === method);
const composer = () => document.querySelector<HTMLElement>('[data-testid="hud"] [data-pane="primary"] [data-composer="primary"]')!;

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
    const problem = await screen.findByTestId("first-run-problem");
    expect(problem.textContent).toContain("Another program uses the port Axe needs.");
    expect(screen.getByRole<HTMLButtonElement>("button", { name: /^Claude/ }).disabled).toBe(true);
    await user.click(screen.getByRole("button", { name: "Show log" }));
    expect(called(api, "revealDir")[0]!.args).toEqual(["this-mac", "server"]);
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await eventually(() => expect(screen.queryByTestId("first-run-problem")).toBeNull());
    expect(called(api, "startSetup")).toHaveLength(1);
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
    expect(within(greeting).getByRole("heading").textContent).toBe("Hi, I'm scout.");
    expect(greeting.textContent).toContain("I work while this Mac is awake.");
    expect(called(api, "sendMessage")).toEqual([]);
  });

  it("leaves the awake line out for a bot that works elsewhere", async () => {
    const { greeting } = await chat({ remote: true });
    expect(greeting.textContent).not.toContain("awake");
  });

  it("Show me around asks the bot, and the greeting is done", async () => {
    const { api, user } = await chat();
    await user.click(starter(/^Show me around/));
    await eventually(() => expect(called(api, "sendMessage")).toHaveLength(1));
    expect(JSON.stringify(called(api, "sendMessage")[0]!.args)).toContain(TOUR_MESSAGE);
    await eventually(() => expect(screen.queryByTestId("first-chat")).toBeNull());
  });

  it("a refused message keeps the starters and says why", async () => {
    const { api, user, greeting } = await chat();
    api.failing.set("sendMessage", { status: 503, error: "Not connected" });
    await user.click(starter(/^Show me around/));
    expect((await within(greeting).findByRole("alert")).textContent).toBe("Not connected");
    api.failing.clear();
    await user.click(starter(/^Show me around/));
    await eventually(() => expect(screen.queryByTestId("first-chat")).toBeNull());
  });

  it("Work on a folder puts the picked one in the composer; nothing when none is picked", async () => {
    const { api, user } = await chat();
    api.folder = null;
    await user.click(starter(/^Work on a folder/));
    expect(composer().textContent).not.toContain("Work in");
    api.folder = "/Users/me/Projects/site";
    await user.click(starter(/^Work on a folder/));
    await eventually(() => expect(composer().textContent).toContain("Work in /Users/me/Projects/site."));
    expect(called(api, "sendMessage")).toEqual([]);
  });

  it("Just chat puts the cursor in the composer; the bot's own word leaves the starters", async () => {
    const { api, user } = await chat();
    await user.click(starter(/^Just chat/));
    await waitFor(() => expect(composer().contains(document.activeElement)).toBe(true));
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
