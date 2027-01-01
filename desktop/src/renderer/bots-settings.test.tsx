// @vitest-environment jsdom
/**
 * Settings → Bots and the side panel's menu over the real App on a mock
 * server: every action as the server gets it, what is said before one that
 * stops work or cannot be undone, a text changed meanwhile, the Telegram
 * token, and what happens offline, without permission and on a server
 * without a route.
 */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import type { Service, Task, TaskRun } from "@axe-os/api-types";
import { ToastProvider } from "@axe-os/ui";
import type { RuntimeReport } from "../shared/api-types";
import { botOf, MockApi, runtimeOf } from "../test/mock-api";
import { mountApp, settle } from "../test/render";
import { inspect, openSettings, rail } from "../test/settings";
import { AxeContext } from "./api";
import { draftKey, drafts, forgetBotDrafts, moveDrafts } from "./bot-drafts";
import { forgetRefusals } from "./bot-writes";
import { forgetBots } from "./bots-data";
import { cmdkBotItems } from "./components/cmdk";
import { useBotActions } from "./components/bot-actions";
import { createHud, HudContext } from "./hud-store";
import { clickControl } from "./rc-click";
import { forgetRuntimes } from "./runtimes-data";

const TOKEN = "123456789:AAExampleTokenThatIsLongEnough_0123456";
const rt = (harness: string, name: string, more: Partial<RuntimeReport> = {}): RuntimeReport => ({ ...runtimeOf(harness, name, true), ...more });
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();

function server(): MockApi {
  const api = new MockApi();
  api.nodes = [
    { name: "office-mini", state: "active", connected: true },
    { name: "studio", state: "active", connected: true },
  ] as typeof api.nodes;
  const home = { allowed_nodes: ["node:office-mini"] };
  api.bots = [botOf("cos", home), botOf("harbor", { ...home, live_run: 7 }), botOf("scout", { ...home, state: "paused" }), botOf("juniper", { ...home, archived: true, state: "paused", archived_at: ago(9000) })];
  api.runtimesExtra = { managed: true };
  const all = [rt("claude-code", "claude-1"), rt("codex", "codex-1")];
  api.nodeRuntimes.set("office-mini", all);
  api.nodeRuntimes.set("studio", all);
  api.botRuns = [{ id: 7, source: "bot", bot: "harbor", context: "axe_chat:1", live: true, started_at: ago(6), node: "office-mini" }] as unknown as typeof api.botRuns;
  api.botDetails.set("cos", { identity: "Keeps the shop running.", conduct: "Asks first.", labels: ["shop"], repos: ["web-shop"] });
  return api;
}
async function open(api: MockApi, name?: string, part?: string) {
  const app = mountApp(api);
  await openSettings(app.user);
  await app.user.click(within(rail(screen.getByRole("dialog", { name: "Settings" }))).getByRole("button", { name: "Bots" }));
  await settle();
  if (name) await app.user.click(await waitFor(() => line(name).querySelector<HTMLElement>("[data-control=bot-open]")!));
  if (part) await app.user.click(await waitFor(() => pane().querySelector<HTMLElement>(`[data-part=${part}]`)!));
  await settle();
  return app;
}
type User = Awaited<ReturnType<typeof open>>["user"];
const pane = () => screen.getByTestId("bots");
const line = (name: string) => pane().querySelector<HTMLElement>(`[data-bot="${name}"]`)!;
const button = (name: string | RegExp, at: HTMLElement = pane()) => within(at).getByRole<HTMLButtonElement>("button", { name });
const title = () => within(pane()).getByRole("heading", { level: 2 }).textContent;
const sent = (api: MockApi, method: string) => api.calls.filter((c) => c.method === method).map((c) => c.args[0]);
const ask = () => screen.findByRole("alertdialog");
const confirm = async (user: User, name: string) => {
  const dialog = await ask();
  await waitFor(() => expect(within(dialog).getByRole("button", { name }).getAttribute("aria-disabled")).not.toBe("true"));
  await user.click(within(dialog).getByRole("button", { name }));
  await settle();
};
const menu = async (user: User, name: string | RegExp, item: string) => {
  await user.click(button(name));
  await user.click(await screen.findByRole("menuitem", { name: item }));
  await settle();
};
const news = async (api: MockApi) => {
  await act(async () => api.emit({ type: "topics_changed", seq: 1, topics: ["bots", "node", "runtimes"] }));
  await settle();
};

