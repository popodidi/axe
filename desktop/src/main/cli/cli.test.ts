/**
 * The CLI installer's edges the model does not generate: a missing,
 * translocated or disk-image bundle; admin commands for a root-owned stale
 * link; PATH parsing; the login shell's PATH; "Copy shell env" through the
 * real IPC handler (paths only, never a key); and the payload validators.
 */
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { validateCli } from "../../shared/cli";
import { CH, InvalidPayload } from "../../shared/ipc";
import { fakeBox } from "../../test/fake-box";
import type { ClientBridge } from "../client/client-bridge";
import { DraftStore } from "../drafts";
import { registerIpc, type ProfileDeps } from "../ipc";
import { ProfileStore } from "../profile/profile-store";
import { CliInstaller, bundleBlocked, whichAll } from "./cli-installer";
import { cachedPath, loginShellPath, shellEnv } from "./shell";

const roots: string[] = [];
function scratch() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "axe-cli-")));
  roots.push(root);
  const sys = join(root, "usr/local/bin");
  const user = join(root, "home/.local/bin");
  const bundled = join(root, "Applications/Axe Desktop.app/Contents/Resources/bin/axe");
  mkdirSync(sys, { recursive: true });
  mkdirSync(join(bundled, ".."), { recursive: true });
  writeFileSync(bundled, "#!/bin/sh\necho bundled\n", { mode: 0o755 });
  return { root, sys, user, bundled };
}
afterEach(() => {
  for (const r of roots.splice(0)) {
    chmodSync(join(r, "usr/local/bin"), 0o755);
    rmSync(r, { recursive: true, force: true });
  }
});

describe("CliInstaller edges", () => {
  it("refuses without a usable bundle and says why", async () => {
    const { root, sys, user, bundled } = scratch();
    expect(bundleBlocked(null)).toMatch(/no bundled axe/);
    expect(bundleBlocked(join(root, "nope"))).toMatch(/missing/);
    expect(bundleBlocked("/private/var/folders/x/T/AppTranslocation/ABC/d/Axe Desktop.app/Contents/Resources/bin/axe")).toMatch(/Move Axe Desktop to Applications/);
    expect(bundleBlocked("/Volumes/Axe Desktop/Axe Desktop.app/Contents/Resources/bin/axe")).toMatch(/Move Axe Desktop to Applications/);
    expect(bundleBlocked(bundled)).toBeNull();
    for (const b of [null, join(root, "nope")]) {
      const i = new CliInstaller({ bundled: b, systemDir: sys, userDir: user, path: async () => sys });
      const s = await i.status();
      expect(s.blocked).not.toBeNull();
      await expect(i.install({ replace: false })).rejects.toMatchObject({ status: 412 });
      await expect(i.repair()).rejects.toMatchObject({ status: 412 });
    }
  });

  it("gives the admin command for a stale link in a root-owned directory", async () => {
    if (process.getuid?.() === 0) return; // root writes anywhere
    const { root, sys, user, bundled } = scratch();
    symlinkSync(join(root, "Old/Axe Desktop.app/Contents/Resources/bin/axe"), join(sys, "axe"));
    chmodSync(sys, 0o555);
    const i = new CliInstaller({ bundled, systemDir: sys, userDir: user, path: async () => `${user}:${sys}` });
    const s = await i.status();
    expect(s.entries).toMatchObject([{ path: join(sys, "axe"), kind: "stale", onPath: false, writable: false }]);
    expect(s.sudo).toEqual([`sudo ln -sfn '${bundled}' '${join(sys, "axe")}'`]);
    // Install falls back to ~/.local/bin (created) and leaves the stale link alone.
    const r = await i.install({ replace: false });
    expect(r.changed).toEqual([join(user, "axe")]);
    expect(r.status.installed).toBe(join(user, "axe"));
    expect(r.status.stale).toBe(true);
    expect((await i.repair()).changed).toEqual([]);
  });

  it("reads PATH like which: absolute directories, first occurrence, executable files only", () => {
    const { root, sys, user, bundled } = scratch();
    mkdirSync(user, { recursive: true });
    writeFileSync(join(user, "axe"), "not executable", { mode: 0o644 });
    symlinkSync(bundled, join(sys, "axe"));
    expect(whichAll(["", "relative/bin", sys, user, sys, join(root, "missing")].join(":"))).toEqual([join(sys, "axe")]);
  });
});

