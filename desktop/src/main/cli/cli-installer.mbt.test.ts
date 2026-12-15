/**
 * Model-based test of the `axe` command in PATH, through the real IPC
 * handlers (registerIpc: sender check, payload validation) into the real
 * CliInstaller on a real temporary filesystem: real files, real symlinks,
 * real `chmod 0555` folders for a non-writable `/usr/local/bin`, and the
 * real administrator script (`adminScript`, run by `/bin/sh` in place of
 * the macOS password prompt).
 *
 * Generated: a manual `axe` (a file, or a Homebrew-style symlink) at either
 * link spot or in a Homebrew folder, a stale link (into an app bundle that
 * is gone, or another copy of the app), removing any of them, PATH order
 * and whether `~/.local/bin` is on it, either link folder becoming
 * read-only, Install (plain, with `replaceManual`, as administrator, or
 * with the administrator prompt cancelled), Repair. After every step:
 *
 * - a manual `axe` is never changed: it is where it was with the same
 *   bytes (or link target), or, after an explicit `replaceManual`, at its
 *   `axe.bak` with the same bytes;
 * - inspection classifies every `axe` as the model does (bundled, stale,
 *   manual; on PATH or not) and names the one a shell runs;
 * - shadowing is reported exactly when an `axe` earlier on PATH hides
 *   Desktop's link;
 * - every Desktop link resolves to the bundled binary, and no temp link
 *   is left behind;
 * - install's outcome and place are the model's: the system spot, else
 *   `~/.local/bin` (non-writable fallback), never over a manual `axe`.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { Coverage, fc, mbtCommands, mbtConfig, runMbt } from "@axe-os/ui/testing";
import type { CliInstallResult, CliKind, CliStatus } from "../../shared/cli";
import { CH } from "../../shared/ipc";
import { registerIpc } from "../ipc";
import { CliError, CliInstaller, adminScript, nodeCliFs, type AdminOp, type CliFs } from "./cli-installer";

const config = mbtConfig({ cases: 100, seed: 20261215 });
const COMMAND = "npm -w axe-desktop test";
const APP = { url: "file:///app/out/renderer/index.html" };
const ROOT_USER = process.getuid?.() === 0;

type Loc = "sys" | "user" | "brew";
type Thing = { kind: "manual"; id: number } | { kind: "foreign"; id: number } | { kind: "stale"; how: "gone" | "other" } | { kind: "bundled" };
type Model = {
  at: Record<Loc, Thing | null>;
  /** PATH, in order (user may be missing). */
  path: Loc[];
  ro: { sys: boolean; user: boolean };
  /** Manual axes moved aside by replaceManual: backup path -> id. */
  backups: Map<string, { id: number; kind: "manual" | "foreign" }>;
  n: number;
};

type Real = {
  root: string;
  dirs: Record<Loc, string>;
  bundled: string;
  other: string;
  cellar: string;
  path: string[];
  call: (ch: string, ...a: unknown[]) => Promise<{ ok: boolean; value?: unknown; status?: number; error?: string }>;
  /** Whether the next install's administrator prompt is cancelled. */
  cancelAdmin: boolean;
  /** The model's read-only flags (the root-user seam reads them). */
  ro: Model["ro"];
};

const cov = new Coverage("cli-installer", {
  states: ["installed", "already", "repaired", "manual_present", "denied"],
  transitions: ["manual", "foreign", "stale", "remove", "path", "read_only", "install", "replace_manual", "admin", "repair", "inspect"],
  guards: ["manual_at_spot", "system_writable", "user_on_path"],
  invariants: ["manual_intact", "classified", "shadow", "links_resolve", "no_temp"],
  faults: ["read_only_system", "read_only_user", "admin_cancel", "stale_gone", "stale_other", "shadowed"],
});

const spotOf = (r: Real, l: Loc) => join(r.dirs[l], "axe");
const LOCS: Loc[] = ["sys", "user", "brew"];

function kindOf(t: Thing): CliKind {
  return t.kind === "foreign" ? "manual" : t.kind;
}

/** What inspection should list: PATH order, then link spots off PATH. */
function expected(m: Model, r: Real) {
  const out: { path: string; kind: CliKind; onPath: boolean }[] = [];
  for (const l of m.path) {
    const t = m.at[l];
    if (t) out.push({ path: spotOf(r, l), kind: kindOf(t), onPath: true });
  }
  for (const l of ["sys", "user"] as const)
    if (!m.path.includes(l) && m.at[l]) out.push({ path: spotOf(r, l), kind: kindOf(m.at[l]!), onPath: false });
  return out;
}