beforeEach(() => {
  forgetRuntimes();
  forgetBots();
  forgetBotDrafts();
  forgetRefusals();
  localStorage.clear();
});

describe("the list", () => {
  it("shows what each does now, its runtime and node, and the archived ones behind one line", async () => {
    const { user } = await open(server());
    await waitFor(() => expect(line("harbor").textContent).toContain("Working in a chat · 6m · office-mini"));
    expect(line("harbor").textContent).toContain("Claude 1");
    expect(line("scout").textContent).toContain("Paused");
    expect(line("cos").textContent).toContain("Idle");
    expect(line("juniper")).toBeNull();
    await user.click(button(/^Archived/));
    expect(title()).toBe("Archived");
    expect(line("juniper").textContent).toMatch(/Archived /);
  });

  it("brings an archived bot back at once", async () => {
    const api = server();
    const { user } = await open(api);
    await user.click(button(/^Archived/));
    await user.click(button("Bring back juniper"));
    expect(sent(api, "unarchiveBot")).toEqual([{ type: "unarchiveBot", bot: "juniper" }]);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await waitFor(() => expect(line("juniper")).toBeNull());
  });
});

describe("what stops work", () => {
  it("says which run a pause ends, and sends nothing on Cancel", async () => {
    const api = server();
    const { user } = await open(api, "harbor");
    await user.click(button("Pause"));
    const dialog = await ask();
    await waitFor(() => expect(dialog.textContent).toContain("Ends its run in a chat (6m) now."));
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(sent(api, "pauseBot")).toEqual([]);
    await user.click(button("Pause"));
    await confirm(user, "Pause harbor");
    expect(sent(api, "pauseBot")).toEqual([{ type: "pauseBot", bot: "harbor" }]);
    // Resuming stops nothing, so it does not ask.
    await user.click(await waitFor(() => button("Resume")));
    expect(sent(api, "resumeBot")).toEqual([{ type: "resumeBot", bot: "harbor" }]);
  });

  it("stops a run after asking; what it owns as a task goes on and is said", async () => {
    const api = server();
    api.tasks.set(4, { id: 4, title: "Count", state: "in_progress", owner: "bot:harbor" } as unknown as Task);
    api.runs = [{ id: 9, source: "task", task_id: 4, live: true, started_at: ago(3), node: "office-mini" } as unknown as TaskRun];
    const { user } = await open(api, "harbor");
    await user.click(button("Stop run"));
    const dialog = await ask();
    await waitFor(() => expect(dialog.textContent).toContain("Its running task #4 goes on."));
    await confirm(user, "Stop run");
    expect(sent(api, "stopBot")).toEqual([{ type: "stopBot", bot: "harbor" }]);
  });

  it("resets a session after saying it cannot be undone, never under a run", async () => {
    const api = server();
    const { user } = await open(api, "cos");
    await menu(user, "More actions for cos", "Reset session…");
    expect((await ask()).textContent).toContain("This cannot be undone.");
    await confirm(user, "Reset session");
    expect(sent(api, "resetBot")).toEqual([{ type: "resetBot", bot: "cos" }]);
    await user.click(button("Bots"));
    await user.click(line("harbor").querySelector<HTMLElement>("[data-control=bot-open]")!);
    await menu(user, "More actions for harbor", "Reset session…");
    const dialog = await ask();
    expect(dialog.textContent).toContain("harbor is working right now.");
    expect(within(dialog).getByRole("button", { name: "Reset session" }).getAttribute("aria-disabled")).toBe("true");
  });

  it("archives only once its open work has a taker", async () => {
    const api = server();
    api.tasks.set(4, { id: 4, title: "Count", state: "pending", owner: "bot:cos" } as unknown as Task);
    const { user } = await open(api);
    await menu(user, "Actions for cos", "Archive…");
    const dialog = await ask();
    await waitFor(() => expect(dialog.textContent).toContain("It owns 1 open task (#4). Another bot has to take that over."));
    expect(within(dialog).getByRole("button", { name: "Archive cos" }).getAttribute("aria-disabled")).toBe("true");
    await user.click(within(dialog).getByRole("combobox", { name: "Give its open work to" }));
    // Not itself, not an archived one.
    expect((await screen.findAllByRole("option")).map((o) => o.textContent)).toEqual(["Give it to…", "harbor", "scout"]);
    await user.click(screen.getByRole("option", { name: "harbor" }));
    await confirm(user, "Give to harbor and archive");
    expect(sent(api, "archiveBot")).toEqual([{ type: "archiveBot", bot: "cos", transferTo: "harbor" }]);
    await waitFor(() => expect(line("cos")).toBeNull());
  });

  it("moves a bot after saying what ends, and adds a node without asking", async () => {
    const api = server();
    const { user } = await open(api, "harbor", "nodes");
    await user.click(within(pane()).getByRole("checkbox", { name: "May also work on studio" }));
    await user.click(button("Save"));
    await settle();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(sent(api, "editBot")).toEqual([{ type: "editBot", bot: "harbor", edit: { allow_nodes: ["studio"] } }]);
    api.bots.find((b) => b.name === "harbor")!.allowed_nodes = ["node:office-mini"];
    await news(api);
    await user.click(pane().querySelector<HTMLElement>("[data-part=nodes]")!);
    await user.click(within(pane()).getByRole("radio", { name: "Lives on studio" }));
    await user.click(await waitFor(() => button("Move…")));
    const dialog = await ask();
    expect(dialog.textContent).toContain("Ends its run in a chat (6m) now.");
    expect(dialog.textContent).toContain("harbor starts over on studio with a fresh session, which cannot be undone");
    await confirm(user, "Move");
    expect(sent(api, "editBot")[1]).toEqual({ type: "editBot", bot: "harbor", edit: { node: "studio", stop: true } });
  });
});

