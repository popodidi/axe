/**
 * The CliInstaller on a real temporary filesystem, one scenario each (the
 * MBT suite explores their mixes), the administrator script under /bin/sh,
 * "Copy shell env" on a real ProfileStore, and the IPC payload checks.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { validateInstall } from "../../shared/cli";
import { CH, InvalidPayload } from "../../shared/ipc";
import { fakeBox } from "../../test/fake-box";
import { registerIpc } from "../ipc";
import { ProfileStore } from "../profile/profile-store";
import { CliInstaller, adminScript, loginShellPath } from "./cli-installer";
import { shellEnv } from "./shell-env";

const ROOT_USER = process.getuid?.() === 0;
const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) {
    for (const d of ["usr/local/bin", "home/.local/bin"]) if (existsSync(join(r, d))) chmodSync(join(r, d), 0o755);
    rmSync(r, { recursive: true, force: true });
  }
});

function rig(path: ("sys" | "user" | "brew")[] = ["sys", "user", "brew"]) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "axe-cli-")));
  roots.push(root);
  const dirs = { sys: join(root, "usr/local/bin"), user: join(root, "home/.local/bin"), brew: join(root, "opt/homebrew/bin") };
  for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true });
  const bundled = join(root, "Applications/Axe.app/Contents/Resources/bin/axe");
  mkdirSync(dirname(bundled), { recursive: true });
  writeFileSync(bundled, "#!/bin/sh\necho bundled\n", { mode: 0o755 });
  const installer = new CliInstaller({
    bundled,
    home: join(root, "home"),
    systemDir: dirs.sys,
    userDir: dirs.user,
    pathDirs: () => path.map((l) => dirs[l]),
  });
  const manual = (p: string, text = "#!/bin/sh\necho manual\n") => writeFileSync(p, text, { mode: 0o755 });
  return { root, dirs, bundled, installer, manual };
}

describe("CliInstaller", () => {
  it("links /usr/local/bin/axe to the bundled binary, then reports it current", async () => {
    const r = rig();
    const res = await r.installer.install();
    expect(res).toMatchObject({ outcome: "installed", path: join(r.dirs.sys, "axe"), offPath: false });
    expect(readlinkSync(join(r.dirs.sys, "axe"))).toBe(r.bundled);
    expect(execFileSync(join(r.dirs.sys, "axe"), { encoding: "utf8" })).toBe("bundled\n");
    expect((await r.installer.install()).outcome).toBe("already");
    const st = await r.installer.inspect();
    expect(st).toMatchObject({ installed: join(r.dirs.sys, "axe"), manual: false, shadow: null, active: { kind: "bundled" } });
  });

  // Owner #1877: Axe owns `axe`; Axe Edge links it only while Axe is not
  // installed; no `axe-edge` command.
  it("Axe Edge links axe only while Axe is not installed, and Axe takes it over", async () => {
    const r = rig();
    const edgeAxe = join(r.root, "Applications/Axe Edge.app/Contents/Resources/bin/axe");
    mkdirSync(dirname(edgeAxe), { recursive: true });
    writeFileSync(edgeAxe, "#!/bin/sh\necho edge\n", { mode: 0o755 });
    let stable: string | null = null;
    const edge = new CliInstaller({ bundled: edgeAxe, home: join(r.root, "home"), systemDir: r.dirs.sys, userDir: r.dirs.user, pathDirs: () => [r.dirs.sys, r.dirs.user], owner: () => stable });
    // No Axe: Axe Edge links its own.
    expect(await edge.install()).toMatchObject({ outcome: "installed", path: join(r.dirs.sys, "axe") });
    expect(execFileSync(join(r.dirs.sys, "axe"), { encoding: "utf8" })).toBe("edge\n");
    // Axe installed: Axe Edge's link is Axe's to repair, and Axe does.
    stable = r.bundled;
    const st = await edge.inspect();
    expect(st).toMatchObject({ owner: r.bundled, active: { kind: "bundled" } });
    expect((await r.installer.inspect()).active).toMatchObject({ path: join(r.dirs.sys, "axe"), kind: "stale" });
    expect((await r.installer.repair()).repaired).toEqual([join(r.dirs.sys, "axe")]);
    expect(execFileSync(join(r.dirs.sys, "axe"), { encoding: "utf8" })).toBe("bundled\n");
    // From now on Axe Edge leaves it alone: no install, no repair.
    expect((await edge.inspect()).active).toMatchObject({ path: join(r.dirs.sys, "axe"), kind: "app" });
    expect(await edge.install()).toMatchObject({ outcome: "owned", path: r.bundled });
    expect(await edge.install({ replaceManual: true })).toMatchObject({ outcome: "owned" });
    expect((await edge.repair()).repaired).toEqual([]);
    expect(readlinkSync(join(r.dirs.sys, "axe"))).toBe(r.bundled);
    expect(existsSync(join(r.dirs.user, "axe"))).toBe(false);
    expect(existsSync(join(r.dirs.sys, "axe-edge"))).toBe(false);
  });

  // An `Axe Desktop.app` link made before the rename is an old app's: Axe repairs it.
  it("repairs a link to Axe Desktop.app to Axe.app's axe", async () => {
    const r = rig();
    const old = join(r.root, "Applications/Axe Desktop.app/Contents/Resources/bin/axe");
    symlinkSync(old, join(r.dirs.sys, "axe"));
    expect((await r.installer.inspect()).active).toMatchObject({ kind: "stale" });
    expect(await r.installer.install()).toMatchObject({ outcome: "repaired", path: join(r.dirs.sys, "axe") });
    expect(readlinkSync(join(r.dirs.sys, "axe"))).toBe(r.bundled);
  });

  it("never silently overwrites a manual axe; replaceManual keeps it as axe.bak", async () => {
    const r = rig();
    r.manual(join(r.dirs.sys, "axe"));
    r.manual(join(r.dirs.sys, "axe.bak"), "older backup\n");
    let st = await r.installer.inspect();
    expect(st.manual).toBe(true);
    expect(st.active).toMatchObject({ path: join(r.dirs.sys, "axe"), kind: "manual" });
    // A plain install leaves it and links in ~/.local/bin (shadowed by it).
    const res = await r.installer.install();
    expect(res).toMatchObject({ outcome: "installed", path: join(r.dirs.user, "axe") });
    expect(readFileSync(join(r.dirs.sys, "axe"), "utf8")).toBe("#!/bin/sh\necho manual\n");
    st = await r.installer.inspect();
    expect(st.shadow).toEqual({ by: join(r.dirs.sys, "axe"), hides: join(r.dirs.user, "axe") });
    // The explicit switch: the manual one moves aside, never over a backup.
    const sw = await r.installer.install({ replaceManual: true });
    expect(sw).toMatchObject({ outcome: "installed", path: join(r.dirs.sys, "axe"), backup: join(r.dirs.sys, "axe.bak.1") });
    expect(readFileSync(join(r.dirs.sys, "axe.bak.1"), "utf8")).toBe("#!/bin/sh\necho manual\n");
    expect(readFileSync(join(r.dirs.sys, "axe.bak"), "utf8")).toBe("older backup\n");
    expect((await r.installer.inspect()).shadow).toBeNull();
  });

  it("answers manual_present when both link spots hold the user's own axe", async () => {
    const r = rig();
    r.manual(join(r.dirs.sys, "axe"));
    const cellar = join(r.root, "opt/homebrew/Cellar/axe");
    mkdirSync(dirname(cellar), { recursive: true });
    r.manual(cellar);
    symlinkSync(cellar, join(r.dirs.user, "axe"));
    const res = await r.installer.install();
    expect(res).toMatchObject({ outcome: "manual_present", path: join(r.dirs.sys, "axe") });
    expect(readlinkSync(join(r.dirs.user, "axe"))).toBe(cellar);
  });

  it("detects shadowing by an axe earlier on PATH that Desktop never touches", async () => {
    const r = rig(["brew", "sys", "user"]);
    r.manual(join(r.dirs.brew, "axe"));
    await r.installer.install({ replaceManual: true });
    const st = await r.installer.inspect();
    expect(st.shadow).toEqual({ by: join(r.dirs.brew, "axe"), hides: join(r.dirs.sys, "axe") });
    expect(readFileSync(join(r.dirs.brew, "axe"), "utf8")).toBe("#!/bin/sh\necho manual\n");
  });

  it("repairs a stale link to a moved app in one rename", async () => {
    const r = rig();
    const gone = join(r.root, "Downloads/Axe Desktop.app/Contents/Resources/bin/axe");
    symlinkSync(gone, join(r.dirs.sys, "axe"));
    const st = await r.installer.inspect();
    expect(st.entries).toEqual([{ path: join(r.dirs.sys, "axe"), kind: "stale", target: gone, onPath: true }]);
    const res = await r.installer.repair();
    expect(res.repaired).toEqual([join(r.dirs.sys, "axe")]);
    expect(readlinkSync(join(r.dirs.sys, "axe"))).toBe(r.bundled);
    expect(res.status.entries[0]?.kind).toBe("bundled");
  });

  it.skipIf(ROOT_USER)("falls back to ~/.local/bin when /usr/local/bin is not writable, and hands over the PATH line", async () => {
    const r = rig(["sys", "brew"]);
    chmodSync(r.dirs.sys, 0o555);
    const res = await r.installer.install();
    expect(res).toMatchObject({ outcome: "installed", path: join(r.dirs.user, "axe"), offPath: true });
    if (res.outcome === "manual_present") throw new Error("unreachable");
    expect(res.status.userDirOnPath).toBe(false);
    expect(res.status.pathLine).toBe('export PATH="$HOME/.local/bin:$PATH"');
  });

  it.skipIf(ROOT_USER)("answers 403 when neither spot is writable", async () => {
    const r = rig();
    chmodSync(r.dirs.sys, 0o555);
    chmodSync(r.dirs.user, 0o555);
    await expect(r.installer.install()).rejects.toMatchObject({ status: 403 });
  });

  it("refuses without a bundled binary", async () => {
    const r = rig();
    rmSync(r.bundled);
    await expect(r.installer.install()).rejects.toMatchObject({ status: 404 });
  });
});

describe("adminScript", () => {
  it("never replaces an existing file and removes only the stale link it saw", () => {
    const r = rig();
    const p = join(r.dirs.sys, "axe");
    r.manual(p);
    expect(() => execFileSync("/bin/sh", ["-c", adminScript({ op: "link", bundled: r.bundled, path: p })], { stdio: "pipe" })).toThrow();
    expect(readFileSync(p, "utf8")).toBe("#!/bin/sh\necho manual\n");
    // A stale link that now points elsewhere is left alone.
    rmSync(p);
    symlinkSync("/elsewhere/axe", p);
    expect(() => execFileSync("/bin/sh", ["-c", adminScript({ op: "link", bundled: r.bundled, path: p, stale: "/old/X.app/Contents/Resources/bin/axe" })], { stdio: "pipe" })).toThrow();
    expect(readlinkSync(p)).toBe("/elsewhere/axe");
    execFileSync("/bin/sh", ["-c", adminScript({ op: "link", bundled: r.bundled, path: p, stale: "/elsewhere/axe" })]);
    expect(readlinkSync(p)).toBe(r.bundled);
    // Quoting: a path with a quote and spaces.
    const odd = join(r.dirs.user, "it's here", "axe");
    execFileSync("/bin/sh", ["-c", adminScript({ op: "link", bundled: r.bundled, path: odd })]);
    expect(readlinkSync(odd)).toBe(r.bundled);
    // replace: moves the manual axe aside first.
    const q = join(r.dirs.user, "axe");
    r.manual(q);
    execFileSync("/bin/sh", ["-c", adminScript({ op: "replace", bundled: r.bundled, path: q, backup: `${q}.bak` })]);
    expect(readFileSync(`${q}.bak`, "utf8")).toBe("#!/bin/sh\necho manual\n");
    expect(readlinkSync(q)).toBe(r.bundled);
  });
});

describe("loginShellPath", () => {
  it("is this process's PATH off macOS", async () => {
    if (process.platform === "darwin") return;
    expect(await loginShellPath({ PATH: "/a:/b" })).toEqual(["/a", "/b"]);
  });
});

describe("Copy shell env", () => {
  it("points AXE_SERVER, AXE_CONFIG and AXE_TOKEN_FILE at the profile; the key only in a 0600 file", () => {
    const root = mkdtempSync(join(tmpdir(), "axe-env-"));
    roots.push(root);
    const store = new ProfileStore({ file: join(root, "profiles.json"), root: join(root, "profiles"), box: fakeBox() });
    const remote = store.create({ name: "Lab's", server: { mode: "remote", url: "https://axe.example.com", apiKey: "axe_live_SECRET_1" }, node: { enabled: false } });
    const env = shellEnv(remote, store.secret(remote.server.tokenRef), join(root, "profiles"));
    const file = join(root, "profiles", remote.id, "shell", "token");
    expect(env.vars).toEqual({ AXE_SERVER: "https://axe.example.com", AXE_CONFIG: join(root, "profiles", remote.id, "shell", "config.toml"), AXE_TOKEN_FILE: file });
    expect(env.text).not.toContain("SECRET");
    expect(env.text).toContain(`export AXE_TOKEN_FILE=${file}`);
    expect(readFileSync(file, "utf8")).toBe("axe_live_SECRET_1\n");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(file)).mode & 0o777).toBe(0o700);
    // The exports run in a shell as written.
    const out = execFileSync("/bin/sh", ["-c", `${env.text}printf '%s|%s|%s' "$AXE_SERVER" "$AXE_CONFIG" "$AXE_TOKEN_FILE"`], { encoding: "utf8" });
    expect(out).toBe(`https://axe.example.com|${env.vars.AXE_CONFIG}|${file}`);

    const local = store.create({ server: { mode: "local", listen: "127.0.0.1:8791" }, node: { enabled: true } });
    const l = shellEnv(local, undefined, join(root, "profiles"));
    expect(l.vars).toEqual({ AXE_SERVER: "http://127.0.0.1:8791", AXE_CONFIG: join(root, "profiles", local.id, "server", "config.toml") });
  });

  it("copies through IPC, never handing the key to the renderer", async () => {
    const root = mkdtempSync(join(tmpdir(), "axe-env-"));
    roots.push(root);
    const store = new ProfileStore({ file: join(root, "profiles.json"), root: join(root, "profiles"), box: fakeBox() });
    const p = store.create({ server: { mode: "remote", url: "https://axe.example.com", apiKey: "axe_live_SECRET_2" }, node: { enabled: true } });
    const copied: string[] = [];
    const handlers = new Map<string, (e: never, ...a: unknown[]) => unknown>();
    const r = rig();
    registerIpc(
      { handle: (c, fn) => void handlers.set(c, fn), on: () => {} },
      {
        bridge: {} as never,
        drafts: {} as never,
        profiles: { store } as never,
        cli: { installer: r.installer, profilesRoot: join(root, "profiles"), copy: (t) => copied.push(t) },
        app: { rendererFile: "/app/out/renderer/index.html" },
        openExternal: async () => {},
      },
    );
    const call = (ch: string, ...a: unknown[]) => handlers.get(ch)!({ senderFrame: { url: "file:///app/out/renderer/index.html" } } as never, ...a);
    const res = (await call(CH.copyShellEnv, p.id)) as { ok: true; value: { text: string } };
    expect(res.ok).toBe(true);
    expect(JSON.stringify(res)).not.toContain("SECRET");
    expect(copied).toEqual([res.value.text]);
    expect(res.value.text).toContain(`AXE_CONFIG=${join(root, "profiles", p.id, "node", "config.toml")}`);
    expect(await call(CH.copyShellEnv, "../x")).toMatchObject({ ok: false, status: 400 });
    expect(await call(CH.copyShellEnv, "nope")).toMatchObject({ ok: false, status: 404 });
    expect(await call(CH.installCli, { replaceManual: "yes" })).toMatchObject({ ok: false, status: 400 });
    expect(await call(CH.installCli, { force: true })).toMatchObject({ ok: false, status: 400 });
    // Another frame is refused before anything runs.
    expect(await handlers.get(CH.installCli)!({ senderFrame: { url: "https://evil.example" } } as never)).toMatchObject({ ok: false, status: 403 });
    expect(existsSync(join(r.dirs.sys, "axe"))).toBe(false);
    expect(await call(CH.copyPathLine)).toMatchObject({ ok: true, value: { text: 'export PATH="$HOME/.local/bin:$PATH"' } });
  });

  it("validates install options", () => {
    expect(validateInstall(undefined)).toEqual([{}]);
    expect(validateInstall({ replaceManual: true, admin: false })).toEqual([{ replaceManual: true, admin: false }]);
    expect(() => validateInstall([])).toThrow(InvalidPayload);
  });
});