const writable = (m: Model, l: "sys" | "user", admin: boolean) => !m.ro[l] || admin;

async function inspect(r: Real): Promise<CliStatus> {
  const res = await r.call(CH.getCli);
  expect(res.ok, res.error).toBe(true);
  return res.value as CliStatus;
}

async function check(m: Model, r: Real) {
  const st = await inspect(r);
  const want = expected(m, r);
  // A manual axe is never changed.
  for (const l of LOCS) {
    const t = m.at[l];
    const p = spotOf(r, l);
    if (t?.kind === "manual") expect(readFileSync(p, "utf8")).toBe(`#!/bin/sh\necho manual-${t.id}\n`);
    if (t?.kind === "foreign") expect(readlinkSync(p)).toBe(join(r.cellar, `axe-${t.id}`));
  }
  for (const [p, b] of m.backups) {
    if (b.kind === "manual") expect(readFileSync(p, "utf8")).toBe(`#!/bin/sh\necho manual-${b.id}\n`);
    else expect(readlinkSync(p)).toBe(join(r.cellar, `axe-${b.id}`));
  }
  cov.invariant("manual_intact");
  expect(st.entries.map((e) => ({ path: e.path, kind: e.kind, onPath: e.onPath }))).toEqual(want);
  const active = want.find((e) => e.onPath) ?? null;
  expect(st.active?.path ?? null).toBe(active?.path ?? null);
  expect(st.manual).toBe(want.some((e) => e.kind === "manual"));
  cov.invariant("classified");
  const ours = want.find((e) => e.onPath && e.kind === "bundled");
  const shadow = active && ours && active.kind !== "bundled" ? { by: active.path, hides: ours.path } : null;
  expect(st.shadow).toEqual(shadow);
  if (shadow) cov.fault("shadowed", true);
  cov.invariant("shadow");
  for (const e of st.entries.filter((x) => x.kind === "bundled")) expect(realpathSync(e.path)).toBe(realpathSync(r.bundled));
  cov.invariant("links_resolve");
  for (const l of LOCS) expect(readdirSync(r.dirs[l]).filter((f) => f.startsWith(".axe-link-"))).toEqual([]);
  cov.invariant("no_temp");
}

function setRo(r: Real, l: "sys" | "user", ro: boolean) {
  if (!ROOT_USER) chmodSync(r.dirs[l], ro ? 0o555 : 0o755);
}

function clear(r: Real, l: Loc, m: Model) {
  const ro = l !== "brew" && m.ro[l];
  if (ro) setRo(r, l, false);
  rmSync(spotOf(r, l), { force: true, recursive: true });
  if (ro) setRo(r, l, true);
}

abstract class Cmd implements fc.AsyncCommand<Model, Real> {
  abstract name: string;
  check(): boolean {
    return true;
  }
  abstract act(m: Model, r: Real): Promise<string | void>;
  async run(m: Model, r: Real) {
    const to = (await this.act(m, r)) ?? "ok";
    cov.transition("fs", this.name, to);
    await check(m, r);
  }
  toString() {
    return this.name;
  }
}

/** A manual `axe` (a script) at `l`. */
class PlaceManual extends Cmd {
  name = "manual";
  constructor(readonly l: Loc) {
    super();
  }
  async act(m: Model, r: Real) {
    clear(r, this.l, m);
    const id = ++m.n;
    const ro = this.l !== "brew" && m.ro[this.l];
    if (ro) setRo(r, this.l as "sys" | "user", false);
    writeFileSync(spotOf(r, this.l), `#!/bin/sh\necho manual-${id}\n`, { mode: 0o755 });
    if (ro) setRo(r, this.l as "sys" | "user", true);
    m.at[this.l] = { kind: "manual", id };
    return "ok";
  }
  toString() {
    return `manual(${this.l})`;
  }
}