describe("a node that is away and may still run a service", () => {
  const away = () => {
    const api = server();
    api.bots.find((b) => b.name === "harbor")!.live_run = null;
    api.services = [{ name: "web-shop", bot: "harbor", enabled: true, command: "serve", restart: "always", node: "office-mini", status: { state: "running", restarts: 0, failures: 0 }, created_at: "", updated_at: "", may_still_run: "office-mini" } as Service];
    return api;
  };

  it("says that it would run twice, and sends the owner's word only after that", async () => {
    const api = away();
    const { user } = await open(api, "harbor", "nodes");
    await user.click(within(pane()).getByRole("radio", { name: "Lives on studio" }));
    await user.click(await waitFor(() => button("Move…")));
    expect((await ask()).textContent).toContain("office-mini is offline and may still run web-shop. If so, it runs twice until office-mini is back.");
    expect(sent(api, "editBot")).toEqual([]);
    await confirm(user, "Move anyway");
    expect(sent(api, "editBot")).toEqual([{ type: "editBot", bot: "harbor", edit: { node: "studio", stop: true, old_node_stopped: true } }]);
  });

  it("keeps the risk apart from what the move does, and says where the bot lives until it moved", async () => {
    const { user } = await open(away(), "harbor", "nodes");
    const livesHere = () => [...pane().querySelectorAll("label")].filter((l) => l.textContent.includes("Lives here")).map((l) => within(l).getByRole("radio").getAttribute("aria-label"));
    expect(livesHere()).toEqual(["Lives on office-mini"]);
    await user.click(within(pane()).getByRole("radio", { name: "Lives on studio" }));
    expect(livesHere()).toEqual(["Lives on office-mini"]);
    await user.click(await waitFor(() => button("Move…")));
    const dialog = await ask();
    expect(within(dialog).getByRole("note").textContent).toMatch(/^office-mini is offline .*Only go on if you know that it stopped there\.$/);
    expect(within(dialog).getAllByRole("listitem").map((l) => l.textContent)).toEqual([
      "Ends its run in a chat (6m) now.",
      "harbor starts over on studio with a fresh session, which cannot be undone.",
      "Files it only has on office-mini stay there.",
      "Its service web-shop moves along and restarts on studio.",
      "Its tunnels on office-mini close.",
      "Notes, chats and history stay.",
    ]);
    await confirm(user, "Move anyway");
  });

  it("no such service: the question and the edit are as before", async () => {
    const api = away();
    delete api.services[0]!.may_still_run;
    const { user } = await open(api, "harbor", "nodes");
    await user.click(within(pane()).getByRole("radio", { name: "Lives on studio" }));
    await user.click(await waitFor(() => button("Move…")));
    expect((await ask()).textContent).not.toContain("may still run");
    await confirm(user, "Move");
    expect(sent(api, "editBot")).toEqual([{ type: "editBot", bot: "harbor", edit: { node: "studio", stop: true } }]);
  });
});

