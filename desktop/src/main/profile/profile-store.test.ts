/**
 * ProfileStore on a real disk (a temp dir): `profiles.json` is 0600 and
 * written atomically, keys are stored only as ciphertext and never in a
 * view, directories are allocated per profile and part (0700), a
 * Keychain failure changes nothing, a loose file mode is tightened and an
 * unreadable file is kept aside, and the active pointers name the active
 * profile's directories only.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, chmodSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { filePointers } from "./pointers";
import { ProfileStore } from "./profile-store";
import { fakeBox } from "../../test/fake-box";
import { KeyStoreUnavailable, safeStorageBox } from "./secrets";

const mode = (f: string) => statSync(f).mode & 0o777;

function setup(box = fakeBox()) {
  const dir = mkdtempSync(join(tmpdir(), "axe-profiles-"));
  const file = join(dir, "profiles.json");
  const make = () => new ProfileStore({ file, root: join(dir, "profiles"), box });
  return { dir, file, make };
}

const KEY = "axe_live_SECRET_remote_key_1234";
const NODE_KEY = "axe_node_SECRET_node_key_5678";

describe("ProfileStore (real profiles.json)", () => {
  it("persists profiles at 0600 with keys only as ciphertext", async () => {
    const { file, dir, make } = setup();
    const s = make();
    const local = await s.create({ server: { mode: "local" }, node: { enabled: true } });
    const remote = await s.create({ name: "Home Lab", server: { mode: "remote", url: "https://axe.example.com", apiKey: KEY }, node: { enabled: true, nodeKey: NODE_KEY } });
    s.setActive(remote.id);
    expect(mode(file)).toBe(0o600);
    const raw = readFileSync(file, "utf8");
    expect(raw).not.toContain(KEY);
    expect(raw).not.toContain(NODE_KEY);
    expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);

    // A restart reads the same profiles back, keys decrypt in Main only.
    const again = make();
    expect(again.list()).toEqual(s.list());
    expect(again.activeId).toBe(remote.id);
    const r = again.get(remote.id)!;
    expect(await again.secret(r.server.tokenRef)).toBe(KEY);
    expect(await again.secret(r.node.tokenRef)).toBe(NODE_KEY);
    expect(local.server).toMatchObject({ mode: "local", listen: "127.0.0.1:8790", auth: false });

    // Views carry whether a key exists, never the key, its ciphertext or ref.
    const views = JSON.stringify(again.views());
    expect(views).not.toContain(KEY);
    expect(views).not.toContain(NODE_KEY);
    expect(views).not.toContain(r.server.tokenRef!);
    for (const c of Object.values(JSON.parse(raw).secrets as Record<string, string>)) expect(views).not.toContain(c);
    expect(again.views().find((v) => v.id === remote.id)).toMatchObject({ server: { mode: "remote", hasKey: true }, node: { enabled: true, hasKey: true } });
  });

  it("keeps each profile's companion side and width, and shows only those client settings", async () => {
    const { file, make } = setup();
    const s = make();
    const a = await s.create({ server: { mode: "local" }, node: { enabled: false } });
    const b = await s.create({ name: "B", server: { mode: "remote", url: "https://axe.example.com" }, node: { enabled: false } });
    await s.update(a.id, { companionSide: "left", sideWidth: 440, railWidth: 310 });
    const views = make().views();
    expect(views.find((v) => v.id === a.id)?.client).toEqual({ companionSide: "left", sideWidth: 440, railWidth: 310 });
    expect(views.find((v) => v.id === b.id)?.client).toEqual({});
    // An older build's client keys stay on disk but never reach a view.
    const raw = JSON.parse(readFileSync(file, "utf8"));
    raw.profiles[1].client = { hudMode: "expanded", lastChatId: "7" };
    writeFileSync(file, JSON.stringify(raw));
    expect(make().views().find((v) => v.id === b.id)?.client).toEqual({});
  });

  it("allocates a directory per profile and part, 0700", async () => {
    const { dir, make } = setup();
    const s = make();
    const both = await s.create({ server: { mode: "local" }, node: { enabled: true } });
    const thin = await s.create({ server: { mode: "remote", url: "https://a.example", apiKey: KEY }, node: { enabled: false } });
    expect(both.server.mode === "local" && both.server.dir).toBe(join(dir, "profiles", both.id, "server"));
    expect(both.node.enabled && both.node.dir).toBe(join(dir, "profiles", both.id, "node"));
    for (const d of [join(dir, "profiles", both.id, "server"), join(dir, "profiles", both.id, "node")]) expect(mode(d)).toBe(0o700);
    expect(existsSync(join(dir, "profiles", thin.id))).toBe(false);
    // Turning a node on later allocates its directory then.
    await s.update(thin.id, { nodeEnabled: true });
    expect(mode(join(dir, "profiles", thin.id, "node"))).toBe(0o700);
    // Same name twice: distinct ids.
    const twin = await s.create({ server: { mode: "local" }, node: { enabled: false } });
    expect(twin.id).not.toBe(both.id);
  });

  it("replaces a key without leaving the old ciphertext, and deletes keys with the profile", async () => {
    const { file, make } = setup();
    const s = make();
    const p = await s.create({ server: { mode: "remote", url: "https://a.example", apiKey: KEY }, node: { enabled: false } });
    const old = JSON.parse(readFileSync(file, "utf8")).secrets;
    await s.update(p.id, { apiKey: "axe_live_NEW" });
    const now = JSON.parse(readFileSync(file, "utf8")).secrets;
    expect(Object.keys(now)).toHaveLength(1);
    expect(Object.keys(now)[0]).not.toBe(Object.keys(old)[0]);
    expect(await s.secret(s.get(p.id)!.server.tokenRef)).toBe("axe_live_NEW");
    s.setActive(p.id);
    s.remove(p.id);
    const after = JSON.parse(readFileSync(file, "utf8"));
    expect(after.secrets).toEqual({});
    expect(after.active).toBeNull();
  });

  it("changes nothing when the Keychain refuses", async () => {
    let fail = false;
    const { file, make } = setup(fakeBox({ fail: () => fail }));
    const s = make();
    const p = await s.create({ server: { mode: "remote", url: "https://a.example", apiKey: KEY }, node: { enabled: false } });
    const before = readFileSync(file, "utf8");
    fail = true;
    await expect(s.update(p.id, { apiKey: "other", name: "Renamed" })).rejects.toThrow(KeyStoreUnavailable);
    await expect(s.create({ server: { mode: "remote", url: "https://b.example", apiKey: KEY }, node: { enabled: false } })).rejects.toThrow(KeyStoreUnavailable);
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(s.list()).toHaveLength(1);
    expect(s.get(p.id)!.name).toBe(p.name);
  });

  it("refuses keys when no secure storage exists, rather than storing them plainly", () => {
    const box = safeStorageBox({ isEncryptionAvailable: () => false, encryptString: () => Buffer.from(""), decryptString: () => "" }, "win32");
    expect(box.kind()).toBe("unavailable");
    expect(() => box.encrypt(KEY)).toThrow(KeyStoreUnavailable);
    const linux = (backend: string) =>
      safeStorageBox({ isEncryptionAvailable: () => true, encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString(), getSelectedStorageBackend: () => backend }, "linux").kind();
    expect(linux("basic_text")).toBe("basic");
    expect(linux("gnome_libsecret")).toBe("keyring");
  });

  it("tightens a loose file mode and keeps an unreadable file aside", async () => {
    const { dir, file, make } = setup();
    await make().create({ server: { mode: "local" }, node: { enabled: false } });
    chmodSync(file, 0o644);
    expect(make().list()).toHaveLength(1);
    expect(mode(file)).toBe(0o600);
    writeFileSync(file, "{not json", { mode: 0o600 });
    const s = make();
    expect(s.list()).toEqual([]);
    expect(readdirSync(dir).some((f) => f.startsWith("profiles.json.unreadable-"))).toBe(true);
  });

  it("points active/{server,node}.toml at the active profile's directories only", async () => {
    const { dir, make } = setup();
    const s = make();
    const local = await s.create({ server: { mode: "local" }, node: { enabled: true } });
    const remote = await s.create({ server: { mode: "remote", url: "https://a.example", apiKey: KEY }, node: { enabled: true, nodeKey: NODE_KEY } });
    const thin = await s.create({ server: { mode: "remote", url: "https://b.example", apiKey: KEY }, node: { enabled: false } });
    const active = join(dir, "active");
    const write = filePointers(active);
    write(local);
    expect(readFileSync(join(active, "server.toml"), "utf8")).toContain(`profile = "${local.id}"`);
    expect(readFileSync(join(active, "node.toml"), "utf8")).toContain(`server = "http://127.0.0.1:8790"`);
    expect(mode(join(active, "server.toml"))).toBe(0o600);
    write(remote);
    expect(existsSync(join(active, "server.toml"))).toBe(false);
    const node = readFileSync(join(active, "node.toml"), "utf8");
    expect(node).toContain(`profile = "${remote.id}"`);
    expect(node).toContain(`server = "https://a.example"`);
    expect(node).not.toContain(NODE_KEY);
    write(thin);
    expect(readdirSync(active)).toEqual([]);
    write(null);
    expect(readdirSync(active)).toEqual([]);
  });

  it("keeps a memory-only store off the disk", async () => {
    const dir = mkdtempSync(join(tmpdir(), "axe-profiles-mem-"));
    const s = new ProfileStore({ file: null, root: join(dir, "profiles"), box: fakeBox() });
    const p = await s.create({ server: { mode: "local" }, node: { enabled: true } });
    s.setActive(p.id);
    expect(readdirSync(dir)).toEqual([]);
  });
});