/** A Homebrew-style symlink to a binary elsewhere: still the user's own. */
class PlaceForeign extends Cmd {
  name = "foreign";
  constructor(readonly l: Loc) {
    super();
  }
  async act(m: Model, r: Real) {
    clear(r, this.l, m);
    const id = ++m.n;
    const target = join(r.cellar, `axe-${id}`);
    writeFileSync(target, `#!/bin/sh\necho cellar-${id}\n`, { mode: 0o755 });
    const ro = this.l !== "brew" && m.ro[this.l];
    if (ro) setRo(r, this.l as "sys" | "user", false);
    symlinkSync(target, spotOf(r, this.l));
    if (ro) setRo(r, this.l as "sys" | "user", true);
    m.at[this.l] = { kind: "foreign", id };
  }
  toString() {
    return `foreign(${this.l})`;
  }
}

/** A link an earlier Axe Desktop left: its app is gone, or another copy. */
class PlaceStale extends Cmd {
  name = "stale";
  constructor(
    readonly l: "sys" | "user",
    readonly how: "gone" | "other",
  ) {
    super();
  }
  async act(m: Model, r: Real) {
    clear(r, this.l, m);
    const target = this.how === "gone" ? join(r.root, "Downloads/Axe Desktop.app/Contents/Resources/bin/axe") : r.other;
    if (m.ro[this.l]) setRo(r, this.l, false);
    symlinkSync(target, spotOf(r, this.l));
    if (m.ro[this.l]) setRo(r, this.l, true);
    m.at[this.l] = { kind: "stale", how: this.how };
    cov.fault(this.how === "gone" ? "stale_gone" : "stale_other", true);
  }
  toString() {
    return `stale(${this.l},${this.how})`;
  }
}

class Remove extends Cmd {
  name = "remove";
  constructor(readonly l: Loc) {
    super();
  }
  check(m?: Readonly<Model>) {
    return m?.at[this.l] !== null;
  }
  async act(m: Model, r: Real) {
    clear(r, this.l, m);
    m.at[this.l] = null;
  }
  toString() {
    return `remove(${this.l})`;
  }
}

class SetPath extends Cmd {
  name = "path";
  constructor(readonly order: Loc[]) {
    super();
  }
  async act(m: Model, r: Real) {
    // The Homebrew folder is always on PATH (after the order given, once).
    m.path = this.order.includes("brew") ? [...this.order] : [...this.order, "brew"];
    r.path.splice(0, r.path.length, "/nonexistent/bin", ...m.path.map((l) => r.dirs[l]));
    cov.guard("user_on_path", m.path.includes("user"));
  }
  toString() {
    return `path(${this.order.join(",")})`;
  }
}

class ReadOnly extends Cmd {
  name = "read_only";
  constructor(
    readonly l: "sys" | "user",
    readonly ro: boolean,
  ) {
    super();
  }
  async act(m: Model, r: Real) {
    m.ro[this.l] = this.ro;
    setRo(r, this.l, this.ro);
  }
  toString() {
    return `${this.ro ? "ro" : "rw"}(${this.l})`;
  }
}

/** Install through IPC; the model predicts outcome and place. */
class Install extends Cmd {
  name: string;
  constructor(
    readonly mode: "plain" | "replace" | "admin" | "admin_cancel",
  ) {
    super();
    this.name = mode === "plain" ? "install" : mode === "replace" ? "replace_manual" : "admin";
  }
  predict(m: Model): { outcome: CliInstallResult["outcome"] | "denied"; at?: "sys" | "user"; backup?: boolean } {
    const admin = this.mode === "admin";
    const active = m.path.find((l) => m.at[l] !== null);
    const activeThing = active ? m.at[active] : null;
    if (this.mode === "replace" && active && active !== "brew" && activeThing && kindOf(activeThing) === "manual") {
      return writable(m, active, false) ? { outcome: "installed", at: active, backup: true } : { outcome: "denied" };
    }
    for (const l of ["sys", "user"] as const) if (m.at[l]?.kind === "bundled") return { outcome: "already", at: l };
    let manual = false;
    for (const l of ["sys", "user"] as const) {
      const t = m.at[l];
      if (t && kindOf(t) === "manual") {
        manual = true;
        continue;
      }
      if (!writable(m, l, admin)) continue;
      return { outcome: t?.kind === "stale" ? "repaired" : "installed", at: l };
    }
    return { outcome: manual ? "manual_present" : "denied" };
  }
  async act(m: Model, r: Real) {
    const want = this.predict(m);
    const manualAt = (["sys", "user"] as const).some((l) => m.at[l] && kindOf(m.at[l]!) === "manual");
    cov.guard("manual_at_spot", manualAt);
    cov.guard("system_writable", !m.ro.sys);
    if (m.ro.sys) cov.fault("read_only_system", true);
    if (m.ro.user) cov.fault("read_only_user", true);
    r.cancelAdmin = this.mode === "admin_cancel";
    const opts = this.mode === "plain" ? undefined : this.mode === "replace" ? { replaceManual: true } : { admin: true };
    const res = await r.call(CH.installCli, opts);
    if (this.mode === "admin_cancel") cov.fault("admin_cancel", true);
    if (want.outcome === "denied") {
      expect(res.ok).toBe(false);
      expect(res.status).toBe(403);
      return "denied";
    }
    expect(res.ok, res.error).toBe(true);
    const got = res.value as CliInstallResult;
    expect(got.outcome).toBe(want.outcome);
    if (want.at) {
      expect(got.path).toBe(spotOf(r, want.at));
      const before = m.at[want.at];
      if (want.backup && before && (before.kind === "manual" || before.kind === "foreign")) {
        const base = `${spotOf(r, want.at)}.bak`;
        let b = base;
        for (let i = 1; m.backups.has(b); i++) b = `${base}.${i}`;
        expect(got.outcome === "installed" ? got.backup : undefined).toBe(b);
        m.backups.set(b, { id: before.id, kind: before.kind });
      }
      m.at[want.at] = { kind: "bundled" };
    }
    return want.outcome;
  }
  toString() {
    return this.mode;
  }
}