describe("a part opened again right after Save, on a server that is slow to read", () => {
  const box = (name: string) => within(pane()).getByRole<HTMLInputElement>("checkbox", { name }).checked;
  const radio = (name: RegExp) => within(pane()).getByRole<HTMLInputElement>("radio", { name }).checked;
  it.each([
    { part: "nodes", heading: "Nodes", change: (u: User) => u.click(within(pane()).getByRole("checkbox", { name: "May also work on studio" })), save: "Save", saved: () => box("May also work on studio") },
    { part: "backup", heading: "Backup", change: (u: User) => u.click(within(pane()).getByRole("radio", { name: /^Codex 1/ })), save: "Change backup", saved: () => radio(/^Codex 1/) },
    { part: "identity", heading: "Identity", change: (u: User) => u.type(within(pane()).getByRole("textbox"), " Also at night."), save: "Save", saved: () => within(pane()).getByRole<HTMLTextAreaElement>("textbox").value.endsWith("Also at night.") },
  ])("$part: has the saved value", async ({ part, heading, change, save, saved }) => {
    const api = server();
    const { user } = await open(api, "cos", part);
    const again = async () => {
      if (title() !== heading) await user.click(pane().querySelector<HTMLElement>(`[data-part=${part}]`)!);
    };
    await change(user);
    // The check before a text is written is a read too: only those after the write are slow.
    const manage = api.manage.bind(api);
    api.manage = (a) => {
      for (const read of ["listBots", "getBot"]) api.holding.add(read);
      return manage(a);
    };
    await user.click(button(save));
    await settle();
    expect(sent(api, "editBot")).toHaveLength(1);
    await again();
    expect(saved()).toBe(true);
    api.holding.clear();
    api.release();
    await waitFor(() => expect(title()).toBe("cos"));
    await again();
    expect(saved()).toBe(true);
    expect(button(save).disabled).toBe(true);
  });
});

it("a label typed while the last one is still being saved stays", async () => {
  const api = server();
  const { user } = await open(api, "cos", "labels");
  const input = within(pane()).getByRole<HTMLInputElement>("textbox", { name: "New label" });
  await user.type(input, "gpu");
  api.holding.add("listBots");
  await user.click(button("Add"));
  await waitFor(() => expect(within(pane()).getByText("gpu")).toBeTruthy());
  await user.clear(input);
  await user.type(input, "lab");
  api.holding.clear();
  api.release();
  await waitFor(() => expect(button("Add").getAttribute("aria-busy")).not.toBe("true"));
  await settle();
  expect(input.value).toBe("lab");
  await user.click(button("Add"));
  await settle();
  expect(input.value).toBe("");
  expect(sent(api, "editBot")).toHaveLength(2);
});

describe("when what it stops is not known", () => {
  it("two nodes with one title: the move still asks, and tells them apart", async () => {
    const api = server();
    const twin = "0f9c1e52-1111-4222-8333-444455556666";
    api.nodes = ["9bdededb-1111-4222-8333-444455556666", twin].map((name) => ({ ...api.nodes[0]!, name, host: "mac-mini" }));
    for (const n of api.nodes) api.nodeRuntimes.set(n.name, api.nodeRuntimes.get("studio")!);
    api.bots.find((b) => b.name === "harbor")!.allowed_nodes = [`node:${api.nodes[0]!.name}`];
    const { user } = await open(api, "harbor", "nodes");
    await user.click(within(pane()).getByRole("radio", { name: "Lives on mac-mini (0f9c1e52)" }));
    await user.click(await waitFor(() => button("Move…")));
    const dialog = await ask();
    expect(dialog.textContent).toContain("Ends its run in a chat (6m) now.");
    expect(dialog.textContent).toContain("starts over on mac-mini (0f9c1e52) with a fresh session");
    expect(sent(api, "editBot")).toEqual([]);
  });

  it("does not move a bot whose services could not be read", async () => {
    const api = server();
    api.failing.set("services.list", { status: 500, error: "internal" });
    const { user } = await open(api, "cos", "nodes");
    await user.click(within(pane()).getByRole("radio", { name: "Lives on studio" }));
    await waitFor(() => expect(pane().textContent).toContain("cos's services could not be read"));
    expect(button("Move…").disabled).toBe(true);
  });
});

