/**
 * NodeEnroller on a real disk and a real ProfileStore, with a fake
 * `axe node join` (it writes the identity file the way
 * crates/axe-core/src/node_identity.rs `join_server` does) and a fake
 * server (join codes, names that are never reused, DELETE). Decision D of
 * store doc harvis/docs/decisions/axe-multi-node-ux.md: auto-enroll once,
 * a taken host name gets `-2`, never a taken slot; the key stays sealed;
 * remove only when asked.
 */
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fakeBox } from "../../test/fake-box";
import { ProfileStore } from "../profile/profile-store";
import { identityFile, nodeHostName, NodeEnroller, publicKeyOf, RESTORE_MARGIN, type JoinRunner } from "./node-enroller";

const API_KEY = "axe_live_SECRET_owner_key_1234";

/** An Ed25519 key as ring makes it (PKCS#8 v2: seed and public key). */
function ringKey(): { pkcs8: string; pub: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const seed = privateKey.export({ format: "der", type: "pkcs8" }).subarray(16);
  const pub = publicKey.export({ format: "der", type: "spki" }).subarray(12);
  const der = Buffer.concat([Buffer.from("3053020101300506032b657004220420", "hex"), seed, Buffer.from("a123032100", "hex"), pub]);
  return { pkcs8: der.toString("base64url"), pub: pub.toString("base64url") };
}

function setup(opts: { taken?: string[]; deleteStatus?: number; noJoinCodes?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "axe-enroll-"));
  const store = new ProfileStore({ file: join(dir, "profiles.json"), root: join(dir, "profiles"), box: fakeBox() });
  const nodes = new Set(opts.taken ?? []);
  const removed = new Set<string>();
  const codes = new Set<string>();
  const calls: { method: string; path: string; auth: string | null }[] = [];
  const joins: { server: string; code: string; name: string; file: string }[] = [];
  let seq = 0;
  const fetch = async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    const auth = new Headers(init?.headers).get("authorization");
    calls.push({ method: init?.method ?? "GET", path: u.pathname, auth });
    if (auth !== `Bearer ${API_KEY}`) return Response.json({ error: "unauthorized" }, { status: 401 });
    if (u.pathname === "/api/nodes/join-codes") {
      if (opts.noJoinCodes) return new Response("not found", { status: 404 });
      const code = `CODE-${++seq}`;
      codes.add(code);
      return Response.json({ code, expires_at: 0 }, { status: 201 });
    }
    const m = /^\/api\/nodes\/([^/]+)$/.exec(u.pathname);
    if (m && init?.method === "DELETE") {
      if (opts.deleteStatus) return Response.json({ error: "node has bound bots; move them first" }, { status: opts.deleteStatus });
      if (!nodes.has(m[1]!)) return Response.json({ error: "no such node" }, { status: 404 });
      removed.add(m[1]!);
      return Response.json({ removed: m[1] });
    }
    if (m && (init?.method ?? "GET") === "GET") {
      if (!nodes.has(m[1]!)) return Response.json({ code: "not_found", error: `node ${m[1]} not found` }, { status: 404 });
      return Response.json({ name: m[1], state: removed.has(m[1]!) ? "removed" : "active" });
    }
    return new Response("not found", { status: 404 });
  };
  // `axe node join`: the server's free_name (never a taken name, removed ones too).
  const join_: JoinRunner = async ({ server, code, name, file }) => {
    joins.push({ server, code, name, file });
    if (!codes.delete(code) && !code.startsWith("PAIR-")) throw new Error("invalid, used or expired join code");
    let n = name;
    for (let i = 2; nodes.has(n); i++) n = `${name}-${i}`;
    nodes.add(n);
    const k = ringKey();
    writeFileSync(file, JSON.stringify({ key: k.pkcs8, server, name: n, epoch: 0 }), { mode: 0o600 });
  };
  const enroller = new NodeEnroller({ store, axe: "/Applications/Axe Desktop.app/Contents/Resources/bin/axe", env: async () => ({ HOME: dir, PATH: "/usr/bin" }), fetch, join: join_, hostName: () => "macbook-pro" });
  const remote = (apiKey: string | undefined = API_KEY, nodeKey?: string) =>
    store.create({ name: "Cloud", server: { mode: "remote", url: "https://me.axe-os.app", apiKey }, node: { enabled: true, nodeKey } });
  return { dir, store, enroller, nodes, removed, calls, joins, remote };
}

