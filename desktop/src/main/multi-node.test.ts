/**
 * The multi-node contract in Main (store doc
 * harvis/docs/decisions/axe-multi-node-ux.md, decisions D and E): the
 * activator enrolls a node before it starts it (a failed enrollment is a
 * failed node, the profile stays usable), IPC turns a node off as drain and
 * keep enrolled or also removes it, a pairing link's code goes to the
 * enroller, a 426 tells the client the server's `min_protocol`, and the
 * update service carries the node's skew.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CH } from "../shared/ipc";
import { CAP } from "@axe-os/client-core";
import { fakeBox } from "../test/fake-box";
import { ClientBridge, type BridgeDeps } from "./client/client-bridge";
import { DraftStore } from "./drafts";
import { registerIpc } from "./ipc";
import type { StopHow } from "./profile/parts";
import { ProfileActivator } from "./profile/profile-activator";
import { ProfileStore, type Profile } from "./profile/profile-store";
import { AppSettingsStore } from "./settings";
import { UpdateService } from "./updater/update-service";
import type { ServerRange } from "../shared/updates";

const rendererFile = "/app/out/renderer/index.html";
const APP = { url: `file://${rendererFile}` };

type Link = { server: string; host: string; code?: string; pair?: string };
const LINK: Link = { server: "https://me.axe-os.app", host: "me.axe-os.app", code: "PAIR-1234" };

function rig(opts: { prepare?: (p: Profile) => Promise<Profile>; removeFails?: boolean; answer?: StopHow | "cancel"; link?: Link; redeem?: (server: string, code: string) => Promise<string> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "axe-multinode-"));
  const store = new ProfileStore({ file: join(dir, "profiles.json"), root: join(dir, "profiles"), box: fakeBox() });
  const log: string[] = [];
  let running: string | null = null;
  let link: Link | null = opts.link ?? LINK;
  const activator = new ProfileActivator({
    store,
    server: { start: async () => "remote", stop: async () => {}, status: async () => "remote", stale: async () => false },
    node: {
      start: async (p, s) => {
        log.push(`start ${p.id} ${p.node.enrollment?.name ?? "-"} key=${s.nodeKey ?? "-"}`);
        running = p.id;
        return "running";
      },
      stop: async (p, how?: StopHow) => {
        log.push(`stop ${p.id} ${how ?? "drain"}`);
        running = null;
      },
      status: async () => (running ? "running" : "stopped"),
      stale: async () => false,
      activeRuns: async () => 1,
    },
    client: { disconnect: () => {}, connect: async () => {} },
    pointers: () => {},
    // Turning off never asks (the user chose Drain & stop): "cancel" would show it.
    confirmDrain: async (q) => (log.push(`asked ${q.action}`), opts.answer ?? "cancel"),
    enroll: {
      prepare:
        opts.prepare ??
        (async (p) => {
          log.push(`prepare ${p.id}`);
          if (p.node.enrollment || p.server.mode !== "remote") return p;
          return store.enroll(p.id, { name: "macbook-pro-2", requested: "macbook-pro", pubkey: "k", server: p.server.url, identity: "{}", epoch: 0 });
        }),
    },
  });
  const offered: [string, string][] = [];
  const removed: string[] = [];
  const handlers = new Map<string, (e: never, ...a: unknown[]) => unknown>();
  registerIpc(
    { handle: (c, fn) => void handlers.set(c, fn), on: () => {} },
    {
      bridge: { serverUrl: "https://me.axe-os.app", state: { principal: "owner" } } as unknown as ClientBridge,
      drafts: new DraftStore(join(dir, "drafts.json")),
      profiles: {
        store,
        activator,
        settings: new AppSettingsStore(join(dir, "settings.json")),
        probe: async () => ({ status: "connected", host: "h", serverVersion: "1", serverProtocol: 2, capabilities: [], missing: [] }),
        detectLocal: async () => false,
        reveal: () => {},
        notify: () => {},
        enroller: {
          offerCode: (id, code) => void offered.push([id, code]),
          remove: async (p) => {
            if (opts.removeFails) throw new Error(`${p.node.enrollment!.name} was not removed on me.axe-os.app: node has bound bots`);
            removed.push(p.node.enrollment!.name);
            store.dropEnrollment(p.id);
          },
          forget: (p) => void log.push(`forget ${p.id}`),
        },
        pairing: { get: () => link, clear: () => (log.push("pairing cleared"), (link = null)) },
        redeemPairing: opts.redeem,
      },
      app: { rendererFile },
      openExternal: async () => {},
    },
  );
  const call = (ch: string, ...args: unknown[]) => handlers.get(ch)!({ senderFrame: APP } as never, ...args) as Promise<{ ok: boolean; status?: number; error?: string; value?: unknown }>;
  const remote = async (joinCode?: string) => {
    const r = await call(CH.createProfile, { name: "Cloud", server: { mode: "remote", url: "https://me.axe-os.app", apiKey: "axe_k_key" }, node: { enabled: true, ...(joinCode ? { joinCode } : {}) } }, true);
    const id = (r.value as { id: string }).id;
    await activator.whenIdle();
    return id;
  };
  return { store, activator, call, log, offered, removed, remote };
}

describe("enrolling before the node starts", () => {
  it("prepares the node, then starts it on its enrollment", async () => {
    const t = rig();
    const id = await t.remote();
    expect(t.log).toEqual([`prepare ${id}`, `start ${id} macbook-pro-2 key=-`]);
    expect(t.activator.state).toMatchObject({ phase: "ready", node: "running" });
    expect(t.store.views()[0]!.node.enrollment).toEqual({ name: "macbook-pro-2", requested: "macbook-pro", pubkey: "k", server: "https://me.axe-os.app" });
  });

  it("a failed enrollment is a failed node; the profile stays usable", async () => {
    const t = rig({ prepare: async () => Promise.reject(new Error("enrolling it needs the server's API key (Settings → Server)")) });
    await t.remote();
    expect(t.activator.state).toMatchObject({ phase: "ready", node: "failed", error: "Local node: enrolling it needs the server's API key (Settings → Server)" });
    expect(t.log.filter((l) => l.startsWith("start"))).toEqual([]);
  });

  it("hands a pairing link's join code to the enroller, and the link to the renderer", async () => {
    const t = rig();
    const id = await t.remote("PAIR-1234");
    expect(t.offered).toEqual([[id, "PAIR-1234"]]);
    expect(await t.call(CH.getPairing)).toEqual({ ok: true, value: { server: "https://me.axe-os.app", host: "me.axe-os.app", code: "PAIR-1234" } });
    await t.call(CH.dismissPairing);
    expect(t.log).toContain("pairing cleared");
  });
});

describe("one-step pairing (task 3715)", () => {
  const pair = `axe_p_${"x".repeat(43)}`;

  it("trades the link's pairing code for a key, stores it, enrolls with it and clears the link", async () => {
    const redeemed: [string, string][] = [];
    const t = rig({ link: { server: "https://me.axe-os.app", host: "me.axe-os.app", pair }, redeem: async (s, c) => (redeemed.push([s, c]), "axe_k_PAIRED") });
    const r = await t.call(CH.connectPairing, { node: true });
    expect(r).toMatchObject({ ok: true, value: { name: "me.axe-os.app", server: { mode: "remote", url: "https://me.axe-os.app", hasKey: true }, node: { enabled: true } } });
    expect(redeemed).toEqual([["https://me.axe-os.app", pair]]);
    const id = (r.value as { id: string }).id;
    expect(t.store.secret(t.store.get(id)!.server.tokenRef)).toBe("axe_k_PAIRED");
    // The key is nowhere in what the renderer gets.
    expect(JSON.stringify(r)).not.toContain("axe_k_PAIRED");
    expect(t.offered).toEqual([]);
    expect(t.log).toContain("pairing cleared");
    await t.activator.whenIdle();
    expect(t.activator.state.activeId).toBe(id);
    // Used: a second press has no link.
    expect(await t.call(CH.connectPairing, { node: true })).toMatchObject({ ok: false, status: 409 });
  });

  it("a refused code creates nothing and keeps the link for the typed key", async () => {
    const { PairingError } = await import("./client/pairing");
    const t = rig({ link: { server: "https://me.axe-os.app", host: "me.axe-os.app", pair }, redeem: async () => Promise.reject(new PairingError(400, "This pairing link was already used or has expired")) });
    expect(await t.call(CH.connectPairing, { node: false })).toEqual({ ok: false, status: 400, error: "This pairing link was already used or has expired" });
    expect(t.store.views()).toEqual([]);
    expect(t.log).not.toContain("pairing cleared");
    expect((await t.call(CH.getPairing)).value).toMatchObject({ pair });
  });

  it("a join-code link has nothing to trade; payloads are checked", async () => {
    const t = rig({ redeem: async () => "never" });
    expect(await t.call(CH.connectPairing, { node: true })).toMatchObject({ ok: false, status: 409 });
    expect(await t.call(CH.connectPairing, { node: "yes" })).toMatchObject({ ok: false, status: 400 });
    expect(await t.call(CH.connectPairing, { node: true, server: "https://evil.example.com" })).toMatchObject({ ok: false, status: 400 });
  });
});

describe("turning the node off (decision D)", () => {
  it("drains and stops it without asking again, and keeps it enrolled", async () => {
    const t = rig();
    const id = await t.remote();
    t.log.length = 0;
    expect(await t.call(CH.updateProfile, id, { nodeEnabled: false })).toMatchObject({ ok: true, value: { node: { enabled: false, enrollment: { name: "macbook-pro-2" } } } });
    await t.activator.whenIdle();
    expect(t.log).toEqual([`stop ${id} drain`]);
    expect(t.activator.runningIds.node).toBeNull();
    expect(t.removed).toEqual([]);
    // On again: the same enrollment, never a new slot.
    await t.call(CH.updateProfile, id, { nodeEnabled: true });
    await t.activator.whenIdle();
    expect(t.log.at(-1)).toBe(`start ${id} macbook-pro-2 key=-`);
  });

  it("with removeNode: stops it first, then removes it on the server", async () => {
    const t = rig();
    const id = await t.remote();
    t.log.length = 0;
    expect(await t.call(CH.updateProfile, id, { nodeEnabled: false, removeNode: true })).toMatchObject({ ok: true, value: { node: { enabled: false } } });
    expect(t.log).toEqual([`stop ${id} drain`]);
    expect(t.removed).toEqual(["macbook-pro-2"]);
    expect(t.store.get(id)!.node.enrollment).toBeUndefined();
  });

  it("a refused removal says why and keeps the enrollment", async () => {
    const t = rig({ removeFails: true });
    const id = await t.remote();
    expect(await t.call(CH.updateProfile, id, { nodeEnabled: false, removeNode: true })).toEqual({
      ok: false,
      status: 502,
      error: "macbook-pro-2 was not removed on me.axe-os.app: node has bound bots",
    });
    expect(t.store.get(id)!.node).toMatchObject({ enabled: false, enrollment: { name: "macbook-pro-2" } });
    // Tried again once the node is off: nothing to stop, just the removal.
    const ok = rig();
    const pid = await ok.remote();
    await ok.call(CH.updateProfile, pid, { nodeEnabled: false });
    await ok.activator.whenIdle();
    ok.log.length = 0;
    expect(await ok.call(CH.updateProfile, pid, { nodeEnabled: false, removeNode: true })).toMatchObject({ ok: true });
    expect(ok.log).toEqual([]);
    expect(ok.removed).toEqual(["macbook-pro-2"]);
  });

  it("deleting the profile keeps the node enrolled unless asked; a refused removal keeps the profile", async () => {
    // Deleting the active profile asks Drain / Force / Cancel for its runs, as before.
    const t = rig({ answer: "drain" });
    const keep = await t.remote();
    expect(await t.call(CH.deleteProfile, keep)).toEqual({ ok: true, value: null });
    expect(t.removed).toEqual([]);
    // Its key leaves this Mac's disk with the profile.
    expect(t.log).toContain(`forget ${keep}`);
    const gone = await t.remote();
    expect(await t.call(CH.deleteProfile, gone, { removeNode: true })).toEqual({ ok: true, value: null });
    expect(t.removed).toEqual(["macbook-pro-2"]);
    expect(await t.call(CH.deleteProfile, "nope", { removeNode: "yes" })).toMatchObject({ ok: false, status: 400 });

    expect(t.log.filter((l) => l.startsWith("asked"))).toEqual(["asked switch", "asked switch"]);
    const f = rig({ removeFails: true, answer: "drain" });
    const id = await f.remote();
    expect(await f.call(CH.deleteProfile, id, { removeNode: true })).toMatchObject({ ok: false, status: 502 });
    expect(f.store.get(id)).toBeDefined();
  });
});

describe("426 and the update service", () => {
  it("the client learns the server's min_protocol from a 426 and from /api/version", async () => {
    let levels: { min_protocol: number; min_node_protocol?: number } = { min_protocol: 2 };
    let refuse = false;
    const fetch: BridgeDeps["fetch"] = async (url) => {
      const path = new URL(String(url)).pathname;
      if (path === "/healthz") return new Response("ok");
      if (refuse) return Response.json({ code: "upgrade_required", error: "server needs protocol >= 6, this client is 2: run axe upgrade", min_protocol: 6 }, { status: 426 });
      if (path === "/api/version") return Response.json({ version: "0.19.4", protocol: 6, ...levels, capabilities: [CAP.chatWs] });
      return Response.json([]);
    };
    const b = new ClientBridge(
      { serverUrl: "https://me.axe-os.app" },
      { fetch, openWs: () => ({ close: () => {}, send: () => {}, on: () => {}, once: () => {}, readyState: 0 }) as never },
    );
    await b.configure({ serverUrl: "https://me.axe-os.app" });
    expect(b.state.minProtocol).toBe(2);
    // The local node is held to the nodes' own minimum.
    levels = { min_protocol: 0, min_node_protocol: 5 };
    await b.configure({ serverUrl: "https://me.axe-os.app" });
    expect(b.state.minProtocol).toBe(5);
    refuse = true;
    const r = await b.listChats();
    expect(r).toMatchObject({ ok: false, status: 426 });
    expect(b.state).toMatchObject({ status: "client_too_old", minProtocol: 6 });
    b.stop();
  });

  it("a node skew is kept, checks at once, and survives a profile switch", async () => {
    let checks = 0;
    let active: ServerRange | null = null;
    const svc = new UpdateService({
      mode: "unsigned",
      current: "0.19.4",
      channel: "beta",
      servers: () => ({ active, others: [] }),
      feed: { newest: async () => (checks++, null) },
      localSchema: () => null,
      openExternal: () => {},
      clock: { now: () => 0, setTimeout: () => 0, clearTimeout: () => {} },
    });
    const seen: unknown[] = [];
    svc.onChange((s) => seen.push(s.nodeSkew));
    const skew = { host: "me.axe-os.app", need: 6, have: 2, version: "axe 0.19.4" };
    svc.setNodeSkew(skew);
    await svc.whenIdle();
    expect(checks).toBe(1);
    expect(svc.state).toMatchObject({ phase: "up_to_date", nodeSkew: skew });
    svc.setNodeSkew({ ...skew });
    await svc.whenIdle();
    expect(checks).toBe(1);
    active = { profile: "cloud", host: "me.axe-os.app", range: { min: "0.18.0", max: "0.20.0", recommended: "0.19.5" } };
    svc.serverChanged();
    await svc.whenIdle();
    expect(svc.state.nodeSkew).toEqual(skew);
    svc.setNodeSkew(null);
    expect(svc.state.nodeSkew).toBeNull();
    expect(seen.at(-1)).toBeNull();
  });
});