describe("what a bot is", () => {
  it("changes the runtime, but not under a run", async () => {
    const api = server();
    const { user } = await open(api, "cos", "runtime");
    await user.click(within(pane()).getByRole("radio", { name: /Codex 1/ }));
    await user.click(button("Change runtime"));
    await settle();
    expect(sent(api, "editBot")).toEqual([{ type: "editBot", bot: "cos", edit: { agent: "codex-1" } }]);
    await user.click(button("Bots"));
    await user.click(line("harbor").querySelector<HTMLElement>("[data-control=bot-open]")!);
    await user.click(await waitFor(() => pane().querySelector<HTMLElement>("[data-part=runtime]")!));
    await user.click(within(pane()).getByRole("radio", { name: /Codex 1/ }));
    expect(pane().textContent).toContain("harbor is working right now.");
    expect(button("Change runtime").disabled).toBe(true);
  });

  it("changes the backup, labels, repos and the reminder", async () => {
    const api = server();
    const { user } = await open(api, "cos", "backup");
    await user.click(within(pane()).getByRole("radio", { name: /Codex 1/ }));
    await user.click(button("Change backup"));
    await settle();
    await user.click(await waitFor(() => pane().querySelector<HTMLElement>("[data-part=labels]")!));
    await user.type(within(pane()).getByRole("textbox", { name: "New label" }), "north{Enter}");
    await settle();
    await user.click(button("Remove shop"));
    await settle();
    await user.click(button("cos"));
    await user.click(pane().querySelector<HTMLElement>("[data-part=repos]")!);
    await user.click(button("Remove web-shop"));
    await settle();
    await user.click(button("cos"));
    await user.click(within(pane()).getByRole("combobox", { name: "Remind it in a long run" }));
    await user.click(await screen.findByRole("option", { name: "Reminder after 20 min" }));
    await settle();
    expect(sent(api, "editBot").map((a) => (a as { edit: unknown }).edit)).toEqual([{ backup: "codex-1" }, { add_labels: ["north"] }, { remove_labels: ["shop"] }, { repos: [] }, { nudge_after: "1200s" }]);
  });

  it("saves a text; one a bot changed meanwhile is shown, never overwritten", async () => {
    const api = server();
    const { user } = await open(api, "cos", "identity");
    const text = () => within(pane()).getByRole<HTMLTextAreaElement>("textbox", { name: "Identity" });
    fireEvent.change(text(), { target: { value: "Mine." } });
    // The bot writes before the window hears of it: the press is refused.
    api.botDetails.get("cos")!.identity = "Its own.";
    await user.click(button("Save"));
    const box = await within(pane()).findByTestId("bot-text-changed");
    expect(box.textContent).toContain("Its own.");
    expect(text().value).toBe("Mine.");
    expect(sent(api, "editBot")).toEqual([]);
    expect(button("Save").disabled).toBe(true);
    // What was written survives leaving the page.
    await user.click(button("cos"));
    await user.click(pane().querySelector<HTMLElement>("[data-part=identity]")!);
    expect(text().value).toBe("Mine.");
    await user.click(button("Keep mine"));
    await user.click(button("Save"));
    await settle();
    expect(api.botDetails.get("cos")!.identity).toBe("Mine.");
    // The other way: the server's text is taken, and nothing is left to save.
    await user.click(pane().querySelector<HTMLElement>("[data-part=conduct]")!);
    fireEvent.change(within(pane()).getByRole("textbox", { name: "Conduct" }), { target: { value: "Never asks." } });
    api.botDetails.get("cos")!.conduct = "Asks twice.";
    await news(api);
    await user.click(await waitFor(() => button("Use that one")));
    expect(within(pane()).getByRole<HTMLTextAreaElement>("textbox", { name: "Conduct" }).value).toBe("Asks twice.");
    expect(button("Save").disabled).toBe(true);
    expect(sent(api, "editBot")).toHaveLength(1);
  });

  it("renames, and the page follows", async () => {
    const api = server();
    const { user } = await open(api, "cos");
    await menu(user, "More actions for cos", "Rename…");
    const name = await screen.findByRole("textbox", { name: /name/i });
    await user.clear(name);
    await user.type(name, "chief{Enter}");
    await waitFor(() => expect(title()).toBe("chief"));
    expect(sent(api, "renameBot")).toHaveLength(1);
  });

  it("a rename from the side panel keeps what was written; a name the server refuses does not end renaming", async () => {
    const api = server();
    api.chats = [];
    const { user } = await open(api, "cos", "identity");
    fireEvent.change(within(pane()).getByRole("textbox", { name: "Identity" }), { target: { value: "Mine." } });
    expect(drafts.get(draftKey("this-mac", "cos", "identity"))?.text).toBe("Mine.");
    moveDrafts("this-mac", "cos", "chief");
    expect(drafts.get(draftKey("this-mac", "chief", "identity"))?.text).toBe("Mine.");
    moveDrafts("this-mac", "chief", "cos");
    await user.click(button("cos"));
    api.failing.set("renameBot", { status: 403, error: "access is by name, and the rename would change it (x)" });
    await menu(user, "More actions for cos", "Rename…");
    const name = await screen.findByRole("textbox", { name: /name/i });
    await user.clear(name);
    await user.type(name, "chief{Enter}");
    await screen.findByText(/That name would change who may reach what/);
    api.failing.clear();
    await user.clear(name);
    await user.type(name, "boss{Enter}");
    await waitFor(() => expect(title()).toBe("boss"));
    await user.click(pane().querySelector<HTMLElement>("[data-part=identity]")!);
    expect(within(pane()).getByRole<HTMLTextAreaElement>("textbox", { name: "Identity" }).value).toBe("Mine.");
  });
});