class Repair extends Cmd {
  name = "repair";
  async act(m: Model, r: Real) {
    const res = await r.call(CH.repairCli);
    expect(res.ok, res.error).toBe(true);
    const v = res.value as { repaired: string[]; failed: { path: string }[] };
    const want: string[] = [];
    const fail: string[] = [];
    for (const l of m.path.concat((["sys", "user"] as const).filter((x) => !m.path.includes(x)))) {
      if (m.at[l]?.kind !== "stale") continue;
      if (l !== "brew" && m.ro[l]) fail.push(spotOf(r, l));
      else {
        want.push(spotOf(r, l));
        m.at[l] = { kind: "bundled" };
      }
    }
    expect(v.repaired).toEqual(want);
    expect(v.failed.map((f) => f.path)).toEqual(fail);
    return want.length ? "repaired" : "ok";
  }
}

class Inspect extends Cmd {
  name = "inspect";
  async act() {}
}

const loc = fc.constantFrom<Loc>("sys", "user", "brew");
const spot = fc.constantFrom<"sys" | "user">("sys", "user");
const commands = [
  loc.map((l) => new PlaceManual(l)),
  loc.map((l) => new PlaceForeign(l)),
  fc.tuple(spot, fc.constantFrom<"gone" | "other">("gone", "other")).map(([l, h]) => new PlaceStale(l, h)),
  loc.map((l) => new Remove(l)),
  fc
    .tuple(fc.shuffledSubarray<Loc>(["sys", "user", "brew"], { minLength: 2 }), fc.boolean())
    .map(([o, user]) => new SetPath(user ? o : o.filter((x) => x !== "user"))),
  // Twice, leaning read-only: both folders locked is the rarest state.
  fc.tuple(spot, fc.constantFrom(true, true, false)).map(([l, ro]) => new ReadOnly(l, ro)),
  fc.tuple(spot, fc.constantFrom(true, true, false)).map(([l, ro]) => new ReadOnly(l, ro)),
  fc.constantFrom<"plain" | "replace" | "admin" | "admin_cancel">("plain", "plain", "replace", "admin", "admin_cancel").map((x) => new Install(x)),
  fc.constant(new Repair()),
  fc.constant(new Inspect()),
];

const roots: string[] = [];