describe("login shell PATH", () => {
  it("takes the marked line, skipping whatever the profile prints", async () => {
    const calls: { file: string; args: string[] }[] = [];
    const path = await loginShellPath({ SHELL: "/bin/zsh", PATH: "/usr/bin" }, async (file, args) => {
      calls.push({ file, args });
      return "Welcome!\n\n__AXE_DESKTOP_PATH__=/opt/homebrew/bin:/Users/me/.local/bin:/usr/bin\nbye\n";
    });
    expect(path).toBe("/opt/homebrew/bin:/Users/me/.local/bin:/usr/bin");
    expect(calls[0].file).toBe("/bin/zsh");
    expect(calls[0].args[0]).toBe("-ilc");
  });

  it("falls back to the process PATH when the shell fails, hangs or prints no marker", async () => {
    expect(await loginShellPath({ SHELL: "/bin/zsh", PATH: "/usr/bin:/bin" }, async () => Promise.reject(new Error("timeout")))).toBe("/usr/bin:/bin");
    expect(await loginShellPath({ SHELL: "zsh", PATH: "/a" }, async (f) => (f === "/bin/zsh" ? "nothing" : "x"))).toBe("/a");
  });

  it("caches until asked to look again", async () => {
    let n = 0;
    const get = cachedPath(async () => `/p${++n}`);
    expect(await get(false)).toBe("/p1");
    expect(await get(false)).toBe("/p1");
    expect(await get(true)).toBe("/p2");
  });
});

describe("Copy shell env", () => {
  function setup() {
    const dir = mkdtempSync(join(tmpdir(), "axe-env-"));
    roots.push(dir);
    mkdirSync(join(dir, "usr/local/bin"), { recursive: true });
    const store = new ProfileStore({ file: join(dir, "profiles.json"), root: join(dir, "profiles"), box: fakeBox() });
    const copied: string[] = [];
    const handlers = new Map<string, (e: never, ...a: unknown[]) => unknown>();
    const activator = { state: { activeId: null as string | null } };
    registerIpc(
      { handle: (c, fn) => void handlers.set(c, fn), on: () => {} },
      {
        bridge: { serverUrl: "", state: { principal: "owner" } } as unknown as ClientBridge,
        drafts: new DraftStore(join(dir, "drafts.json")),
        profiles: { store, activator } as unknown as ProfileDeps,
        cli: { installer: undefined as never, copy: (t) => void copied.push(t) },
        app: { rendererFile: "/app/out/renderer/index.html" },
        openExternal: async () => {},
      },
    );
    const call = (ch: string, ...a: unknown[]) => handlers.get(ch)!({ senderFrame: { url: "file:///app/out/renderer/index.html" } } as never, ...a);
    return { store, activator, copied, call };
  }

  it("copies the active profile's server, config and token file, never its key", async () => {
    const { store, activator, copied, call } = setup();
    const KEY = "axe_live_SECRET_key";
    const remote = store.create({ name: "Lab's box", server: { mode: "remote", url: "https://axe.example.com", apiKey: KEY }, node: { enabled: true } });
    const local = store.create({ name: "Local", server: { mode: "local" }, node: { enabled: true } });
    expect(await call(CH.copyShellEnv)).toMatchObject({ ok: false, status: 404 });
    activator.state.activeId = remote.id;
    const r = (await call(CH.copyShellEnv)) as { ok: true; value: { text: string } };
    expect(r.ok).toBe(true);
    expect(r.value.text).toContain("export AXE_SERVER='https://axe.example.com'");
    expect(r.value.text).toContain(`export AXE_CONFIG='${join(remote.node.dir!, "config.toml")}'`);
    expect(r.value.text).toContain("stays in the Keychain");
    expect(r.value.text).not.toContain(KEY);
    expect(r.value.text).toContain("# Axe Desktop profile: Lab's box");
    expect(copied).toEqual([r.value.text]);

    // A local server's own token file, once it exists; by id too.
    const l = store.get(local.id)!;
    if (l.server.mode !== "local") throw new Error("local");
    writeFileSync(join(l.server.dir, "token"), "secret-owner-token\n", { mode: 0o600 });
    const t = (await call(CH.copyShellEnv, local.id)) as { value: { text: string } };
    expect(t.value.text).toBe(
      [
        "# Axe Desktop profile: Local",
        `export AXE_SERVER='http://127.0.0.1:8790'`,
        `export AXE_CONFIG='${join(l.server.dir, "config.toml")}'`,
        `export AXE_TOKEN_FILE='${join(l.server.dir, "token")}'`,
        "",
      ].join("\n"),
    );
    expect(t.value.text).not.toContain("secret-owner-token");
    expect(await call(CH.copyShellEnv, "../etc")).toMatchObject({ ok: false, status: 400 });
  });

  it("quotes paths for the shell", () => {
    const text = shellEnv({ id: "x", name: "n", server: { mode: "remote", url: "https://h/it's" }, node: { enabled: false }, client: {} });
    expect(text).toContain(`export AXE_SERVER='https://h/it'\\''s'`);
  });
});

describe("CLI payloads", () => {
  it("accepts only {replace?: boolean} and a boolean refresh", () => {
    expect(validateCli.install(undefined)).toEqual([{ replace: false }]);
    expect(validateCli.install({})).toEqual([{ replace: false }]);
    expect(validateCli.install({ replace: true })).toEqual([{ replace: true }]);
    for (const bad of [null, [], "x", { replace: "yes" }, { replace: true, path: "/etc" }]) expect(() => validateCli.install(bad)).toThrow(InvalidPayload);
    expect(validateCli.refresh(true)).toEqual([true]);
    expect(validateCli.refresh("true")).toEqual([false]);
  });
});