describe("Telegram", () => {
  const field = (name = "Bot token") => within(pane()).getByLabelText<HTMLInputElement>(name, { selector: "input" });
  it("connects with a token that goes to its route only, and is gone from the window", async () => {
    const api = server();
    const { user } = await open(api, "cos", "telegram");
    await user.type(field(), "nonsense");
    expect(button("Connect").disabled).toBe(true);
    await user.clear(field());
    await user.click(field());
    await user.paste(TOKEN);
    expect(field().type).toBe("password");
    expect(field().closest("[data-sealed-form]")).toBeTruthy();
    await user.click(button("Connect"));
    await within(pane()).findByRole("region", { name: "Pair your phone" });
    expect(sent(api, "connectTelegram")).toEqual([{ type: "connectTelegram", bot: "cos", token: TOKEN, takeOver: false }]);
    expect(api.calls.filter((c) => JSON.stringify(c.args).includes(TOKEN)).map((c) => c.method)).toEqual(["connectTelegram"]);
    expect(document.documentElement.outerHTML).not.toContain(TOKEN);
    expect([...document.querySelectorAll("input")].some((i) => i.value.includes(TOKEN))).toBe(false);
    expect(JSON.stringify(localStorage)).not.toContain(TOKEN);
    // The link is a key too: masked for bots.
    expect(within(pane()).getByRole("img", { name: "Code to scan with your phone" }).closest("[data-sealed-form]")).toBeTruthy();
  });

  it("changes options at once; turning off and disconnecting ask", async () => {
    const api = server();
    api.botDetails.get("cos")!.telegram = { state: "active" };
    const { user } = await open(api, "cos", "telegram");
    await user.click(within(pane()).getByRole("switch", { name: /Activity line/ }));
    await settle();
    await user.click(within(pane()).getByRole("switch", { name: /Alerts/ }));
    await settle();
    await user.click(button("New link"));
    const again = await within(pane()).findByRole("region", { name: "Pair your phone" });
    await user.click(button("Done", again));
    expect(within(pane()).queryByRole("region", { name: "Pair your phone" })).toBeNull();
    await user.click(button("Turn off…"));
    await confirm(user, "Turn off");
    await user.click(await waitFor(() => button("Turn on")));
    await settle();
    await user.click(button("Disconnect…"));
    expect((await ask()).textContent).toContain("deletes the token and chats");
    await confirm(user, "Disconnect");
    expect(sent(api, "pairTelegram")).toHaveLength(1);
    expect(sent(api, "editTelegram").map((a) => (a as { edit: unknown }).edit)).toEqual([{ options: { thinking_activity: false } }, { ops: true }, { enabled: false }, { enabled: true }]);
    expect(sent(api, "disconnectTelegram")).toEqual([{ type: "disconnectTelegram", bot: "cos" }]);
  });

  it("another Telegram bot's token, or one in use elsewhere, needs a second press", async () => {
    const api = server();
    api.botDetails.get("cos")!.telegram = { state: "active" };
    const { user } = await open(api, "cos", "telegram");
    await user.click(button("Replace…"));
    await user.click(field("New bot token"));
    await user.paste(TOKEN);
    api.failing.set("editTelegram", { status: 409, error: "this token is for a different Telegram bot; pass new_bot to switch" });
    await user.click(button("Replace token"));
    const go = await waitFor(() => button("Switch to it"));
    expect(pane().textContent).toContain("Switching drops the chats of the one before");
    api.failing.clear();
    await user.click(go);
    await settle();
    expect(sent(api, "editTelegram").map((a) => (a as { edit: unknown }).edit)).toEqual([{ token: TOKEN }, { token: TOKEN, new_bot: true }]);
    expect(document.documentElement.outerHTML).not.toContain(TOKEN);
  });
});

