// @vitest-environment jsdom
/**
 * Settings → Runtimes over the real App on a mock server: what is broken on
 * top with its one fix, every action as the server gets it, what is asked
 * before something stops, and what happens offline, without permission and on
 * a server without a route.
 */
import { act, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import type { RuntimeReport } from "../shared/api-types";
import { botOf, MockApi, runtimeOf } from "../test/mock-api";
import { mountApp, settle } from "../test/render";
import { openSettings, rail } from "../test/settings";
import { cmdkRuntimeItems } from "./components/cmdk";
import { clickControl } from "./rc-click";
import { requestRuntimes } from "./settings-request";
import { fixOf, forgetRuntimes, rowsOf } from "./runtimes-data";

const FP = "SHA256:171b 9d5f 2429 4445 fba9 0e53 3b44 a331";
const soon = () => Math.floor(Date.now() / 1000);
const rt = (harness: string, name: string, more: Partial<RuntimeReport> = {}): RuntimeReport => ({ ...runtimeOf(harness, name, true), ...more });

function server(): MockApi {
  const api = new MockApi();
  api.nodes = [{ name: "office-mini", state: "active", connected: true }] as typeof api.nodes;
  api.bots = [botOf("atlas", { agent: "claude-1" }), botOf("harbor", { agent: "claude-2" }), botOf("scout", { agent: "claude-2", live_run: 7 })];
  api.runtimesExtra = { managed: true, can_set_display_name: true, key: { fingerprint: FP }, clis: { "claude-code": { state: "ready", error: null, version: "2.1.0" } } };
  api.runtimes = [
    rt("claude-code", "claude-1", { uses: ["primary of atlas", "tasks"], in_use: 2, meter: "window", quota: { window: "seven_day", utilization: 0.41, resets_at: soon() + 86_400, status: "allowed", group: null } }),
    rt("codex", "codex-1", { state: "needs_login", healthy: false, uses: ["backup of atlas, harbor"], last_failure: { class: "auth_invalid", message: "token expired", at: 1_700_000_000 } }),
    rt("claude-code", "claude-2", { state: "limited", healthy: false, until: soon() + 3 * 86_400, uses: ["primary of harbor, scout"] }),
    rt("codex", "codex-2", { state: "degraded", healthy: false, until: soon() + 600 }),
  ];
  return api;
}
async function open(api: MockApi) {
  const app = mountApp(api);
  await openSettings(app.user);
  await app.user.click(within(rail(screen.getByRole("dialog", { name: "Settings" }))).getByRole("button", { name: "Runtimes" }));
  await settle();
  return app;
}
const pane = () => screen.getByTestId("runtimes");
const line = (name: string) => pane().querySelector<HTMLElement>(`[data-runtime="${name}"]`)!;
const button = (name: string | RegExp, at: HTMLElement = pane()) => within(at).getByRole<HTMLButtonElement>("button", { name });
const sent = (api: MockApi, method: string) => api.calls.filter((c) => c.method === method).map((c) => c.args[0]);
const menu = async (user: Awaited<ReturnType<typeof open>>["user"], title: string, item: string) => {
  await user.click(button(`Actions for ${title}`));
  await user.click(await screen.findByRole("menuitem", { name: item }));
  await settle();
};
const news = async (api: MockApi) => {
  await act(async () => api.emit({ type: "topics_changed", seq: 1, topics: ["runtimes", "node", "bots"] }));
  await settle();
};

beforeEach(() => {
  forgetRuntimes();
  localStorage.clear();
});

describe("the list", () => {
  it("puts what is broken on top, each with the one button that fixes it", async () => {
    await open(server());
    const fix = await within(pane()).findByRole("region", { name: "To fix" });
    expect([...fix.querySelectorAll("[data-runtime]")].map((x) => x.getAttribute("data-runtime"))).toEqual(["codex-1", "claude-2", "codex-2"]);
    expect(line("codex-1").textContent).toMatch(/^Codex 1office-mini · login expired · backup of 2 botsLog in/);
    expect(button("Log in Codex 1", line("codex-1"))).toBeTruthy();
    expect(button("Switch 2 bots…", line("claude-2"))).toBeTruthy();
    expect(button("Retry Codex 2", line("codex-2"))).toBeTruthy();
    const working = within(pane()).getByRole("region", { name: "Working" });
    expect(working.textContent).toContain("Claude 1office-mini · 1 bot · 2 runs liveWeek 41%");
  });

  it("picks the fix from the state", () => {
    const now = 1000;
    const fix = (more: Partial<RuntimeReport>) => fixOf(rt("codex", "codex-1", { healthy: false, ...more }), now);
    expect(fix({ state: "needs_login" })).toBe("login");
    expect(fix({ state: "ok", healthy: null, pending: true })).toBe("login");
    expect(fix({ state: "not_installed" })).toBe("install");
    expect(fix({ state: "installing" })).toBeNull();
    expect(fix({ state: "disabled" })).toBeNull();
    expect(fix({ state: "limited", out_of_credit: true, uses: ["primary of a"] })).toBe("check");
    // A week's limit is worth moving the bots; an hour's, or one without a bot, is not.
    expect(fix({ state: "limited", until: now + 90_000, uses: ["primary of a"] })).toBe("switch");
    expect(fix({ state: "limited", until: now + 3600, uses: ["primary of a"] })).toBe("retry");
    expect(fix({ state: "limited", until: now + 90_000, uses: ["backup of a"] })).toBe("retry");
    expect(fix({ state: "ok", healthy: true })).toBeNull();
  });

  it("keeps the runtimes of several nodes apart, an offline one's last report without actions", async () => {
    const api = server();
    api.nodes = [
      { name: "office-mini", state: "active", connected: true },
      { name: "studio", state: "active", connected: false },
    ] as typeof api.nodes;
    api.nodeRuntimes.set("studio", [rt("claude-code", "claude-1", { state: "needs_login", healthy: false })]);
    const { user } = await open(api);
    const off = await within(pane()).findByRole("region", { name: "On nodes that are offline" });
    expect(off.textContent).toContain("Claude 1studio");
    expect(within(off).queryByRole("button", { name: /Log in/ })).toBeNull();
    await user.click(button("Retry Codex 2"));
    expect(sent(api, "retryRuntime")).toEqual([{ type: "retryRuntime", name: "codex-2", node: "office-mini" }]);
  });
});

describe("each action, as the server gets it", () => {
  const at = { node: "office-mini" };
  it("retries, checks and upgrades at once, without asking", async () => {
    const api = server();
    const { user } = await open(api);
    await user.click(button("Retry Codex 2"));
    await settle();
    expect(within(line("codex-2")).queryByRole("button", { name: /Retry/ })).toBeNull();
    await menu(user, "Claude 1", "Check");
    await menu(user, "Claude 1", "Upgrade");
    expect(sent(api, "checkRuntime")).toEqual([{ type: "checkRuntime", name: "claude-1", ...at }]);
    expect(sent(api, "upgradeRuntime")).toEqual([{ type: "upgradeRuntime", name: "claude-1", ...at }]);
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("shows a check that failed on a runtime the node still counts as working", async () => {
    const api = server();
    await open(api);
    expect(line("claude-1").dataset.group).toBe("working");
    api.runtimesExtra = { ...api.runtimesExtra, failed_logins: { "claude-1": { message: "Not logged in", at: soon() } } };
    await news(api);
    expect(line("claude-1").dataset.group).toBe("fix");
    expect(line("claude-1").textContent).toContain("login check failed");
    expect(button("Log in Claude 1")).toBeTruthy();
  });

  it("installs a program that is missing", async () => {
    const api = server();
    api.runtimes = [rt("codex", "codex-1", { state: "not_installed", healthy: false })];
    const { user } = await open(api);
    await user.click(button("Install Codex 1"));
    expect(sent(api, "installRuntime")).toEqual(["codex"]);
  });

  it("renames on the details page, where an empty name goes back to its own", async () => {
    const api = server();
    const { user } = await open(api);
    await menu(user, "Claude 1", "Rename…");
    const name = within(pane()).getByRole<HTMLInputElement>("textbox", { name: "Name" });
    await waitFor(() => expect(document.activeElement).toBe(name));
    await user.type(name, "x".repeat(81));
    expect(button("Save").disabled).toBe(true);
    await user.clear(name);
    await user.type(name, " Team account ");
    await user.click(button("Save"));
    await waitFor(() => expect(within(pane()).getByRole("heading", { level: 2 }).textContent).toBe("Team account"));
    await user.clear(within(pane()).getByRole("textbox", { name: "Name" }));
    await user.click(button("Save"));
    expect(sent(api, "nameRuntime")).toEqual([
      { type: "nameRuntime", name: "claude-1", displayName: "Team account", ...at },
      { type: "nameRuntime", name: "claude-1", displayName: "", ...at },
    ]);
  });

  it("removes only after saying by name what stops, and not under running work", async () => {
    const api = server();
    const { user } = await open(api);
    await menu(user, "Claude 1", "Remove…");
    let ask = await screen.findByRole("alertdialog");
    expect(ask.textContent).toContain("2 runs on it are still going.");
    expect(within(ask).getByRole<HTMLButtonElement>("button", { name: "Remove" }).getAttribute("aria-disabled")).toBe("true");
    await user.click(within(ask).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());

    await menu(user, "Claude 2", "Remove…");
    ask = await screen.findByRole("alertdialog");
    expect(ask.textContent).toContain("Its login stored on office-mini is deleted and cannot be brought back. harbor and scout run on it and stop answering unless a backup takes over.");
    expect(sent(api, "removeRuntime")).toEqual([]);
    // Refused: said in the dialog, which stays.
    api.failing.set("removeRuntime", { status: 409, error: "runtime claude-2 has 1 live run" });
    await user.click(within(ask).getByRole("button", { name: "Remove" }));
    expect((await within(ask).findByRole("alert")).textContent).toContain("has 1 live run");
    api.failing.delete("removeRuntime");
    await user.click(within(ask).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(line("claude-2")).toBeNull());
    expect(sent(api, "removeRuntime").at(-1)).toEqual({ type: "removeRuntime", name: "claude-2", ...at });
  });

  it("switches the bots that are free, after saying what they lose", async () => {
    const api = server();
    const { user } = await open(api);
    await user.click(button("Switch 2 bots…"));
    expect(within(pane()).getByRole<HTMLInputElement>("checkbox", { name: /scout/ }).disabled).toBe(true);
    expect(pane().textContent).toContain("working now, switch it when it is done");
    expect(pane().textContent).toContain("harbor starts over with a fresh session, which cannot be undone");
    expect(sent(api, "editBot")).toEqual([]);
    api.failing.set("editBot", { status: 409, error: "harbor just started" });
    await user.click(button("Switch 1 bot to Claude 1"));
    expect((await within(pane()).findByRole("alert")).textContent).toBe("harbor was not switched: harbor just started");
    api.failing.delete("editBot");
    await user.click(button("Switch 1 bot to Claude 1"));
    await waitFor(() => expect(pane().dataset.page).toBe("list"));
    expect(api.bots.map((b) => `${b.name}:${b.agent}`)).toEqual(["atlas:claude-1", "harbor:claude-1", "scout:claude-2"]);
  });
});

describe("logging in", () => {
  it("by the provider's page: opens it, shows the code, and finishes by itself", async () => {
    const api = server();
    const { user } = await open(api);
    await user.click(button("Log in Codex 1"));
    expect(document.activeElement?.textContent).toBe("Log in Codex 1");
    expect((await within(pane()).findByTestId("device-code")).textContent).toBe("WDXJ-9K4P");
    await user.click(button("Open sign-in page ↗"));
    await waitFor(() => expect(sent(api, "openExternal")).toEqual(["https://auth.openai.com/codex/device"]));
    expect(pane().textContent).toContain("Waiting for the sign-in… 14 min left");
    expect(pane().textContent).toContain("The login stays on office-mini. The server never sees it.");
    api.settleLogin("codex-1", true);
    await news(api);
    await waitFor(() => expect(pane().dataset.page).toBe("list"));
    expect(line("codex-1").dataset.group).toBe("working");
  });

  it("by a key: sealed to the node's key, which is shown, and gone when the page closes", async () => {
    const api = server();
    const { user } = await open(api);
    await user.click(button("Log in Codex 1"));
    await user.click(await within(pane()).findByRole("button", { name: "Use an API key instead" }));
    const key = `sk-${"k".repeat(24)}`;
    await user.type(await within(pane()).findByLabelText("API key"), key);
    expect(within(pane()).getByTestId("sealed-note").textContent).toMatch(/^Locked on this Mac so only office-mini can open it\. Key [0-9a-f]{4} [0-9a-f]{4}…[0-9a-f]{4}$/);
    // Left and come back: nothing typed is kept.
    await user.click(button("Runtimes"));
    await user.click(button("Log in Codex 1"));
    await user.click(await within(pane()).findByRole("button", { name: "Use an API key instead" }));
    const again = await within(pane()).findByLabelText<HTMLInputElement>("API key");
    expect(again.value).toBe("");
    await user.type(again, key);
    await user.click(button("Connect"));
    await waitFor(() => expect(api.submitted).toMatchObject([{ runtime: "codex-1", values: { secret: key } }]));
    expect(JSON.stringify([api.calls, api.sealedSent, { ...localStorage }])).not.toContain(key);
    expect(document.body.innerHTML).not.toContain(key);
  });

  it("asks before it uses a node key that changed", async () => {
    const api = server();
    const { user } = await open(api);
    await user.click(button("Log in Codex 1"));
    await user.click(await within(pane()).findByRole("button", { name: "Use an API key instead" }));
    await within(pane()).findByLabelText("API key");
    const known = Object.keys(localStorage).find((k) => k.startsWith("sealed-form:key:"))!;
    localStorage.setItem(known, "SHA256:0000 1111 2222 3333");
    await user.click(button("Runtimes"));
    await user.click(button("Log in Codex 1"));
    await user.click(await within(pane()).findByRole("button", { name: "Use an API key instead" }));
    expect((await within(pane()).findByTestId("login-key-changed")).textContent).toContain("The key of office-mini changed");
    expect(within(pane()).queryByLabelText("API key")).toBeNull();
    await user.click(button("Use the new key"));
    expect(within(pane()).getByLabelText("API key")).toBeTruthy();
    expect(localStorage.getItem(known)).not.toContain("0000 1111");
  });

  it("a login on top of a working one says only if it fails", async () => {
    const api = server();
    const { user } = await open(api);
    await menu(user, "Claude 1", "Log in again…");
    await user.type(await within(pane()).findByLabelText("Code from Claude 1"), "a-code");
    api.probeFails = true;
    // The runtime itself goes on with the login it has.
    await user.click(button("Finish signing in"));
    await news(api);
    expect((await within(pane()).findByTestId("login-problem")).textContent).toContain("Claude 1 did not accept the code");
  });
});

describe("adding one", () => {
  it("installs its program first, then logs in; it can be given up", async () => {
    const api = server();
    api.notInstalled.add("antigravity");
    const { user } = await open(api);
    await user.click(button("+ Add runtime"));
    await user.click(within(pane()).getByRole("combobox", { name: "Tool" }));
    await user.click(await screen.findByRole("option", { name: "Antigravity" }));
    expect(pane().textContent).toContain("Antigravity is not on office-mini yet. It is installed first.");
    expect(sent(api, "addRuntime")).toEqual([]);
    await user.click(button("Install and log in"));
    await waitFor(() => expect(sent(api, "installRuntime")).toEqual(["antigravity"]));
    api.finishInstall("antigravity");
    await news(api);
    expect(await within(pane()).findByLabelText("Code from Antigravity 1")).toBeTruthy();
    expect(sent(api, "addRuntime")).toEqual(["antigravity"]);
    await user.click(button("Cancel add"));
    await waitFor(() => expect(pane().dataset.page).toBe("list"));
    expect(sent(api, "cancelAddRuntime")).toEqual([{ type: "cancelAddRuntime", name: "antigravity-1", node: "office-mini" }]);
    expect(api.runtimes.some((r) => r.harness === "antigravity")).toBe(false);
  });

  it("adds a second one beside one that waits for a login, and again after a first login that failed", async () => {
    const api = server();
    const { user } = await open(api);
    await user.click(button("+ Add runtime"));
    await user.click(within(pane()).getByRole("combobox", { name: "Tool" }));
    await user.click(await screen.findByRole("option", { name: "Codex" }));
    await user.click(button("Add and log in"));
    await within(pane()).findByTestId("device-code");
    expect(sent(api, "loginRuntime")).toEqual(["codex-3"]);
    api.settleLogin("codex-3", false);
    await news(api);
    expect((await within(pane()).findByTestId("login-problem")).textContent).toContain("invalid credentials");
    await user.click(button("Try again"));
    await within(pane()).findByTestId("device-code");
    expect(sent(api, "addRuntime")).toEqual(["codex", "codex"]);
    expect(sent(api, "loginRuntime")).toEqual(["codex-3", "codex-3"]);
  });

  it("left in the middle, it stays listed until it is logged in or cancelled", async () => {
    const api = server();
    api.runtimes.push(runtimeOf("codex", "codex-3", false));
    const { user } = await open(api);
    expect(line("codex-3").textContent).toContain("waits for its first login");
    await menu(user, "Codex 3", "Cancel add");
    expect(sent(api, "cancelAddRuntime")).toHaveLength(1);
    await waitFor(() => expect(line("codex-3")).toBeNull());
  });
});

describe("what must not happen by itself", () => {
  const two = (api: MockApi) => {
    api.nodes = [
      { name: "office-mini", state: "active", connected: true },
      { name: "studio", state: "active", connected: true },
    ] as typeof api.nodes;
    api.nodeRuntimes.set("studio", [rt("claude-code", "claude-1")]);
  };

  it("an add stays on the node it was pressed for when that one goes away", async () => {
    const api = server();
    two(api);
    const { user } = await open(api);
    await user.click(button("+ Add runtime"));
    await user.click(button("Add and log in"));
    await waitFor(() => expect(sent(api, "loginRuntime")).toHaveLength(1));
    api.nodes = [{ ...api.nodes[0], connected: false }, api.nodes[1]];
    await news(api);
    expect(pane().textContent).toContain("office-mini");
    api.nodes = [{ ...api.nodes[0], connected: true }, api.nodes[1]];
    await news(api);
    expect(sent(api, "addRuntime")).toHaveLength(1);
    expect(sent(api, "loginRuntime")).toHaveLength(1);
  });

  it("a login page asked for opens once, not on the way back to Runtimes", async () => {
    const api = server();
    const { user } = await open(api);
    await act(async () => requestRuntimes({ k: "login", name: "codex-1", node: "office-mini" }));
    await within(pane()).findByTestId("device-code");
    const nav = rail(screen.getByRole("dialog", { name: "Settings" }));
    await user.click(within(nav).getByRole("button", { name: "Connection" }));
    await user.click(within(nav).getByRole("button", { name: "Runtimes" }));
    await settle();
    expect(pane().dataset.page).toBe("list");
    expect(sent(api, "loginRuntime")).toHaveLength(1);
  });

  it("a login opened offline waits for a press", async () => {
    const api = server();
    const { user } = await open(api);
    await act(async () => api.setConn({ status: "offline" }));
    await act(async () => requestRuntimes({ k: "login", name: "codex-1", node: "office-mini" }));
    expect((await within(pane()).findByRole<HTMLButtonElement>("button", { name: "Continue" })).disabled).toBe(true);
    await act(async () => api.setConn({ status: "connected" }));
    await news(api);
    expect(sent(api, "loginRuntime")).toEqual([]);
    await user.click(button("Continue"));
    await within(pane()).findByTestId("device-code");
    expect(sent(api, "loginRuntime")).toHaveLength(1);
  });

  it("a login asked for before its node has answered waits for it, and is not taken as done", async () => {
    const api = server();
    two(api);
    api.nodeRuntimes.set("studio", null);
    await open(api);
    await act(async () => requestRuntimes({ k: "login", name: "claude-1", node: "studio" }));
    expect((await within(pane()).findByRole("alert")).textContent).toContain("studio could not be read");
    expect(sent(api, "loginRuntime")).toEqual([]);
    api.nodeRuntimes.set("studio", [rt("claude-code", "claude-1")]);
    await news(api);
    // It works already: only the owner's sign-in ends the page.
    await within(pane()).findByLabelText("Code from Claude 1");
    expect(sent(api, "loginRuntime")).toHaveLength(1);
    await news(api);
    expect(pane().dataset.page).toBe("login");
  });

  it("a login asked for as Settings opens starts with that press", async () => {
    const api = server();
    const { user } = await open(api);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByTestId("runtimes")).toBeNull());
    await act(async () => requestRuntimes({ k: "login", name: "codex-1", node: "office-mini" }));
    await within(await screen.findByTestId("runtimes")).findByTestId("device-code");
    expect(within(pane()).queryByRole("button", { name: "Continue" })).toBeNull();
  });

  it("a switch that is left in the middle says who stayed", async () => {
    const api = server();
    api.bots = api.bots.map((b) => ({ ...b, live_run: null }));
    const { user } = await open(api);
    await user.click(button("Switch 2 bots…"));
    api.holding.add("editBot");
    await user.click(button("Switch 2 bots to Claude 1"));
    // A bot in the window cannot leave it.
    expect(button("Runtimes").dataset.command).toBe("runtime.manage");
    await user.click(button("Runtimes"));
    api.holding.delete("editBot");
    await act(async () => api.release());
    await settle();
    expect((await screen.findAllByText("1 of 2 bots now on Claude 1")).length).toBeGreaterThan(0);
    expect(screen.getAllByText("The other one stays on Claude 2.").length).toBeGreaterThan(0);
    expect(sent(api, "editBot")).toHaveLength(1);
  });

  it("the runtime picked to switch to never changes without a press", async () => {
    const api = server();
    api.runtimes.push(rt("claude-code", "claude-3", { uses: ["backup of harbor"] }));
    const { user } = await open(api);
    await user.click(button("Switch 2 bots…"));
    await user.click(within(pane()).getByRole("combobox", { name: "Switch to" }));
    await user.click(await screen.findByRole("option", { name: "Claude 3" }));
    expect(pane().textContent).toContain("Claude 3 is the backup of harbor, who then has none.");
    api.runtimes = api.runtimes.filter((r) => r.name !== "claude-3");
    await news(api);
    expect(button("Switch").disabled).toBe(true);
  });

  it("a bot that lives on another node is not one this runtime's removal or switch is about", async () => {
    const api = server();
    two(api);
    api.nodeRuntimes.set("studio", [rt("claude-code", "claude-1", { uses: ["primary of atlas, mason"] })]);
    api.bots = [botOf("atlas", { allowed_nodes: ["node:office-mini", "node:studio"] }), botOf("mason", { allowed_nodes: ["node:studio"] })];
    const { user } = await open(api);
    const row = pane().querySelectorAll<HTMLElement>('[data-runtime="claude-1"]')[1];
    await waitFor(() => expect(row.textContent).toContain("1 bot"));
    await user.click(within(row).getByRole("button", { name: /^Actions/ }));
    await user.click(await screen.findByRole("menuitem", { name: "Remove…" }));
    expect((await screen.findByRole("alertdialog")).textContent).toContain("mason runs on it and stops answering unless a backup takes over. atlas can no longer fall back to it.");
  });
});

describe("when the server does not take it", () => {
  it("a key that may not change bots keeps the runtime actions", async () => {
    const api = server();
    const { user } = await open(api);
    api.failing.set("editBot", { status: 403, error: "missing_perm bot.control" });
    await user.click(button("Switch 2 bots…"));
    await user.click(button("Switch 1 bot to Claude 1"));
    expect((await within(pane()).findByRole("alert")).textContent).toBe("harbor was not switched: not allowed with this key");
    await user.click(button("Runtimes"));
    expect(button("Switch 2 bots…").disabled).toBe(true);
    expect(button("Log in Codex 1").disabled).toBe(false);
    expect(within(pane()).getByTestId("runtimes-denied").textContent).toBe("This key may not switch bots.");
  });

  it("offline: the last data stays with its age, every write is off, also when opened again", async () => {
    const api = server();
    const { user } = await open(api);
    await within(pane()).findByRole("button", { name: "Log in Codex 1" });
    await act(async () => api.setConn({ status: "offline" }));
    await settle();
    expect((await within(pane()).findByTestId("runtimes-offline")).textContent).toBe("Offline · last updated just now");
    const writes = () => ["Log in Codex 1", "Switch 2 bots…", "Retry Codex 2", "+ Add runtime"].map((n) => button(n).disabled);
    expect(writes()).toEqual([true, true, true, true]);
    await user.click(button("Actions for Claude 1"));
    const items = await screen.findAllByRole("menuitem");
    expect(items.filter((i) => i.getAttribute("aria-disabled") !== "true").map((i) => i.textContent)).toEqual(["Details"]);
    await user.keyboard("{Escape}");
    const before = api.calls.length;
    await act(async () => requestRuntimes());
    await settle();
    expect(line("codex-1")).toBeTruthy();
    expect(api.calls.slice(before).filter((c) => /Runtime$|editBot/.test(c.method))).toEqual([]);
  });

  it("without permission: the actions are off, with the reason", async () => {
    const api = server();
    const { user } = await open(api);
    api.failing.set("retryRuntime", { status: 403, error: "missing_perm runtime.manage" });
    await user.click(button("Retry Codex 2"));
    expect((await within(pane()).findByTestId("runtimes-denied")).textContent).toBe("The key this app signed in with may look at runtimes, not change them.");
    expect(button("Retry Codex 2").disabled).toBe(true);
    expect(button("Log in Codex 1").disabled).toBe(true);
  });

  it("a server without the route: that action is gone, the others stay", async () => {
    const api = server();
    const { user } = await open(api);
    api.missingRoutes.add("retryRuntime");
    await user.click(button("Retry Codex 2"));
    await waitFor(() => expect(within(pane()).queryByRole("button", { name: /^Retry/ })).toBeNull());
    expect(button("Log in Codex 1").disabled).toBe(false);
  });

  it("a server or node that takes no names or no changes shows no control for them", async () => {
    const api = server();
    api.runtimesExtra = { managed: false };
    await open(api);
    expect(within(line("codex-1")).queryByRole("button", { name: /Log in/ })).toBeNull();
  });
});

describe("the way there", () => {
  it("a bot may open a runtime's page, never press what changes it", async () => {
    const api = server();
    await open(api);
    expect(clickControl({ command: "runtime.manage", label: "Retry Codex 2" })).toMatchObject({ ok: false, error: { status: 403, code: "rc_denied" } });
    // What bots may click carries its own command; no write is among them.
    const manage = [...pane().querySelectorAll<HTMLElement>("button")].filter((b) => /Log in|Retry|Check|Install|Remove|Save|Upgrade/.test(b.getAttribute("aria-label") ?? b.textContent ?? ""));
    expect(manage.length).toBeGreaterThan(1);
    expect(manage.map((b) => b.dataset.command)).toEqual(manage.map(() => "runtime.manage"));
  });

  it("⌘K finds each view: a runtime, its login, its bots' switch and adding one", () => {
    const nodes = [{ name: "office-mini", title: "office-mini", online: true, error: null, view: { runtimes: server().runtimes, harnesses: [], not_installed: [], clis: {}, failed_logins: {}, managed: true } }];
    const found = (q: string) => cmdkRuntimeItems(q, rowsOf(nodes)).map((i) => [i.label, i.page?.k]);
    expect(found("codex 1")).toEqual([
      ["Codex 1", "detail"],
      ["Log in Codex 1", "login"],
    ]);
    expect(found("log in")).toEqual([["Log in Codex 1", "login"]]);
    expect(found("log in claude 1")).toEqual([["Log in Claude 1", "login"]]);
    expect(found("switch claude 2")).toEqual([["Switch bots of Claude 2", "switch"]]);
    expect(found("add runtime")).toEqual([["Add runtime", "add"]]);
    expect(found("runtimes").map(([, k]) => k)).toEqual(["detail", "detail", "detail", "detail"]);
    expect(found("co")).toEqual([]);
  });
});
