// @vitest-environment jsdom
/**
 * The multi-node contract in the real renderer on a MockApi (store doc
 * harvis/docs/decisions/axe-multi-node-ux.md, decisions D and E, and the
 * signed-off Quiet mockup): a remote profile's local node enrolled under a
 * suffixed name, turning it off (drain and keep enrolled, or also remove),
 * deleting its profile, the 426 "Update Axe Desktop required" banner, the
 * `axe-desktop://connect` pairing dialog, and the local profile's "No
 * runtime connected on this Mac" banner in the HUD.
 */
import { act, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { PLAIN_HTTP_WARNING } from "./components/profile-setup";
import { botOf, MockApi, runtimeOf } from "../test/mock-api";
import { eventually, mountApp } from "../test/render";
import { nodeDetail } from "../test/nodes";
import { openNode, openSettings } from "../test/settings";


/** A remote profile whose node enrolled as macbook-pro-2 (macbook-pro was taken). */
async function enrolledRemote() {
  const api = new MockApi();
  await act(async () => void (await api.createProfile({ name: "Axe Cloud", server: { mode: "remote", url: "https://changhao.axe-os.app", apiKey: "k" }, node: { enabled: true } }, true)));
  api.setProfiles({ activation: { ...api.profiles.activation, node: "running", runs: 0 } });
  api.calls.length = 0;
  return api;
}

describe("first-run setup with this Mac and a hosted node online", () => {
  it("signs in and creates the bot on the hosted node (task 4746)", async () => {
    const api = await enrolledRemote();
    api.chats = [];
    api.bots = [];
    api.runtimes = [];
    // Axe Cloud with "Also run a local node on this Mac" left on.
    api.nodes = [
      { name: "macbook-pro-2", state: "active", connected: true },
      { name: "cloud", state: "active", connected: true },
    ];
    const { user } = mountApp(api);
    await user.click(await screen.findByRole("button", { name: /^Claude/ }));
    await user.click(await screen.findByRole("button", { name: "Open sign-in page ↗" }));
    await eventually(() => expect(api.named).toEqual(["cloud", "cloud"]));
    expect(screen.queryByRole("alert")).toBeNull();

    api.runtimes = [runtimeOf(api.runtimes[0].harness, api.runtimes[0].name, true)];
    await act(async () => void api.hubTouch("runtimes", { force: true }));
    await user.click(await screen.findByRole("button", { name: "Create bot" }));
    await eventually(() => expect(api.created).toEqual([{ name: "scout", agent: api.runtimes[0].name, identity: "", node: "cloud" }]));
    await eventually(() => expect(screen.getByTestId("chat-title-trigger").textContent).toContain("scout"));
  });
});

const openMac = async (user: ReturnType<typeof mountApp>["user"]) => {
  const dialog = await openSettings(user);
  await openNode(user, dialog);
  return dialog;
};

describe("Settings → Nodes → this Mac, on a remote profile", () => {
  it("shows the enrolled node: suffixed name, Keychain identity, status and the one-profile note", async () => {
    const api = await enrolledRemote();
    const { user } = mountApp(api);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    const node = within(await openMac(user)).getByTestId("local-node");
    expect((within(node).getByRole("switch", { name: "Also run a local node on this Mac" }) as HTMLInputElement).checked).toBe(true);
    expect(node.textContent).toContain("Auto-enrolls with a local Ed25519 key stored in macOS Keychain.");
    expect(within(node).getByRole("note").textContent).toBe(
      "Collision handled safely: macbook-pro already existed on this server, so this Mac enrolled as macbook-pro-2 to prevent context mix.",
    );
    expect(node.textContent).toContain("macbook-pro-2auto-suffixed");
    expect(node.textContent).toMatch(/ed25519:[0-9a-f]{4}…[0-9a-f]{4} \(Keychain\)/);
    expect(node.textContent).toContain("Connected · 0 active runs");
    expect(node.textContent).toContain("Switching to another Desktop profile pauses this local node (1 active profile in v1).");
    // Enrolled with its own key: no node key to paste.
    expect(within(node).queryByLabelText("Node key")).toBeNull();
  });

  it("says why the node failed or is not connected, and the banner copies the error (task 4199)", async () => {
    const api = await enrolledRemote();
    const why = "axe node exited (status 1): cannot reach axe server at http://axe.hlab: Connect error: No route to host (os error 65)";
    api.setProfiles({ activation: { ...api.profiles.activation, node: "failed", nodeError: why, error: `Local node: ${why}` } });
    const { user } = mountApp(api);
    await eventually(() => expect(screen.getByTestId("activation")).toBeTruthy());
    const banner = screen.getByTestId("activation");
    await user.click(within(banner).getByRole("button", { name: "Copy" }));
    expect(api.clipboard[0]).toBe(`Local node: ${why}`);
    const node = within(await openMac(user)).getByTestId("local-node");
    expect(node.textContent).toContain("Failed to start");
    expect(within(node).getByTestId("node-error").textContent).toBe(why);
    // Running, still trying to reach its server.
    await act(async () => api.setProfiles({ activation: { ...api.profiles.activation, node: "running", nodeError: "No route to host (os error 65)", error: undefined } }));
    expect(node.textContent).toContain("Not connected");
    expect(node.textContent).not.toContain("Connected · ");
    expect(within(node).getByTestId("node-error").textContent).toBe("No route to host (os error 65)");
    await act(async () => api.setProfiles({ activation: { ...api.profiles.activation, node: "running", nodeError: undefined } }));
    expect(node.textContent).toContain("Connected · 0 active runs");
    expect(within(node).queryByTestId("node-error")).toBeNull();
  });

  it("turning it off drains and keeps it enrolled by default", async () => {
    const api = await enrolledRemote();
    const { user } = mountApp(api);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    const dialog = await openMac(user);
    await user.click(within(dialog).getByRole("switch", { name: "Also run a local node on this Mac" }));
    // Nothing is sent before it is confirmed.
    expect(api.calls.find((c) => c.method === "updateProfile")).toBeUndefined();
    const ask = await screen.findByRole("alertdialog", { name: "Stop local node macbook-pro-2?" });
    expect(ask.textContent).toContain("By default, Desktop drains and stops the local node while keeping it enrolled on changhao.axe-os.app");
    const remove = within(ask).getByRole("checkbox", { name: "Also remove macbook-pro-2 from the server and revoke its key" }) as HTMLInputElement;
    expect(remove.checked).toBe(false);
    await user.click(within(ask).getByRole("button", { name: "Drain & stop" }));
    await eventually(() => expect(api.calls.find((c) => c.method === "updateProfile")?.args).toEqual(["axe-cloud", ["nodeEnabled"]]));
    expect(api.removedNodes).toEqual([]);
    await eventually(() => expect(within(dialog).getByTestId("local-node").textContent).toContain("Off · stays enrolled on changhao.axe-os.app"));
    // Removing it later (or again after a refusal) needs no node to stop.
    await user.click(within(dialog).getByRole("button", { name: "Remove from server…" }));
    const rm = await screen.findByRole("alertdialog", { name: "Remove macbook-pro-2 from changhao.axe-os.app?" });
    await user.click(within(rm).getByRole("button", { name: "Remove from server" }));
    await eventually(() => expect(api.removedNodes).toEqual(["macbook-pro-2"]));
  });

  it("“Also remove” removes it on the server", async () => {
    const api = await enrolledRemote();
    const { user } = mountApp(api);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    const dialog = await openMac(user);
    await user.click(within(dialog).getByRole("switch", { name: "Also run a local node on this Mac" }));
    const ask = await screen.findByRole("alertdialog", { name: "Stop local node macbook-pro-2?" });
    await user.click(within(ask).getByRole("checkbox", { name: /Also remove/ }));
    await user.click(within(ask).getByRole("button", { name: "Stop & remove" }));
    await eventually(() => expect(api.calls.find((c) => c.method === "updateProfile")?.args).toEqual(["axe-cloud", ["nodeEnabled", "removeNode"]]));
    expect(api.removedNodes).toEqual(["macbook-pro-2"]);
    await eventually(() => expect(within(dialog).getByTestId("local-node").textContent).not.toContain("macbook-pro-2"));
  });

  it("is not removed while a bot lives only there, and says so when the server refuses", async () => {
    const api = await enrolledRemote();
    api.nodes = [{ name: "macbook-pro-2", state: "active", connected: true }];
    api.nodeDetails.set("macbook-pro-2", nodeDetail("macbook-pro-2", { bots: ["juniper"], live_runs: 1 }));
    api.bots = [botOf("juniper", { allowed_nodes: ["node:macbook-pro-2"] })];
    const { user } = mountApp(api);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    const dialog = await openMac(user);
    await user.click(within(dialog).getByRole("switch", { name: "Also run a local node on this Mac" }));
    const ask = await screen.findByRole("alertdialog");
    await user.click(within(ask).getByRole("checkbox", { name: /Also remove/ }));
    await eventually(() => expect(ask.textContent).toContain("It cannot be removed yet: juniper lives only there. Move it first."));
    expect(ask.textContent).not.toContain("keeping it enrolled");
    const go = within(ask).getByRole<HTMLButtonElement>("button", { name: "Stop & remove" });
    expect(go.disabled || go.getAttribute("aria-disabled") === "true").toBe(true);
    // It may work elsewhere too: what goes with it is said, and what the server says to it.
    await act(async () => {
      api.bots = [botOf("juniper", { allowed_nodes: ["node:macbook-pro-2", "node:cloud"] })];
      api.emit({ type: "topics_changed", seq: 1, topics: ["bots", "node"] });
    });
    await eventually(() => expect(ask.textContent).toContain("Its 1 run finishes first."));
    expect(ask.textContent).toContain("juniper keeps working on its other nodes.");
    api.failing.set("updateProfile", { status: 502, error: "bots still live on node macbook-pro-2: scout; move them (`axe bot set <bot> --node <other>`) or archive them first, or pass --force" });
    await user.click(go);
    await eventually(() => expect(ask.textContent).toContain("scout would have no node left. Move them first. It is off now, and still enrolled."));
    expect(ask.textContent).not.toContain("axe bot set");
  });

  it("deleting the profile keeps the node enrolled unless asked to remove it", async () => {
    const api = await enrolledRemote();
    const { user } = mountApp(api);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    const dialog = await openSettings(user);
    await user.click(within(dialog).getByRole("button", { name: "Delete Profile…" }));
    const ask = await screen.findByRole("alertdialog", { name: "Delete Axe Cloud?" });
    expect(ask.textContent).toContain("Its local node macbook-pro-2 is drained and stays on changhao.axe-os.app (its bots wait for it) unless you remove it.");
    await user.click(within(ask).getByRole("checkbox", { name: /Also remove macbook-pro-2/ }));
    await user.click(within(ask).getByRole("button", { name: "Delete Profile" }));
    await eventually(() => expect(api.calls.find((c) => c.method === "deleteProfile")?.args).toEqual(["axe-cloud", { removeNode: true }]));
    expect(api.removedNodes).toEqual(["macbook-pro-2"]);
  });
});

describe("426: the local node below its server's protocol", () => {
  it("asks for a Desktop update, then checks and downloads it", async () => {
    const api = new MockApi();
    const { user } = mountApp(api);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    await act(async () => void api.setUpdates({ nodeSkew: { host: "changhao.axe-os.app", need: 6, have: 2, version: "axe 0.19.4" } }));
    const banner = await screen.findByTestId("update-banner");
    expect(banner.getAttribute("role")).toBe("alert");
    expect(banner.textContent).toBe(
      "Update Axe required (426)changhao.axe-os.app needs protocol v6; this Mac's local node (axe 0.19.4, v2) is paused until Axe updates." +
        "The node never upgrades itself inside the app; Axe updates it.Update Axe",
    );
    // Nothing newer yet: it says so.
    await user.click(within(banner).getByRole("button", { name: "Update Axe" }));
    await eventually(() => expect(banner.textContent).toContain("No newer Axe on the beta channel yet"));
    expect(api.calls.map((c) => c.method)).not.toContain("downloadUpdate");
    // A release appears: the same button downloads it.
    api.nextRelease = { version: "0.20.0", channel: "beta", page: "https://github.com/popodidi/axe/releases/tag/v0.20.0", schema: 53 };
    await user.click(within(screen.getByTestId("update-banner")).getByRole("button", { name: "Update Axe" }));
    await eventually(() => expect(api.calls.map((c) => c.method)).toContain("downloadUpdate"));
  });

  it("installs a downloaded update at once (signed)", async () => {
    const api = new MockApi();
    api.setUpdates({ mode: "signed", phase: "ready", release: { version: "0.20.0", channel: "beta", page: "https://x", schema: 53 }, nodeSkew: { host: "h", need: 3, have: 2, version: "0.19.4" } });
    const { user } = mountApp(api);
    const banner = await screen.findByTestId("update-banner");
    await user.click(within(banner).getByRole("button", { name: "Update Axe" }));
    await eventually(() => expect(api.calls.map((c) => c.method)).toContain("installUpdate"));
    expect(api.calls.map((c) => c.method)).not.toContain("checkUpdates");
  });
});

describe("axe-desktop://connect", () => {
  const LINK = { server: "https://changhao.axe-os.app", host: "changhao.axe-os.app", code: "PAIR-8X2M-QQQQ" };

  it("creates a remote profile and enrolls this Mac with the link's code", async () => {
    const api = new MockApi();
    api.probe = { status: "connected", host: LINK.host, serverVersion: "0.12.0", serverProtocol: 2, capabilities: [], missing: [] };
    const { user } = mountApp(api);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    await act(async () => api.pushPairing(LINK));
    const dialog = await screen.findByRole("dialog", { name: "Connect to changhao.axe-os.app?" });
    expect(dialog.textContent).toContain("Connects Axe on this Mac to an Axe Cloud instance.");
    expect(dialog.textContent).toContain("That server's bots can then work here too. Change it any time in Settings → Nodes.");
    // Plain words: none of the terms a new user has no way to know.
    expect(dialog.textContent).not.toMatch(/BYO|Ed25519|profile|axe-desktop:/i);
    // The link does not say whose instance it is, so neither does the dialog.
    expect(dialog.textContent).not.toMatch(/\byour\b/i);
    const node = within(dialog).getByRole("checkbox", { name: "Let agents run on this Mac" }) as HTMLInputElement;
    expect(node.checked).toBe(false);
    // The code never shows.
    expect(document.body.textContent).not.toContain(LINK.code);
    expect(within(dialog).getByText(LINK.server)).toBeTruthy();
    expect(within(dialog).getByRole("note").textContent).toBe(`Connect only if you know and trust ${LINK.host}: agents you let run on this Mac do that server's work.`);
    // Nothing reaches the server before the click.
    expect(api.calls.map((c) => c.method)).not.toContain("testConnection");
    expect(within(dialog).queryByLabelText(/API key/)).toBeNull();
    await user.click(node);
    await user.click(within(dialog).getByRole("button", { name: "Connect" }));
    expect(api.calls.find((c) => c.method === "testConnection")?.args).toEqual([LINK.server, undefined]);
    await eventually(() => expect(screen.queryByRole("dialog", { name: /Connect to/ })).toBeNull());
    expect(api.calls.find((c) => c.method === "createProfile")?.args).toEqual(["remote", true, true]);
    expect(api.keysSent).toEqual([LINK.code]);
    expect(api.calls.map((c) => c.method)).toContain("dismissPairing");
    const p = api.profiles.profiles.at(-1)!;
    expect(api.profiles.activation.activeId).toBe(p.id);
    expect(p.node.enrollment?.name).toBe("macbook-pro-2");
  });

  it("asks for the API key only when the server wants one; Cancel forgets the link", async () => {
    const api = new MockApi();
    api.probe = { status: "unauthorized", host: LINK.host, serverVersion: "", serverProtocol: 0, capabilities: [], missing: [] };
    const { user } = mountApp(api);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    await act(async () => api.pushPairing(LINK));
    const dialog = await screen.findByRole("dialog", { name: "Connect to changhao.axe-os.app?" });
    const connect = within(dialog).getByRole("button", { name: "Connect" }) as HTMLButtonElement;
    await user.click(connect);
    const key = (await within(dialog).findByLabelText("API key for changhao.axe-os.app")) as HTMLInputElement;
    expect(api.calls.map((c) => c.method)).not.toContain("createProfile");
    expect(connect.disabled).toBe(true);
    await user.type(key, "axe_live_SECRET");
    expect(connect.disabled).toBe(false);
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await eventually(() => expect(screen.queryByRole("dialog", { name: /Connect to/ })).toBeNull());
    expect(api.pairing).toBeNull();
    expect(api.calls.map((c) => c.method)).not.toContain("createProfile");
  });

  it("another host: warns, and the node starts off", async () => {
    const api = new MockApi();
    mountApp(api);
    await act(async () => api.pushPairing({ server: "https://axe.example.com", host: "axe.example.com", code: "ABCD-EFGH" }));
    const dialog = await screen.findByRole("dialog", { name: "Connect to axe.example.com?" });
    expect(within(dialog).getByRole("note").textContent).toMatch(/Not the address of an Axe Cloud instance\. Connect only if you know and trust axe\.example\.com:/);
    expect((within(dialog).getByRole("checkbox", { name: "Let agents run on this Mac" }) as HTMLInputElement).checked).toBe(false);
    expect(dialog.textContent).toContain("Connects Axe on this Mac to this server.");
  });

  it("a tunnel, blob or look-alike host is not an Axe Cloud instance", async () => {
    const api = new MockApi();
    mountApp(api);
    for (const host of ["t-web1-changhao.axe-os.app", "b-changhao.axe-os.app", "axe-os.app", "x.changhao.axe-os.app", "changhao.axe-os.app:8443", "changhao.axe-os.app.example.com"]) {
      await act(async () => api.pushPairing({ server: `https://${host}`, host, code: "ABCD-EFGH" }));
      const dialog = await screen.findByRole("dialog", { name: `Connect to ${host}?` });
      expect(within(dialog).getByRole("note").textContent).toMatch(/^Not the address of an Axe Cloud instance\./);
      expect((within(dialog).getByRole("checkbox", { name: "Let agents run on this Mac" }) as HTMLInputElement).checked).toBe(false);
      expect(dialog.textContent).toContain("Connects Axe on this Mac to this server.");
    }
  });

  it("plain http to an Axe Cloud host is not Axe Cloud: warns, notes plain http, and the node starts off", async () => {
    const api = new MockApi();
    mountApp(api);
    await act(async () => api.pushPairing({ server: "http://changhao.axe-os.app", host: "changhao.axe-os.app", code: "ABCD-EFGH" }));
    const dialog = await screen.findByRole("dialog", { name: "Connect to changhao.axe-os.app?" });
    const notes = within(dialog).getAllByRole("note").map((n) => n.textContent);
    expect(notes).toEqual([expect.stringMatching(/^Not the address of an Axe Cloud instance\./), `${PLAIN_HTTP_WARNING}.`]);
    expect((within(dialog).getByRole("checkbox", { name: "Let agents run on this Mac" }) as HTMLInputElement).checked).toBe(false);
    expect(dialog.textContent).toContain("Connects Axe on this Mac to this server.");
  });

  it("notes plain http only for a host outside this Mac or a LAN", async () => {
    const api = new MockApi();
    mountApp(api);
    await act(async () => api.pushPairing({ server: "http://10-0-0-5.nip.io:8790", host: "10-0-0-5.nip.io:8790", code: "ABCD-EFGH" }));
    let dialog = await screen.findByRole("dialog", { name: "Connect to 10-0-0-5.nip.io:8790?" });
    expect(within(dialog).getByText(`${PLAIN_HTTP_WARNING}.`)).toBeTruthy();
    expect((within(dialog).getByRole("checkbox", { name: "Let agents run on this Mac" }) as HTMLInputElement).checked).toBe(false);
    await act(async () => api.pushPairing({ server: "http://192.168.1.20:8790", host: "192.168.1.20:8790", code: "ABCD-EFGH" }));
    dialog = await screen.findByRole("dialog", { name: "Connect to 192.168.1.20:8790?" });
    expect(within(dialog).getAllByRole("note").map((n) => n.textContent)).toEqual([expect.stringMatching(/^Not the address of an Axe Cloud instance\./)]);
    expect(within(dialog).queryByText(`${PLAIN_HTTP_WARNING}.`)).toBeNull();
  });

  const PAIR = { server: "https://changhao.axe-os.app", host: "changhao.axe-os.app", pair: `axe_p_${"k".repeat(43)}` };

  it("a pairing link connects in one step: Main trades the code, no key is typed", async () => {
    const api = new MockApi();
    const { user } = mountApp(api);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    await act(async () => api.pushPairing(PAIR));
    const dialog = await screen.findByRole("dialog", { name: "Connect to changhao.axe-os.app?" });
    expect(document.body.textContent).not.toContain(PAIR.pair);
    expect(within(dialog).queryByLabelText(/API key/)).toBeNull();
    expect(api.calls.map((c) => c.method)).not.toContain("connectPairing");
    // One switch and Connect: the Mac is paired and runs agents.
    await user.click(within(dialog).getByRole("checkbox", { name: "Let agents run on this Mac" }));
    await user.click(within(dialog).getByRole("button", { name: "Connect" }));
    await eventually(() => expect(screen.queryByRole("dialog", { name: /Connect to/ })).toBeNull());
    expect(api.calls.find((c) => c.method === "connectPairing")?.args).toEqual([true]);
    // No probe, no typed key, no key through the renderer.
    expect(api.calls.map((c) => c.method)).not.toContain("testConnection");
    expect(api.calls.map((c) => c.method)).not.toContain("createProfile");
    expect(api.keysSent).toEqual([]);
    const p = api.profiles.profiles.at(-1)!;
    expect(p.server).toMatchObject({ mode: "remote", url: PAIR.server, hasKey: true });
    expect(api.profiles.activation.activeId).toBe(p.id);
  });

  it("a used or expired pairing code falls back to the API key", async () => {
    const api = new MockApi();
    api.failing.set("connectPairing", { status: 400, error: "This pairing link was already used or has expired" });
    api.probe = { status: "connected", host: PAIR.host, serverVersion: "0.12.0", serverProtocol: 2, capabilities: [], missing: [] };
    const { user } = mountApp(api);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    await act(async () => api.pushPairing(PAIR));
    const dialog = await screen.findByRole("dialog", { name: "Connect to changhao.axe-os.app?" });
    const connect = within(dialog).getByRole("button", { name: "Connect" }) as HTMLButtonElement;
    await user.click(connect);
    expect((await within(dialog).findByRole("alert")).textContent).toContain(
      "This pairing link was already used or has expired. Enter an API key for changhao.axe-os.app instead.",
    );
    const key = within(dialog).getByLabelText("API key for changhao.axe-os.app") as HTMLInputElement;
    expect(connect.disabled).toBe(true);
    await user.type(key, "axe_k_TYPED");
    await user.click(connect);
    await eventually(() => expect(screen.queryByRole("dialog", { name: /Connect to/ })).toBeNull());
    expect(api.calls.filter((c) => c.method === "connectPairing")).toHaveLength(1);
    expect(api.calls.find((c) => c.method === "createProfile")?.args).toEqual(["remote", false, true]);
    expect(api.keysSent).toEqual(["axe_k_TYPED", "axe_k_TYPED"]);
  });

  it("shows a link that arrived before the window opened", async () => {
    const api = new MockApi();
    api.pairing = LINK;
    mountApp(api);
    expect(await screen.findByRole("dialog", { name: "Connect to changhao.axe-os.app?" })).toBeTruthy();
  });
});

describe("HUD: no runtime on this Mac", () => {
  it("a local profile's chat says so and links to Settings' Runtimes", async () => {
    const api = new MockApi();
    api.runtimes = [runtimeOf("claude-code", "claude-1", false)];
    api.setProfiles({ activation: { ...api.profiles.activation, node: "running" } });
    const { user } = mountApp(api);
    const banner = await screen.findByTestId("runtime-banner");
    expect(banner.textContent).toBe(
      "No runtime connected on this MacYour local node is running, but bots cannot execute until a runtime is logged in.Connect runtime",
    );
    await user.click(within(banner).getByRole("button", { name: "Connect runtime" }));
    const pane = await screen.findByTestId("runtimes");
    expect(await within(pane).findByRole("button", { name: "Log in Claude 1" })).toBeTruthy();
    expect(api.calls.filter((c) => c.method === "openPortal")).toHaveLength(0);
  });

  it("not with a runtime that can run work, nor on a remote profile", async () => {
    const api = new MockApi();
    mountApp(api);
    await eventually(() => expect(api.calls.map((c) => c.method)).toContain("getRuntimes"));
    expect(screen.queryByTestId("runtime-banner")).toBeNull();

    const remote = new MockApi();
    remote.runtimes = [];
    await act(async () => void (await remote.createProfile({ server: { mode: "remote", url: "https://axe.example.com" }, node: { enabled: false } }, true)));
    mountApp(remote);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    await eventually(() => expect(remote.calls.map((c) => c.method)).toContain("listChats"));
    expect(remote.calls.map((c) => c.method)).not.toContain("getRuntimes");
    expect(screen.queryByTestId("runtime-banner")).toBeNull();
  });
});