describe("New bot", () => {
  it("makes one, opens its chat and closes Settings", async () => {
    const api = server();
    const { user } = await open(api);
    await user.click(button("+ New bot"));
    await user.type(within(pane()).getByRole("textbox", { name: "Name" }), "cos");
    await user.type(within(pane()).getByRole("textbox", { name: "What is it for?" }), "Runs the newsletter");
    await user.click(button("Create bot"));
    // The name is taken: said at the field, and what was typed stays.
    await waitFor(() => expect(within(pane()).getByRole("alert").textContent).toMatch(/taken/));
    await user.clear(within(pane()).getByRole("textbox", { name: "Name" }));
    await user.type(within(pane()).getByRole("textbox", { name: "Name" }), "juno");
    await user.click(button("Create bot"));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull());
    expect(api.bots.some((b) => b.name === "juno")).toBe(true);
  });

  it("without a ready runtime offers its login, and keeps what was typed", async () => {
    const api = server();
    const none = [rt("claude-code", "claude-1", { state: "needs_login", healthy: false })];
    api.nodeRuntimes.set("office-mini", none);
    api.nodeRuntimes.set("studio", []);
    const { user } = await open(api);
    await user.click(button("+ New bot"));
    await user.type(within(pane()).getByRole("textbox", { name: "Name" }), "juno");
    await user.click(await waitFor(() => button("Log in Claude 1")));
    await settle();
    expect(title()).toMatch(/Log in|Claude 1/);
    await user.click(button("New bot"));
    await settle();
    expect(within(pane()).getByRole<HTMLInputElement>("textbox", { name: "Name" }).value).toBe("juno");
  });
});

describe("what a bot runs on", () => {
  it("is its own choice, also when a rule for one channel makes the server name another", async () => {
    const api = server();
    // As the server answers: the record names the runtime of the bot's most exact rule.
    api.bots = api.bots.map((b) => (b.name === "harbor" ? { ...b, agent: "codex-1" } : b));
    const rule = (id: number, match: object, harness: string) => ({ id, match, use: [{ harness }], priority: 0, created_at: ago(9) });
    api.rules = [rule(1, { bot: "harbor" }, "claude-1"), rule(2, { bot: "harbor", channel: "telegram" }, "codex-1")];
    const { user } = await open(api);
    await waitFor(() => expect(line("harbor").textContent).toContain("Claude 1"));
    expect(line("harbor").textContent).not.toContain("Codex 1");
    await user.click(line("harbor").querySelector<HTMLElement>("[data-control=bot-open]")!);
    await waitFor(() => expect(button(/^Runtime/).textContent).toContain("Claude 1"));
    // The server would take Codex 1 and change nothing, so it cannot be picked.
    await user.click(button(/^Runtime/));
    expect(within(pane()).getByRole<HTMLInputElement>("radio", { name: /^Codex 1/ }).disabled).toBe(true);
    expect(pane().textContent).toContain("Codex 1 cannot be chosen here while a rule for only some of harbor's runs names other runtimes. Remove that rule under Routing first.");
  });
});

