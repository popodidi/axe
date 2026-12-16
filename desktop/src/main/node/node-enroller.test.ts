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
import { identityFile, nodeHostName, NodeEnroller, publicKeyOf, type JoinRunner } from "./node-enroller";

const API_KEY = "axe_live_SECRET_owner_key_1234";

/** An Ed25519 key as ring makes it (PKCS#8 v2: seed and public key). */
function ringKey(): { pkcs8: string; pub: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const seed = privateKey.export({ format: "der", type: "pkcs8" }).subarray(16);
  const pub = publicKey.export({ format: "der", type: "spki" }).subarray(12);
  const der = Buffer.concat([Buffer.from("3053020101300506032b657004220420", "hex"), seed, Buffer.from("a123032100", "hex"), pub]);
  return { pkcs8: der.toString("base64url"), pub: pub.toString("base64url") };
}

function setup(opts: { taken?: string[]; deleteStatus?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "axe-enroll-"));
  const store = new ProfileStore({ file: join(dir, "profiles.json"), root: join(dir, "profiles"), box: fakeBox() });
  const nodes = new Set(opts.taken ?? []);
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
      const code = `CODE-${++seq}`;
      codes.add(code);
      return Response.json({ code, expires_at: 0 }, { status: 201 });
    }
    const m = /^\/api\/nodes\/([^/]+)$/.exec(u.pathname);
    if (m && init?.method === "DELETE") {
      if (opts.deleteStatus) return Response.json({ error: "node has bound bots; move them first" }, { status: opts.deleteStatus });
      return nodes.has(m[1]!) ? Response.json({ removed: m[1] }) : Response.json({ error: "no such node" }, { status: 404 });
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
  return { dir, store, enroller, nodes, calls, joins, remote };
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

  it("puts a lost identity file back above the epoch the node last used", async () => {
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
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ ...id, epoch: 3 });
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

  it("needs the API key to mint a code, and leaves local and key-based nodes alone", async () => {
    const t = setup();
    const noKey = t.store.create({ name: "Open", server: { mode: "remote", url: "https://me.axe-os.app" }, node: { enabled: true } });
    await expect(t.enroller.prepare(noKey)).rejects.toThrow(/needs the server's API key/);
    const legacy = t.remote(API_KEY, "axe_node_legacy_key");
    expect((await t.enroller.prepare(legacy)).node.enrollment).toBeUndefined();
    const local = t.store.create({ server: { mode: "local" }, node: { enabled: true } });
    // A stray identity file (a removed enrollment's) is not used.
    writeFileSync(identityFile(local.node.dir!), "{}");
    expect((await t.enroller.prepare(local)).node.enrollment).toBeUndefined();
    expect(existsSync(identityFile(local.node.dir!))).toBe(false);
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