function build(): Real {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "axe-cli-mbt-")));
  roots.push(root);
  const dirs = { sys: join(root, "usr/local/bin"), user: join(root, "home/.local/bin"), brew: join(root, "opt/homebrew/bin") };
  for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true });
  const cellar = join(root, "opt/homebrew/Cellar");
  mkdirSync(cellar, { recursive: true });
  const bundled = join(root, "Applications/Axe Desktop.app/Contents/Resources/bin/axe");
  const other = join(root, "home/Applications/Axe Desktop.app/Contents/Resources/bin/axe");
  for (const b of [bundled, other]) {
    mkdirSync(dirname(b), { recursive: true });
    writeFileSync(b, "#!/bin/sh\necho bundled\n", { mode: 0o755 });
  }
  const path: string[] = ["/nonexistent/bin", dirs.sys, dirs.user, dirs.brew];
  // As root, chmod does not stop writes: refuse them in the filesystem seam.
  const real: Real = { root, dirs, bundled, other, cellar, path, call: async () => ({ ok: false }), cancelAdmin: false, ro: { sys: false, user: false } };
  const deny = (p: string) => {
    const d = dirname(p);
    if ((d === dirs.sys && real.ro.sys) || (d === dirs.user && real.ro.user)) throw Object.assign(new Error(`EACCES: permission denied, '${p}'`), { code: "EACCES" });
  };
  const fs: CliFs = ROOT_USER
    ? {
        ...nodeCliFs,
        symlink: (t, p) => (deny(p), nodeCliFs.symlink(t, p)),
        rename: (a, b) => (deny(a), deny(b), nodeCliFs.rename(a, b)),
        unlink: (p) => (deny(p), nodeCliFs.unlink(p)),
      }
    : nodeCliFs;
  // The administrator step: the real script under /bin/sh, the folder
  // writable for its duration (the password was entered), or cancelled.
  const admin = async (op: AdminOp) => {
    if (real.cancelAdmin) throw Object.assign(new Error("Cancelled"), { cancelled: true });
    const dir = dirname(op.path);
    if (!ROOT_USER) chmodSync(dir, 0o755);
    try {
      execFileSync("/bin/sh", ["-c", adminScript(op)]);
    } finally {
      if (!ROOT_USER && ((dir === dirs.sys && real.ro.sys) || (dir === dirs.user && real.ro.user))) chmodSync(dir, 0o555);
    }
  };
  const installer = new CliInstaller({
    bundled,
    home: join(root, "home"),
    systemDir: dirs.sys,
    userDir: dirs.user,
    pathDirs: () => [...path],
    fs,
    admin: async (op) => {
      try {
        await admin(op);
      } catch (e) {
        throw new CliError((e as Error).message, 403);
      }
    },
    random: (() => {
      let i = 0;
      return () => `t${i++}`;
    })(),
  });
  const handlers = new Map<string, (e: never, ...a: unknown[]) => unknown>();
  registerIpc(
    { handle: (c, fn) => void handlers.set(c, fn), on: () => {} },
    {
      bridge: {} as never,
      drafts: {} as never,
      profiles: {} as never,
      cli: { installer, profilesRoot: join(root, "profiles"), copy: () => {} },
      app: { rendererFile: "/app/out/renderer/index.html" },
      openExternal: async () => {},
    },
  );
  real.call = async (ch, ...a) => (await handlers.get(ch)!({ senderFrame: APP } as never, ...a)) as Awaited<ReturnType<Real["call"]>>;
  return real;
}

describe("CliInstaller (MBT)", () => {
  afterAll(() => {
    for (const r of roots) {
      for (const d of ["usr/local/bin", "home/.local/bin"]) if (existsSync(join(r, d))) chmodSync(join(r, d), 0o755);
      rmSync(r, { recursive: true, force: true });
    }
  });

  it("never overwrites a manual axe, reports shadowing, repairs stale links and falls back when /usr/local/bin is read-only", async () => {
    await runMbt(
      fc.asyncProperty(mbtCommands(config, commands, { maxCommands: 20, size: "+2" }), async (cmds) => {
        cov.sequence();
        const real = build();
        const model: Model = { at: { sys: null, user: null, brew: null }, path: ["sys", "user", "brew"], ro: { sys: false, user: false }, backups: new Map(), n: 0 };
        real.ro = model.ro;
        await check(model, real);
        await fc.asyncModelRun(() => ({ model, real }), cmds);
        for (const d of [real.dirs.sys, real.dirs.user]) chmodSync(d, 0o755);
        expect(lstatSync(real.bundled).isFile()).toBe(true);
      }),
      config,
      COMMAND,
    );
    cov.write(config, COMMAND);
    const missing = cov.missing();
    expect(missing.invariants).toEqual([]);
    expect(missing.transitions).toEqual([]);
    expect(missing.faults).toEqual([]);
    expect(missing.guards).toEqual([]);
    expect(missing.states).toEqual([]);
  }, 240_000);
});