describe("when the server does not take it", () => {
  it("offline: the last data stays with its age, every write is off and none is kept for later", async () => {
    const api = server();
    const { user } = await open(api, "harbor");
    await user.click(button("Pause"));
    await ask();
    await act(async () => api.setConn({ status: "offline" }));
    await settle();
    // Asked before the connection went: the press sends nothing.
    const dialog = await ask();
    expect(dialog.textContent).toContain("Nothing is sent, now or later.");
    expect(within(dialog).getByRole("button", { name: "Pause harbor" }).getAttribute("aria-disabled")).toBe("true");
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect((await within(pane()).findByTestId("bots-offline")).textContent).toMatch(/^Offline · last updated/);
    expect(pane().textContent).toContain("Claude 1");
    expect(["Pause", "Stop run", "Open chat"].map((n) => button(n).disabled)).toEqual([true, true, true]);
    await act(async () => api.setConn({ status: "connected" }));
    await settle();
    expect(sent(api, "pauseBot")).toEqual([]);
    expect(button("Pause").disabled).toBe(false);
  });

  it("without permission: that action is off with the reason, the others stay", async () => {
    const api = server();
    api.failing.set("pauseBot", { status: 403, error: "missing_perm bot.control" });
    const { user } = await open(api, "harbor");
    await user.click(button("Pause"));
    await confirm(user, "Pause harbor");
    expect((await ask()).textContent).toContain("The key this app signed in with may not pause bots.");
    await user.click(within(await ask()).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(button("Pause").disabled).toBe(true));
    expect(within(pane()).getByTestId("bots-denied").textContent).toBe("The key this app signed in with may not pause bots.");
    expect(button("Stop run").disabled).toBe(false);
  });

  it("a server without the route: that action is not shown again", async () => {
    const api = server();
    api.missingRoutes.add("stopBot");
    const { user } = await open(api, "harbor");
    await user.click(button("Stop run"));
    await confirm(user, "Stop run");
    await user.click(within(await ask()).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(within(pane()).queryByRole("button", { name: "Stop run" })).toBeNull());
    expect(button("Pause").disabled).toBe(false);
  });

  it("a page opened on one profile is not another's", async () => {
    const api = server();
    api.profiles.profiles.push({ ...api.profiles.profiles[0]!, id: "other", name: "Other" });
    const { user } = await open(api, "harbor");
    await inspect(user, screen.getByRole("dialog", { name: "Settings" }), "other");
    await settle();
    expect(title()).toBe("Bots");
    expect(pane().querySelector("[data-bot]")).toBeNull();
    expect(within(pane()).queryByRole("button", { name: "+ New bot" })).toBeNull();
  });
});

describe("the side panel", () => {
  it("an archived bot still unread offers only its settings", async () => {
    const api = server();
    let items: string[] = [];
    function Probe() {
      const { items: of } = useBotActions({ profile: "this-mac", onSettings: () => {} });
      items = [...of(botOf("cos"), "menu"), ...of(botOf("juniper", { archived: true, state: "paused" }), "menu")].map((i) => i.id);
      return null;
    }
    render(<AxeContext.Provider value={api}><HudContext.Provider value={createHud({ form: "side", chatId: 1 })}><ToastProvider><Probe /></ToastProvider></HudContext.Provider></AxeContext.Provider>);
    await settle();
    expect(items).toEqual(["settings", "pause", "stop", "rename", "archive", "settings"]);
  });
});

describe("the way there", () => {
  it("a bot may open these views, never press an action", async () => {
    const api = server();
    await open(api, "harbor");
    expect(clickControl({ command: "bot.manage", label: "Pause" })).toMatchObject({ ok: false, error: { status: 403, code: "rc_denied" } });
    const acts = [...pane().querySelectorAll<HTMLElement>("button, [role=combobox]")].filter((b) => /Pause|Stop|actions|Remind/.test(b.getAttribute("aria-label") ?? b.textContent ?? ""));
    expect(acts.length).toBeGreaterThanOrEqual(3);
    // What bots may click carries its own command; no write is among them.
    expect(acts.filter((b) => b.dataset.command && b.dataset.command !== "bot.manage")).toEqual([]);
    await act(async () => void clickControl({ command: "bot.view", label: "Identity Not written yet" }));
    expect(api.calls.filter((c) => /Bot$/.test(c.method) && !/^(get|list)/.test(c.method))).toEqual([]);
  });

  it("⌘K finds each view", () => {
    const bots = [botOf("cos"), botOf("harbor"), botOf("juniper", { archived: true })];
    const found = (q: string) => cmdkBotItems(q, bots).map((i) => (i.page && "part" in i.page ? `${i.label}: ${i.page.part}` : i.label));
    expect(found("new bot")).toContain("New bot");
    expect(found("harbor settings").length).toBeGreaterThan(0);
    for (const [word, part] of [["runtime", "runtime"], ["backup", "backup"], ["nodes", "nodes"], ["identity", "identity"], ["conduct", "conduct"], ["labels", "labels"], ["repos", "repos"], ["telegram", "telegram"]])
      expect(found(`harbor ${word}`).some((l) => l.endsWith(`: ${part}`)), word).toBe(true);
    expect(found("archived").length).toBeGreaterThan(0);
  });
});
