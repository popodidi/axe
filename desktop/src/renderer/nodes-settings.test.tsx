// @vitest-environment jsdom
/**
 * Settings → Nodes over the real App on a mock server: every action as the
 * server gets it, what is said before one that stops work or cannot be
 * undone, the join code and the new key that are shown once, and what happens
 * offline, without permission and on a server without a route.
 */
import { act, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import type { Service } from "@axe-os/api-types";
import type { BotSummary, NodeSummary } from "../shared/api-types";
import { botOf, MockApi, runtimeOf } from "../test/mock-api";
import { nodeDetail, nodeSeries } from "../test/nodes";
import { mountApp, settle } from "../test/render";
import { openNode, openSettings, rail } from "../test/settings";
import { forgetBots } from "./bots-data";
import { cmdkNodeItems } from "./components/cmdk";
import { forgetNodeRefusals } from "./node-writes";
import { clickControl } from "./rc-click";
import { forgetRuntimes } from "./runtimes-data";
import { requestNodes, requestSettings } from "./settings-request";

const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();

function server(): MockApi {
  const api = new MockApi();
  api.nodes = [
    { name: "laptop", state: "active", connected: true, here: true },
    { name: "workshop", state: "active", connected: true },
    { name: "old-box", state: "active", connected: false },
  ] as typeof api.nodes;
  const on = (...names: string[]) => ({ allowed_nodes: names.map((n) => `node:${n}`) });
  api.bots = [botOf("cos", on("laptop")), botOf("scout", on("workshop")), botOf("harbor", { ...on("workshop", "laptop"), live_run: 7 })];
  api.nodeDetails.set("laptop", nodeDetail("laptop", { bots: ["cos", "harbor"], os: "macos", labels: ["desk"] }));
  api.nodeDetails.set("workshop", nodeDetail("workshop", { bots: ["harbor", "scout"], live_bot_runs: 1, services: ["web-shop"], labels: ["gpu", "room=lab"], tunnels: 1, stt: { configured: null, active: "sensevoice-small", default: "sensevoice-small", models: [{ id: "sensevoice-small", label: "SenseVoice Small", status: "installed", size_bytes: 1 }] } }));
  api.nodeDetails.set("old-box", nodeDetail("old-box", { last_seen_at: ago(2 * 1440 + 5), live_runs: 2 }));
  api.nodeMetrics.set("workshop", nodeSeries("workshop"));
  api.nodeLogs.set("workshop", ["started", "claimed run 7"]);
  api.nodeRuntimes.set("workshop", [runtimeOf("codex", "codex-1", true)]);
  api.nodeStt.set("workshop", { ...structuredClone(api.nodeStt.get("mac")!) });
  return api;
}
async function open(api: MockApi, node?: string, part?: string) {
  const app = mountApp(api);
  const dialog = await openSettings(app.user);
  if (node) await openNode(app.user, dialog, node);
  else await app.user.click(within(rail(dialog)).getByRole("button", { name: "Nodes" }));
  if (part) await app.user.click(await waitFor(() => pane().querySelector<HTMLElement>(`[data-part=${part}]`)!));
  await settle();
  return app;
}
type User = Awaited<ReturnType<typeof open>>["user"];
const pane = () => screen.getByTestId("nodes");
const line = (name: string) => pane().querySelector<HTMLElement>(`li[data-node="${name}"]`)!;
const button = (name: string | RegExp, at: HTMLElement = pane()) => within(at).getByRole<HTMLButtonElement>("button", { name });
const title = () => within(pane()).getByRole("heading", { level: 2 }).textContent;
const sent = (api: MockApi, method: string) => api.calls.filter((c) => c.method === method).map((c) => c.args[0]);
const ask = () => screen.findByRole("alertdialog");
const off = (b: HTMLElement) => (b as HTMLButtonElement).disabled || b.getAttribute("aria-disabled") === "true";
const confirm = async (user: User, name: string) => {
  const dialog = await ask();
  await waitFor(() => expect(off(within(dialog).getByRole("button", { name }))).toBe(false));
  await user.click(within(dialog).getByRole("button", { name }));
  await settle();
};
const more = async (user: User, node: string, item: string) => {
  await user.click(button(`More actions for ${node}`));
  await user.click(await screen.findByRole("menuitem", { name: item }));
  await settle();
};
let seq = 1;
const news = async (api: MockApi) => {
  await act(async () => api.emit({ type: "topics_changed", seq: seq++, topics: ["bots", "node", "runtimes"] }));
  await settle();
};
const offline = async (api: MockApi) => {
  await act(async () => api.setConn({ status: "offline" }));
  await settle();
};

beforeEach(() => {
  forgetBots();
  forgetRuntimes();
  forgetNodeRefusals();
});

describe("the list", () => {
  it("has this Mac first with the switch, then the others with their load, the offline one last", async () => {
    const api = server();
    await open(api);
    await waitFor(() => expect(line("old-box").textContent).toContain("Offline · last seen 2 days ago"));
    expect([...pane().querySelectorAll("li")].map((l) => l.dataset.node)).toEqual(["laptop", "workshop", "old-box"]);
    expect(within(line("laptop")).getByRole<HTMLInputElement>("switch", { name: "Run a node on this Mac" }).checked).toBe(true);
    expect(within(pane()).getAllByRole("switch")).toHaveLength(1);
    expect(line("workshop").textContent).toContain("Linux · 2 bots · 1 run live");
    expect(within(line("workshop")).getByRole("meter", { name: "Memory of workshop in use" }).getAttribute("aria-valuenow")).toBe("49");
    expect(within(line("old-box")).queryByRole("meter")).toBeNull();
    expect(button("Remove old-box")).toBeTruthy();
  });

  it("turning this Mac's node off asks, and says which bots wait; on needs no question", async () => {
    const api = server();
    const { user } = await open(api);
    const flip = () => within(pane()).getByRole<HTMLInputElement>("switch", { hidden: true });
    await user.click(flip());
    const dialog = await ask();
    expect(dialog.textContent).toContain("cos, harbor wait until it is back, unless another node takes over.");
    expect(flip().checked).toBe(true);
    await confirm(user, "Drain & stop");
    expect(api.calls.filter((c) => c.method === "updateProfile").map((c) => c.args)).toEqual([["this-mac", ["nodeEnabled"]]]);
    await waitFor(() => expect(flip().checked).toBe(false));
    await user.click(flip());
    await waitFor(() => expect(flip().checked).toBe(true));
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });
});

describe("a node's page", () => {
  it("shows its load and a line for each thing of it", async () => {
    const { user } = await open(server(), "workshop");
    expect(title()).toBe("workshop");
    expect(pane().textContent).toMatch(/Online · since .*\d{2}:\d{2}/);
    expect(screen.getByTestId("node-load").textContent).toContain("7.3 of 15 GiB");
    for (const [part, text] of [["bots", "harbor, scout"], ["services", "web-shop"], ["labels", "gpu, room=lab"], ["speech", "ready"]] as const) expect(pane().querySelector(`[data-part=${part}]`)!.textContent, part).toContain(text);
    await user.click(pane().querySelector<HTMLElement>("[data-part=bots]")!);
    await user.click(button(/^scout/));
    expect((await screen.findByTestId("bots")).textContent).toContain("scout");
  });

  it("drains after it says what stops, undrains at once", async () => {
    const api = server();
    const { user } = await open(api, "workshop");
    await user.click(button("Drain"));
    const dialog = await ask();
    expect(dialog.textContent).toContain("No new task and no scheduled service run starts on workshop until you undrain it.");
    expect(dialog.textContent).toContain("What runs there now (1 run) finishes.");
    expect(dialog.textContent).toContain("Its service web-shop stays on.");
    await user.click(within(dialog).getByRole("checkbox", { name: "Also stop its services" }));
    expect(dialog.textContent).toContain("Its service web-shop stops");
    expect(sent(api, "drainNode")).toEqual([]);
    await confirm(user, "Drain");
    expect(sent(api, "drainNode")).toEqual([{ type: "drainNode", node: "workshop", stopServices: true }]);
    await news(api);
    await user.click(button("Undrain"));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(sent(api, "undrainNode")).toEqual([{ type: "undrainNode", node: "workshop" }]);
  });

  it("changes labels one at a time without a question", async () => {
    const api = server();
    const { user } = await open(api, "workshop", "labels");
    await user.click(button("Remove gpu"));
    await user.type(within(pane()).getByRole("textbox", { name: "New label" }), "room=attic{Enter}");
    await settle();
    expect(sent(api, "labelNode")).toEqual([
      { type: "labelNode", node: "workshop", add: [], remove: ["gpu"] },
      { type: "labelNode", node: "workshop", add: ["room=attic"], remove: [] },
    ]);
    await waitFor(() => expect(within(pane()).getByRole("list", { name: "Labels" }).textContent).toBe("room=attic"));
  });

  it("shows its log, and says so when it cannot be read", async () => {
    const api = server();
    await open(api, "workshop", "logs");
    expect((await screen.findByTestId("node-log")).textContent).toBe("started\nclaimed run 7");
    await act(async () => requestNodes({ k: "part", node: "old-box", part: "logs" }));
    await waitFor(() => expect(pane().textContent).toContain("old-box is offline, so its log cannot be read."));
    // No command to type: this is not a terminal.
    expect(pane().textContent).not.toContain("axe node");
  });

  it("changes its speech model, and says that dictation has its own", async () => {
    const api = server();
    const { user } = await open(api, "workshop", "speech");
    expect(pane().textContent).toContain("Dictation in this app runs on this Mac with a model of its own");
    const list = await within(pane()).findByRole("radiogroup", { name: "Speech model on workshop" });
    await user.click(within(list).getAllByRole("radio")[1]!);
    await waitFor(() => expect(api.calls.filter((c) => c.method === "setNodeStt").map((c) => c.args)).toEqual([["workshop", "whisper-small"]]));
    await user.click(button("Voice"));
    expect(await screen.findByRole("radiogroup", { name: "Speech model on this Mac" })).toBeTruthy();
  });

  it("an offline node takes another model for when it is back; what needs it now is off", async () => {
    const api = server();
    api.nodes = api.nodes.map((n) => (n.name === "workshop" ? { ...n, connected: false } : n));
    const { user } = await open(api, "workshop", "speech");
    const list = await within(pane()).findByRole("radiogroup", { name: "Speech model on workshop" });
    const asks = within(list).getAllByRole("button");
    expect(asks.length).toBeGreaterThan(0);
    expect(asks.filter((b) => !off(b))).toEqual([]);
    await user.click(within(list).getAllByRole("radio")[1]!);
    await waitFor(() => expect(api.calls.filter((c) => c.method === "setNodeStt").map((c) => c.args)).toEqual([["workshop", "whisper-small"]]));
    expect(api.calls.filter((c) => c.method === "installNodeStt")).toEqual([]);
    // The default is set by name, so that the node fetches it; following it would not.
    await user.click(within(list).getAllByRole("radio")[0]!);
    await waitFor(() => expect(api.calls.filter((c) => c.method === "setNodeStt")).toHaveLength(2));
    expect(within(pane()).queryByRole("button", { name: "Follow the default" })).toBeNull();
  });
});

describe("moving its bots", () => {
  it("checks first, names whose work ends, then moves", async () => {
    const api = server();
    const { user } = await open(api, "workshop");
    await more(user, "workshop", "Move bots…");
    expect(off(button("Move…"))).toBe(true);
    await user.click(within(pane()).getByRole("combobox", { name: "Move to" }));
    await user.click(await screen.findByRole("option", { name: "laptop" }));
    await waitFor(() => expect(pane().textContent).toContain("1 bot cannot move, so none does."));
    expect(pane().textContent).toContain("It is working right now");
    expect(off(button("Move…"))).toBe(true);
    await user.click(within(pane()).getByRole("checkbox", { name: "End what they are running now" }));
    await waitFor(() => expect(off(button("Move…"))).toBe(false));
    await user.click(button("Move…"));
    expect((await ask()).textContent).toContain("Ends what harbor is running now.");
    expect(sent(api, "migrateNode").every((a) => (a as { dryRun: boolean }).dryRun)).toBe(true);
    await confirm(user, "Move 2 bots");
    expect(sent(api, "migrateNode").at(-1)).toMatchObject({ node: "workshop", to: "laptop", dryRun: false, stop: true });
    expect(title()).toBe("workshop");
  });
});

describe("moving bots off a node that may still run their services", () => {
  const moveOn = async (api: MockApi) => {
    api.bots = api.bots.map((b) => ({ ...b, live_run: null }));
    const { user } = await open(api, "workshop");
    await more(user, "workshop", "Move bots…");
    await user.click(within(pane()).getByRole("combobox", { name: "Move to" }));
    await user.click(await screen.findByRole("option", { name: "laptop" }));
    await waitFor(() => expect(off(button("Move…"))).toBe(false));
    await user.click(button("Move…"));
    return user;
  };
  const held = { name: "web-shop", bot: "harbor", enabled: true, command: "serve", restart: "always", node: "workshop", status: { state: "running", restarts: 0, failures: 0 }, created_at: "", updated_at: "", may_still_run: "workshop" } as Service;

  it("says that it would run twice, and sends the owner's word only after that", async () => {
    const api = server();
    api.services = [held];
    const user = await moveOn(api);
    expect((await ask()).textContent).toContain("workshop is offline and may still run web-shop. If so, it runs twice until workshop is back.");
    expect(sent(api, "migrateNode").every((a) => (a as { dryRun: boolean }).dryRun)).toBe(true);
    await confirm(user, "Move anyway");
    expect(sent(api, "migrateNode").at(-1)).toMatchObject({ dryRun: false, oldNodeStopped: true });
  });

  it("keeps the risk apart from what the move does", async () => {
    const api = server();
    api.services = [held];
    await moveOn(api);
    const dialog = await ask();
    expect(within(dialog).getByRole("note").textContent).toMatch(/^workshop is offline .*Only go on if you know that it stopped there\.$/);
    expect(within(dialog).getAllByRole("listitem")[0]!.textContent).toBe("scout and harbor start over on laptop with a fresh session, which cannot be undone.");
  });

  it("one that came up since the question was opened is asked about first", async () => {
    const api = server();
    const user = await moveOn(api);
    expect((await ask()).textContent).not.toContain("may still run");
    api.services = [held];
    await confirm(user, "Move 2 bots");
    expect((await ask()).textContent).toContain("Something changed since you opened this.");
    expect(sent(api, "migrateNode").every((a) => (a as { dryRun: boolean }).dryRun)).toBe(true);
  });

  it("nothing held: the move goes without that word", async () => {
    const api = server();
    const user = await moveOn(api);
    await ask();
    await confirm(user, "Move 2 bots");
    expect(sent(api, "migrateNode").at(-1)).not.toHaveProperty("oldNodeStopped");
  });
});

describe("moving bots that may work on more nodes", () => {
  const start = async (api: MockApi) => {
    const { user } = await open(api, "workshop");
    await more(user, "workshop", "Move bots…");
    await user.click(within(pane()).getByRole("combobox", { name: "Move to" }));
    await user.click(await screen.findByRole("option", { name: "laptop" }));
    return user;
  };
  const wide = () => {
    const api = server();
    api.nodes = [...api.nodes, { name: "gpu", state: "active", connected: true } as NodeSummary];
    api.nodeDetails.set("gpu", nodeDetail("gpu", {}));
    api.bots = [botOf("cos", { allowed_nodes: ["node:laptop"] }), botOf("scout", { allowed_nodes: ["node:workshop"] }), botOf("harbor", { allowed_nodes: ["node:workshop", "node:gpu"] })];
    return api;
  };

  it("names the nodes they lose", async () => {
    const user = await start(wide());
    await waitFor(() => expect(off(button("Move…"))).toBe(false));
    await user.click(button("Move…"));
    expect((await ask()).textContent).toContain("harbor may no longer work on gpu.");
  });

  it("stops when a run started since it was opened, and shows it", async () => {
    const api = wide();
    const user = await start(api);
    await waitFor(() => expect(off(button("Move…"))).toBe(false));
    await user.click(button("Move…"));
    await ask();
    api.bots = api.bots.map((b) => (b.name === "scout" ? { ...b, live_run: 12 } : b));
    await confirm(user, "Move 2 bots");
    expect((await ask()).textContent).toContain("Something changed since you opened this.");
    expect(sent(api, "migrateNode").every((a) => (a as { dryRun: boolean }).dryRun)).toBe(true);
  });
});

describe("its key", () => {
  it("is shown once and gone with the page; nobody but the owner leaves it", async () => {
    const api = server();
    const { user } = await open(api, "workshop");
    await more(user, "workshop", "Change key…");
    await user.click(button("Change key…"));
    expect((await ask()).textContent).toContain("Its key stops working in 1 hour.");
    await confirm(user, "Change key");
    expect(sent(api, "rotateNodeKey")).toEqual([{ type: "rotateNodeKey", node: "workshop", graceSeconds: 3600 }]);
    const key = await screen.findByTestId("node-key");
    expect(key.textContent).toBe("axe-node-EXAMPLE-SECRET");
    expect(key.closest("[data-sealed-form]")).toBeTruthy();
    // A bot does not press the way out of it.
    expect(clickControl({ command: "node.manage", label: "workshop" })).toMatchObject({ ok: false, error: { status: 403, code: "rc_denied" } });
    await user.click(button("Done"));
    expect(document.body.textContent).not.toContain("axe-node-EXAMPLE-SECRET");
    await more(user, "workshop", "Change key…");
    expect(document.body.textContent).not.toContain("axe-node-EXAMPLE-SECRET");
  });
});

describe("adding one", () => {
  it("shows one command, waits for the computer, and forgets the code", async () => {
    const api = server();
    const { user } = await open(api);
    await user.click(button("+ Add node"));
    await user.type(within(pane()).getByRole("textbox", { name: "Name" }), "attic");
    await user.click(button("Make a join code"));
    expect(sent(api, "createJoinCode")).toEqual([{ type: "createJoinCode", name: "attic" }]);
    expect((await screen.findByTestId("join-command")).textContent).toBe("axe node join https://axe.example.com JOIN-7Q2X-M4KD");
    expect(screen.getByTestId("node-waiting").textContent).toContain("Waiting for the computer");
    // Another node that comes back is not it.
    api.nodes = [...api.nodes, { name: "attic", state: "active", connected: false } as NodeSummary];
    await news(api);
    await waitFor(() => expect(screen.getByTestId("node-waiting").dataset.state).toBe("joined"));
    expect(document.body.textContent).not.toContain("JOIN-7Q2X-M4KD");
    api.nodes = api.nodes.map((n) => (n.name === "attic" ? { ...n, connected: true } : n));
    await news(api);
    await waitFor(() => expect(screen.getByTestId("node-waiting").dataset.state).toBe("connected"));
    await user.click(button("Show attic"));
    expect(title()).toBe("attic");
  });

  it("names the address this app uses when the server knows none for itself", async () => {
    const api = server();
    api.publicAddress = null;
    const { user } = await open(api);
    await user.click(button("+ Add node"));
    await user.click(button("Make a join code"));
    expect((await screen.findByTestId("join-command")).textContent).toBe("axe node join http://127.0.0.1:8790 JOIN-7Q2X-M4KD");
    expect(pane().textContent).toContain("That address only works on this computer.");
  });

  it("the code is gone when the page is left", async () => {
    const { user } = await open(server());
    await user.click(button("+ Add node"));
    await user.click(button("Make a join code"));
    await screen.findByTestId("join-command");
    await user.click(button("Nodes"));
    await user.click(button("+ Add node"));
    expect(screen.queryByTestId("join-command")).toBeNull();
    expect(button("Make a join code")).toBeTruthy();
  });
});

describe("a computer that joined at the same time", () => {
  it("without a name asked for, the first new one can be passed over", async () => {
    const api = server();
    const { user } = await open(api);
    await user.click(button("+ Add node"));
    await user.click(button("Make a join code"));
    await screen.findByTestId("join-command");
    api.nodes = [...api.nodes, { name: "stranger", state: "active", connected: true } as NodeSummary];
    await news(api);
    await waitFor(() => expect(screen.getByTestId("node-waiting").textContent).toContain("stranger is connected"));
    await user.click(button("Not this one"));
    expect(screen.getByTestId("join-command").textContent).toContain("JOIN-7Q2X-M4KD");
    api.nodes = [...api.nodes, { name: "attic", state: "active", connected: true } as NodeSummary];
    await news(api);
    await waitFor(() => expect(screen.getByTestId("node-waiting").textContent).toContain("attic is connected"));
  });
});

describe("one that is gone", () => {
  it("fixes its stuck runs only with a reason", async () => {
    const api = server();
    const { user } = await open(api, "old-box");
    await more(user, "old-box", "Fix stuck runs…");
    const dialog = await ask();
    expect(dialog.textContent).toContain("2 task runs end, and their tasks come to you as escalated.");
    expect(off(within(dialog).getByRole("button", { name: "Fix stuck runs" }))).toBe(true);
    await user.type(within(dialog).getByRole("textbox", { name: "Reason" }), "The disk died");
    await confirm(user, "Fix stuck runs");
    expect(sent(api, "reconcileNode")).toEqual([{ type: "reconcileNode", node: "old-box", note: "The disk died" }]);
  });

  it("a task it holds between two runs is known only to the server: it is said before it is removed anyway", async () => {
    const api = server();
    api.nodeDetails.set("old-box", nodeDetail("old-box", { last_seen_at: ago(60) }));
    api.failing.set("removeNode", { status: 409, error: 'node old-box holds open runs or claims; `axe node reconcile old-box --note "..."` resolves them first, or pass --force' });
    const { user } = await open(api);
    await user.click(await waitFor(() => button("Remove old-box")));
    await confirm(user, "Remove");
    const dialog = await ask();
    expect(dialog.textContent).toContain("It cannot be removed yet: it still holds a task.");
    api.failing.delete("removeNode");
    await user.click(within(dialog).getByRole("checkbox", { name: "Remove it anyway" }));
    expect(dialog.textContent).toContain("The task it still holds ends and comes to you as escalated.");
    await user.type(within(dialog).getByRole("textbox", { name: "Reason" }), "Sold it");
    await confirm(user, "Remove anyway");
    expect(sent(api, "removeNode").at(-1)).toEqual({ type: "removeNode", node: "old-box", force: true, note: "Sold it" });
  });

  it("another refusal does not offer to force it", async () => {
    const api = server();
    api.nodeDetails.set("old-box", nodeDetail("old-box", { last_seen_at: ago(60) }));
    api.failing.set("removeNode", { status: 409, error: "node old-box is already removed" });
    const { user } = await open(api);
    await user.click(await waitFor(() => button("Remove old-box")));
    await confirm(user, "Remove");
    expect((await ask()).textContent).toContain("This node is not there any more.");
    expect(within(await ask()).queryByRole("checkbox")).toBeNull();
  });

  it("removes it only anyway while it holds runs, by name and with a reason", async () => {
    const api = server();
    api.nodeDetails.set("old-box", nodeDetail("old-box", { bots: ["juniper"], live_runs: 1, last_seen_at: ago(60) }));
    api.bots = [...api.bots, botOf("juniper", { allowed_nodes: ["node:old-box"] }) as BotSummary];
    const { user } = await open(api);
    await user.click(await waitFor(() => button("Remove old-box")));
    const dialog = await ask();
    await waitFor(() => expect(dialog.textContent).toContain("It cannot be removed yet: juniper lives only there and it has 1 run open."));
    expect(off(within(dialog).getByRole("button", { name: "Remove" }))).toBe(true);
    await user.click(within(dialog).getByRole("checkbox", { name: "Remove it anyway" }));
    expect(dialog.textContent).toContain("juniper is paused, loses its session and needs another node before it works again.");
    await user.type(within(dialog).getByRole("textbox", { name: "Reason" }), "Sold it");
    await confirm(user, "Remove anyway");
    expect(sent(api, "removeNode")).toEqual([{ type: "removeNode", node: "old-box", force: true, note: "Sold it" }]);
    await news(api);
    await waitFor(() => expect(line("old-box")).toBeNull());
  });
});

describe("when it cannot be changed", () => {
  it("offline: the last data stays with its age, every write is off, nothing is kept for later", async () => {
    const api = server();
    const { user } = await open(api, "workshop");
    await offline(api);
    expect(screen.getByTestId("nodes-offline").textContent).toMatch(/offline/i);
    expect(pane().textContent).toContain("harbor, scout");
    expect(off(button("Drain"))).toBe(true);
    // What was known is said as that, and nothing looks live.
    expect(pane().textContent).toContain("Last known: online");
    expect(pane().textContent).not.toContain("Online ·");
    const tones = () => new Set([...pane().querySelectorAll<HTMLElement>("[data-tone]")].map((d) => d.dataset.tone));
    expect(tones()).toEqual(new Set(["idle"]));
    await user.click(button("Nodes"));
    expect(tones()).toEqual(new Set(["idle"]));
    expect(off(button("+ Add node"))).toBe(true);
    await act(async () => api.setConn({ status: "connected" }));
    await settle();
    expect(off(button("+ Add node"))).toBe(false);
    expect(sent(api, "drainNode")).toEqual([]);
  });

  it("a 403 turns off that action only, with a plain reason", async () => {
    const api = server();
    api.failing.set("labelNode", { status: 403, error: "forbidden: needs node.manage" });
    const { user } = await open(api, "workshop", "labels");
    await user.click(button("Remove gpu"));
    await waitFor(() => expect(screen.getByTestId("nodes-denied").textContent).toContain("labels"));
    expect(off(button("Remove gpu"))).toBe(true);
    // The page says it: no notice too, and not on the pages without that action.
    expect(screen.queryByText("That did not work")).toBeNull();
    await user.click(button("workshop"));
    expect(off(button("Drain"))).toBe(false);
    expect(screen.queryByTestId("nodes-denied")).toBeNull();
    await user.click(button("Nodes"));
    expect(screen.queryByTestId("nodes-denied")).toBeNull();
  });

  it("an older server without the route: the action is not there", async () => {
    const api = server();
    api.missingRoutes.add("drainNode");
    const { user } = await open(api, "workshop");
    await user.click(button("Drain"));
    await user.click(within(await ask()).getByRole("button", { name: "Drain" }));
    await waitFor(() => expect(within(pane()).queryByRole("button", { name: "Drain", hidden: true })).toBeNull());
  });

  it("while a node cannot be read, nothing about it can be confirmed", async () => {
    const api = server();
    api.failing.set("node.detail", { status: 503, error: "database is locked" });
    const { user } = await open(api);
    await user.click(button("Remove old-box"));
    const dialog = await ask();
    expect(dialog.textContent).toContain("could not be read, so what this would stop is not known");
    expect(within(dialog).getAllByRole("button").filter((b) => !off(b)).map((b) => b.textContent)).toEqual(["Cancel"]);
  });
});

describe("a bot that drives the window", () => {
  it("presses nothing that changes a node", async () => {
    const api = server();
    await open(api, "workshop");
    for (const label of ["Drain", "More actions for workshop"]) expect(clickControl({ command: "node.manage", label }), label).toMatchObject({ ok: false, error: { code: "rc_denied" } });
    const acts = [...pane().querySelectorAll<HTMLElement>("button")].filter((b) => /Drain|actions/.test(b.getAttribute("aria-label") ?? b.textContent ?? ""));
    expect(acts.length).toBeGreaterThanOrEqual(2);
    expect(acts.filter((b) => b.dataset.command && b.dataset.command !== "node.manage")).toEqual([]);
    expect(api.calls.filter((c) => /Node(Key|Stt)?$|JoinCode$/.test(c.method) && !/^get/.test(c.method))).toEqual([]);
  });
});

describe("the ways in", () => {
  it("⌘K finds each node, its parts, moving and its key, and adding one", () => {
    const nodes = server().nodes;
    const ids = (q: string) => cmdkNodeItems(q, nodes, "laptop").map((i) => `${i.label}|${JSON.stringify(i.page)}`);
    expect(ids("local node")).toEqual(['This Mac|{"k":"detail","node":""}']);
    expect(ids("this mac speech")).toEqual(['Speech-to-text on This Mac|{"k":"part","node":"","part":"speech"}']);
    expect(ids("workshop")).toEqual(['workshop|{"k":"detail","node":"workshop"}']);
    expect(ids("workshop logs")).toEqual(['Logs on workshop|{"k":"part","node":"workshop","part":"logs"}']);
    expect(ids("move bots workshop")).toEqual(['Move bots from workshop|{"k":"move","node":"workshop"}']);
    expect(ids("change key workshop")).toEqual(['Change the key of workshop|{"k":"key","node":"workshop"}']);
    expect(ids("add node")).toEqual(['Add node|{"k":"add"}']);
    expect(ids("speech to text")).toContain('Speech-to-text on This Mac|{"k":"part","node":"","part":"speech"}');
    expect(ids("ab")).toEqual([]);
  });

  it("opens the page asked for from the window, also over an open Settings", async () => {
    await open(server());
    await act(async () => requestNodes({ k: "part", node: "workshop", part: "labels" }));
    await settle();
    expect(title()).toBe("Labels");
    await act(async () => requestSettings({ section: "nodes", page: { k: "detail", node: "gone" } }));
    await settle();
    expect(pane().textContent).toContain("This node is not there any more.");
  });
});