describe("NodeEnroller", () => {
  it("enrolls a remote profile's node once, as host-name-2 when the name is taken", async () => {
    const t = setup({ taken: ["macbook-pro"] });
    const p = t.remote();
    const got = await t.enroller.prepare(p);
    expect(t.calls[0]).toEqual({ method: "POST", path: "/api/nodes/join-codes", auth: `Bearer ${API_KEY}` });
    expect(t.joins).toEqual([{ server: "https://me.axe-os.app", code: "CODE-1", name: "macbook-pro", file: identityFile(p.node.dir!) }]);
    expect(got.node.enrollment).toMatchObject({ name: "macbook-pro-2", requested: "macbook-pro", server: "https://me.axe-os.app", epoch: 0 });
    const file = identityFile(p.node.dir!);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const id = JSON.parse(readFileSync(file, "utf8")) as { key: string };
    expect(got.node.enrollment!.pubkey).toBe(publicKeyOf(id.key));
    // Sealed in profiles.json: the private key never in clear, never in a view.
    const raw = readFileSync(join(t.dir, "profiles.json"), "utf8");
    expect(raw).not.toContain(id.key);
    expect(JSON.stringify(t.store.views())).not.toContain(id.key);
    expect(t.store.views()[0]!.node).toMatchObject({ enabled: true, enrollment: { name: "macbook-pro-2", requested: "macbook-pro" } });
    expect(JSON.stringify(t.store.views())).not.toContain("identityRef");

    // Every later start reuses it: no new code, no new join, no new slot.
    await t.enroller.prepare(t.store.get(p.id)!);
    await t.enroller.prepare(t.store.get(p.id)!);
    expect(t.joins).toHaveLength(1);
    expect([...t.nodes]).toEqual(["macbook-pro", "macbook-pro-2"]);
  });

  it("joins again as a new slot once its node was removed on the server, never before (task 4237)", async () => {
    const t = setup();
    const p = await t.enroller.prepare(t.remote());
    expect(p.node.enrollment!.name).toBe("macbook-pro");
    // A start asks the server first; while it has the node, nothing changes.
    await t.enroller.prepare(t.store.get(p.id)!);
    expect(t.calls.at(-1)).toEqual({ method: "GET", path: "/api/nodes/macbook-pro", auth: `Bearer ${API_KEY}` });
    expect(t.joins).toHaveLength(1);
    const first = readFileSync(identityFile(p.node.dir!), "utf8");
    // The owner removed it (Portal → Nodes, `axe node rm`): its key is revoked.
    t.removed.add("macbook-pro");
    const got = await t.enroller.prepare(t.store.get(p.id)!);
    expect(t.joins).toHaveLength(2);
    expect(got.node.enrollment).toMatchObject({ name: "macbook-pro-2", requested: "macbook-pro" });
    const now = JSON.parse(readFileSync(identityFile(p.node.dir!), "utf8")) as { name: string; key: string };
    expect(now.name).toBe("macbook-pro-2");
    expect(now.key).not.toBe((JSON.parse(first) as { key: string }).key);
    // A server that does not know the name at all: gone too.
    t.nodes.delete("macbook-pro-2");
    await t.enroller.prepare(t.store.get(p.id)!);
    expect(t.joins).toHaveLength(3);
  });

  it("keeps its enrollment when the server cannot say (unreachable, or no API key)", async () => {
    const t = setup();
    const p = await t.enroller.prepare(t.remote());
    t.removed.add("macbook-pro");
    const offline = new NodeEnroller({ store: t.store, axe: "/x/axe", env: async () => ({ HOME: t.dir, PATH: "/usr/bin" }), fetch: async () => { throw new TypeError("fetch failed"); }, join: async () => { throw new Error("no join"); } });
    expect((await offline.prepare(t.store.get(p.id)!)).node.enrollment!.name).toBe("macbook-pro");
    expect(existsSync(identityFile(p.node.dir!))).toBe(true);
  });

  it("puts a lost identity file back well above the epoch the node last used", async () => {
    const t = setup();
    const p = await t.enroller.prepare(t.remote());
    const file = identityFile(p.node.dir!);
    // The node raised its epoch at three starts.
    const id = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    writeFileSync(file, JSON.stringify({ ...id, epoch: 3 }), { mode: 0o600 });
    await t.enroller.prepare(t.store.get(p.id)!);
    expect(t.store.get(p.id)!.node.enrollment!.epoch).toBe(3);
    rmSync(file);
    await t.enroller.prepare(t.store.get(p.id)!);
    // launchd may have restarted it since: a margin keeps it above the server's.
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ ...id, epoch: 3 + RESTORE_MARGIN });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(t.joins).toHaveLength(1);
  });

  it("uses a pairing link's join code instead of minting one", async () => {
    const t = setup();
    const p = t.remote(undefined);
    t.enroller.offerCode(p.id, "PAIR-8x2m");
    const got = await t.enroller.prepare(p);
    expect(t.calls).toEqual([]);
    expect(t.joins[0]!.code).toBe("PAIR-8x2m");
    expect(got.node.enrollment!.name).toBe("macbook-pro");
  });

  it("leaves open, older, local and key-based servers' nodes as they were", async () => {
    const t = setup();
    // No API key and no link: an open LAN server's node runs without an identity.
    const noKey = t.store.create({ name: "Open", server: { mode: "remote", url: "https://me.axe-os.app" }, node: { enabled: true } });
    expect((await t.enroller.prepare(noKey)).node.enrollment).toBeUndefined();
    // A server before join codes: the same.
    const old = setup({ noJoinCodes: true });
    expect((await old.enroller.prepare(old.remote())).node.enrollment).toBeUndefined();
    expect(old.joins).toEqual([]);
    const legacy = t.remote(API_KEY, "axe_node_legacy_key");
    expect((await t.enroller.prepare(legacy)).node.enrollment).toBeUndefined();
    const local = t.store.create({ server: { mode: "local" }, node: { enabled: true } });
    // A stray identity file (a removed enrollment's) is not used.
    writeFileSync(identityFile(local.node.dir!), "{}");
    expect((await t.enroller.prepare(local)).node.enrollment).toBeUndefined();
    expect(existsSync(identityFile(local.node.dir!))).toBe(false);
    expect(t.joins).toEqual([]);
  });

  it("does not join when its key could not be kept", async () => {
    const t = setup();
    const store = new ProfileStore({ file: null, root: join(t.dir, "mem"), box: { kind: () => "unavailable", encrypt: () => "x", decrypt: () => "x" } });
    const p = store.create({ server: { mode: "remote", url: "https://me.axe-os.app" }, node: { enabled: true } });
    const e = new NodeEnroller({ store, axe: "/x/axe", env: async () => ({ HOME: t.dir, PATH: "" }), fetch: async () => new Response(), join: async () => void t.joins.push({ server: "", code: "", name: "", file: "" }) });
    e.offerCode(p.id, "PAIR-1234");
    await expect(e.prepare(p)).rejects.toThrow(/no secure key storage/);
    expect(t.joins).toEqual([]);
  });

  it("stays enrolled when turned off, and refuses another server", async () => {
    const t = setup();
    const p = await t.enroller.prepare(t.remote());
    t.store.update(p.id, { nodeEnabled: false });
    expect(t.store.get(p.id)!.node).toMatchObject({ enabled: false, enrollment: { name: "macbook-pro" } });
    t.store.update(p.id, { nodeEnabled: true });
    await t.enroller.prepare(t.store.get(p.id)!);
    expect(t.joins).toHaveLength(1);
    t.store.update(p.id, { url: "https://other.example.com", apiKey: API_KEY });
    await expect(t.enroller.prepare(t.store.get(p.id)!)).rejects.toThrow(/enrolled as macbook-pro on me.axe-os.app/);
  });

  it("drops a pairing code that failed: the next try mints its own", async () => {
    const t = setup();
    const p = t.remote();
    t.enroller.offerCode(p.id, "STALE-CODE");
    await expect(t.enroller.prepare(p)).rejects.toThrow(/expired join code/);
    expect((await t.enroller.prepare(t.store.get(p.id)!)).node.enrollment!.name).toBe("macbook-pro");
    expect(t.joins.map((j) => j.code)).toEqual(["STALE-CODE", "CODE-1"]);
  });

  it("adopts the identity of an enrollment that was interrupted after the server took it", async () => {
    const t = setup();
    const p = t.remote();
    const file = identityFile(p.node.dir!);
    const k = ringKey();
    writeFileSync(file, JSON.stringify({ key: k.pkcs8, server: "https://me.axe-os.app", name: "macbook-pro", epoch: 0 }), { mode: 0o600 });
    const got = await t.enroller.prepare(p);
    expect(got.node.enrollment).toMatchObject({ name: "macbook-pro", pubkey: k.pub });
    expect(t.joins).toEqual([]);
    // One for another server is not.
    const q = t.remote();
    writeFileSync(identityFile(q.node.dir!), JSON.stringify({ key: k.pkcs8, server: "https://other.example.com", name: "x", epoch: 0 }));
    expect((await t.enroller.prepare(q)).node.enrollment!.name).not.toBe("x");
  });

  it("removes only on the server it joined", async () => {
    const t = setup();
    const p = await t.enroller.prepare(t.remote());
    t.store.update(p.id, { url: "https://other.example.com", apiKey: API_KEY });
    await expect(t.enroller.remove(t.store.get(p.id)!)).rejects.toThrow(/enrolled on me.axe-os.app, not this profile's server/);
    expect(t.calls.filter((c) => c.method === "DELETE")).toEqual([]);
    expect(t.store.get(p.id)!.node.enrollment).toBeDefined();
  });

  it("removes the node on its server only when asked, then enrolls a new slot", async () => {
    const t = setup();
    const p = await t.enroller.prepare(t.remote());
    const file = identityFile(p.node.dir!);
    await t.enroller.remove(t.store.get(p.id)!);
    expect(t.calls.at(-1)).toEqual({ method: "DELETE", path: "/api/nodes/macbook-pro", auth: `Bearer ${API_KEY}` });
    expect(t.store.get(p.id)!.node.enrollment).toBeUndefined();
    expect(existsSync(file)).toBe(false);
    // Its sealed identity is gone too: only the API key is left.
    const saved = JSON.parse(readFileSync(join(t.dir, "profiles.json"), "utf8")) as { secrets: Record<string, string> };
    expect(Object.keys(saved.secrets)).toEqual([t.store.get(p.id)!.server.tokenRef]);
    // On again: a new enrollment, never the removed name.
    const again = await t.enroller.prepare(t.store.get(p.id)!);
    expect(again.node.enrollment!.name).toBe("macbook-pro-2");
  });

  it("keeps the enrollment when the server refuses the removal", async () => {
    const t = setup({ deleteStatus: 409 });
    const p = await t.enroller.prepare(t.remote());
    await expect(t.enroller.remove(t.store.get(p.id)!)).rejects.toThrow(/macbook-pro was not removed on me.axe-os.app: node has bound bots/);
    expect(t.store.get(p.id)!.node.enrollment!.name).toBe("macbook-pro");
    expect(existsSync(identityFile(p.node.dir!))).toBe(true);
  });

  it("forgets a node the server refuses to remove because it is gone already", async () => {
    const t = setup({ deleteStatus: 409 });
    const p = await t.enroller.prepare(t.remote());
    t.removed.add("macbook-pro");
    await t.enroller.remove(t.store.get(p.id)!);
    expect(t.store.get(p.id)!.node.enrollment).toBeUndefined();
    expect(existsSync(identityFile(p.node.dir!))).toBe(false);
  });

  it("reads keys and host names the way axe does", () => {
    const k = ringKey();
    expect(publicKeyOf(k.pkcs8)).toBe(k.pub);
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const v1 = privateKey.export({ format: "der", type: "pkcs8" }).toString("base64url");
    expect(publicKeyOf(v1)).toBe(publicKey.export({ format: "der", type: "spki" }).subarray(12).toString("base64url"));
    expect(nodeHostName("Haos-MacBook-Pro.local")).toBe("haos-macbook-pro");
    expect(nodeHostName("büro mac.lan")).toBe("bromac");
    expect(nodeHostName("...")).toBe("node");
  });
});
