/**
 * Model-based test of the CLI installer (axe-desktop-app.md §6.2 B), through
 * the real IPC handlers (registerIpc: sender check, validators, status
 * codes) into the real CliInstaller on a real filesystem: a scratch root
 * with `/usr/local/bin`, `~/.local/bin`, `/opt/homebrew/bin`,
 * `~/.cargo/bin` and `/usr/bin` stand-ins, the app's bundle, and another
 * Axe Desktop copy.
 *
 * Generated: PATH layouts (which directories, in which order; `~/.local/bin`
 * or `/usr/local/bin` missing or read-only), what each directory already
 * holds (a manual `axe` file, a manual symlink, this app's link, a stale
 * link to a moved app or to another copy), then install (plain, and the
 * confirmed switch), repair, a recheck, the user dropping or deleting an
 * `axe`, a directory turning read-only or writable, PATH reordering, and the
 * app moving to another folder (its links go stale). After every step:
 *
 * - a manual `axe` is never overwritten or removed: it is where it was, or,
 *   after the confirmed switch, beside it as `axe.bak[.N]`, byte for byte;
 *   without the switch, install changes nothing while one exists;
 * - a read-only directory is never touched;
 * - every link Desktop made resolves to this app's `axe`;
 * - the status is the model's (entries in PATH order, kinds, active,
 *   installed, shadowed, not on PATH, stale) and its PATH lookup is the
 *   system's `which -a axe`.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { Coverage, fc, mbtCommands, mbtConfig, runMbt } from "@axe-os/ui/testing";
import type { CliResult, CliStatus } from "../../shared/cli";
import { CH, type Result } from "../../shared/ipc";
import type { ClientBridge } from "../client/client-bridge";
import { DraftStore } from "../drafts";
import { registerIpc, type CliDeps, type ProfileDeps } from "../ipc";
import { CliInstaller, whichAll } from "./cli-installer";

const config = mbtConfig({ cases: 100, seed: 20261216 });
const COMMAND = "npm -w axe-desktop test";
const ROOT_USER = process.getuid?.() === 0; // root writes anywhere: no read-only faults
// The system's `which` (by absolute path: the test PATHs do not hold it).
const WHICH = spawnSync("sh", ["-c", "command -v which"], { encoding: "utf8" }).stdout.trim();
const HAS_WHICH = WHICH.startsWith("/");

const DIRS = ["sys", "user", "brew", "cargo", "usr"] as const;
type DirName = (typeof DIRS)[number];
const REL: Record<DirName, string> = { sys: "usr/local/bin", user: "home/.local/bin", brew: "opt/homebrew/bin", cargo: "home/.cargo/bin", usr: "usr/bin" };

type Entry =
  | { kind: "none" }
  | { kind: "file"; marker: string }
  | { kind: "mlink"; marker: string }
  | { kind: "ours" }
  | { kind: "stale_dangling" }
  | { kind: "stale_other" };
type Manual = { marker: string; link: boolean };
type Dir = { exists: boolean; writable: boolean; entry: Entry; bak: Manual[] };
type Model = { dirs: Record<DirName, Dir>; path: DirName[]; app: number; n: number };

const cov = new Coverage("cli-installer", {
  states: ["none", "installed", "installed:shadowed", "installed:not_on_path", "manual_kept", "stale"],
  transitions: ["status", "install", "switch", "repair", "drop_manual", "remove", "toggle_writable", "reorder_path", "move_app"],
  guards: ["install:manual_present", "install:target_writable", "switch:target_writable"],
  invariants: ["manual_preserved", "read_only_untouched", "links_resolve", "status", "which_parity"],
  faults: ["read_only_dir", "user_dir_missing", "manual_file", "manual_link", "stale_dangling", "stale_other", "shadowed", "not_on_path", "app_moved"],
});

const APP = { url: "file:///app/out/renderer/index.html" };

type Real = {
  root: string;
  dir: (d: DirName) => string;
  bundled: () => string;
  deps: CliDeps;
  call: <T>(ch: string, ...args: unknown[]) => Promise<Result<T>>;
};

const appAxe = (root: string, n: number) => join(root, `Applications/v${n}/Axe Desktop.app/Contents/Resources/bin/axe`);
const otherAxe = (root: string) => join(root, "Elsewhere/Axe Desktop.app/Contents/Resources/bin/axe");
const realAxe = (root: string, marker: string) => join(root, "opt/real", marker);
const bakName = (i: number) => (i === 0 ? "axe.bak" : `axe.bak.${i}`);

function exe(p: string, body: string) {
  writeFileSync(p, `#!/bin/sh\necho ${body}\n`, { mode: 0o755 });
}

/** Acts as the user (or an admin) on a directory regardless of its mode. */
function asAdmin(r: Real, d: DirName, fn: () => void) {
  const p = r.dir(d);
  chmodSync(p, 0o755);
  try {
    fn();
  } finally {
    chmodSync(p, 0o755);
  }
}

function place(r: Real, d: DirName, e: Entry) {
  const p = join(r.dir(d), "axe");
  rmSync(p, { force: true });
  switch (e.kind) {
    case "file":
      exe(p, e.marker);
      break;
    case "mlink":
      exe(realAxe(r.root, e.marker), e.marker);
      symlinkSync(realAxe(r.root, e.marker), p);
      break;
    case "ours":
      symlinkSync(r.bundled(), p);
      break;
    case "stale_dangling":
      symlinkSync(join(r.root, "Gone/Axe Desktop.app/Contents/Resources/bin/axe"), p);
      break;
    case "stale_other":
      symlinkSync(otherAxe(r.root), p);
      break;
  }
}

function build(model: Model): Real {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "axe-cli-mbt-")));
  mkdirSync(join(root, "opt/real"), { recursive: true });
  mkdirSync(join(root, "home"), { recursive: true });
  mkdirSync(join(root, "usr/local"), { recursive: true });
  mkdirSync(join(otherAxe(root), ".."), { recursive: true });
  exe(otherAxe(root), "other-desktop");
  mkdirSync(join(appAxe(root, model.app), ".."), { recursive: true });
  exe(appAxe(root, model.app), "bundled");
  const r: Real = {
    root,
    dir: (d) => join(root, REL[d]),
    bundled: () => appAxe(root, model.app),
    deps: { installer: null as unknown as CliInstaller, copy: () => {} },
    call: null as never,
  };
  r.deps.installer = installer(r, model);
  const handlers = new Map<string, (e: never, ...a: unknown[]) => unknown>();
  registerIpc(
    { handle: (c, fn) => void handlers.set(c, fn), on: () => {} },
    {
      bridge: { serverUrl: "", state: { principal: "owner" } } as unknown as ClientBridge,
      drafts: new DraftStore(join(root, "drafts.json")),
      profiles: { activator: { state: { activeId: null } } } as unknown as ProfileDeps,
      cli: r.deps,
      app: { rendererFile: "/app/out/renderer/index.html" },
      openExternal: async () => {},
    },
  );
  r.call = async (ch, ...args) => (await handlers.get(ch)!({ senderFrame: APP } as never, ...args)) as never;
  for (const d of DIRS) {
    const m = model.dirs[d];
    if (!m.exists) continue;
    mkdirSync(r.dir(d), { recursive: true });
    place(r, d, m.entry);
  }
  for (const d of DIRS) if (model.dirs[d].exists && !model.dirs[d].writable) chmodSync(r.dir(d), 0o555);
  return r;
}

function installer(r: Real, model: Model) {
  return new CliInstaller({
    bundled: r.bundled(),
    systemDir: r.dir("sys"),
    userDir: r.dir("user"),
    path: async () => pathOf(r, model),
  });
}

const pathOf = (r: Real, m: Model) => m.path.map((d) => r.dir(d)).join(":");

function teardown(r: Real) {
  for (const d of DIRS)
    try {
      chmodSync(r.dir(d), 0o755);
    } catch {
      // Never created.
    }
  rmSync(r.root, { recursive: true, force: true });
}

// ---- the model's view ----------------------------------------------------

type Kind = "ours" | "stale" | "manual";
const kindOf = (e: Entry): Kind | null =>
  e.kind === "none" ? null : e.kind === "file" || e.kind === "mlink" ? "manual" : e.kind === "ours" ? "ours" : "stale";
/** Whether the shell can run it (an executable file behind any links). */
const runnable = (e: Entry) => e.kind !== "none" && e.kind !== "stale_dangling";
const targetsOf = (): DirName[] => ["sys", "user"];

function expected(m: Model, r: Real) {
  const onPath = m.path.filter((d) => m.dirs[d].exists && runnable(m.dirs[d].entry));
  const listed = [...onPath, ...targetsOf().filter((d) => !onPath.includes(d) && m.dirs[d].exists && m.dirs[d].entry.kind !== "none")];
  const entries = listed.map((d) => ({ path: join(r.dir(d), "axe"), kind: kindOf(m.dirs[d].entry)!, onPath: onPath.includes(d), writable: m.dirs[d].writable }));
  const first = entries.find((e) => e.onPath) ?? null;
  const ours = entries.filter((e) => e.kind === "ours");
  const installed = ours[0]?.path ?? null;
  return {
    entries,
    active: first?.path ?? null,
    installed,
    manual: entries.some((e) => e.kind === "manual"),
    stale: entries.some((e) => e.kind === "stale"),
    shadowedBy: installed && first && first.kind !== "ours" ? first.path : null,
    notOnPath: installed !== null && !ours.some((e) => e.onPath),
  };
}

function manualAt(e: Entry): Manual | null {
  return e.kind === "file" ? { marker: e.marker, link: false } : e.kind === "mlink" ? { marker: e.marker, link: true } : null;
}

// ---- checks ----------------------------------------------------------------

type Snap = Map<string, string>;
function snapshot(r: Real, m: Model): Snap {
  const s: Snap = new Map();
  for (const d of DIRS) {
    if (!m.dirs[d].exists || m.dirs[d].writable) continue;
    const listing = readdirSync(r.dir(d))
      .sort()
      .map((n) => {
        const p = join(r.dir(d), n);
        const st = lstatSync(p);
        return `${n}:${st.mode}:${st.isSymbolicLink() ? readlinkSync(p) : readFileSync(p, "utf8")}`;
      });
    s.set(d, listing.join("|"));
  }
  return s;
}

async function check(m: Model, r: Real, before: Snap | null) {
  // A manual axe: in place, or backed up beside it, byte for byte.
  for (const d of DIRS) {
    const dm = m.dirs[d];
    if (!dm.exists) continue;
    const at: [string, Manual][] = dm.bak.map((b, i) => [join(r.dir(d), bakName(i)), b]);
    const cur = manualAt(dm.entry);
    if (cur) at.push([join(r.dir(d), "axe"), cur]);
    for (const [p, man] of at) {
      if (man.link) expect(readlinkSync(p), p).toBe(realAxe(r.root, man.marker));
      else expect(readFileSync(p, "utf8"), p).toBe(`#!/bin/sh\necho ${man.marker}\n`);
    }
  }
  cov.invariant("manual_preserved");
  if (before) {
    const after = snapshot(r, m);
    for (const [d, s] of before) if (m.dirs[d as DirName].exists && !m.dirs[d as DirName].writable) expect(after.get(d), `${d} is read-only`).toBe(s);
    cov.invariant("read_only_untouched");
  }
  for (const d of DIRS)
    if (m.dirs[d].exists && m.dirs[d].entry.kind === "ours") expect(realpathSync(join(r.dir(d), "axe"))).toBe(realpathSync(r.bundled()));
  cov.invariant("links_resolve");

  const res = await r.call<CliStatus>(CH.cliStatus, true);
  expect(res.ok).toBe(true);
  const s = (res as { value: CliStatus }).value;
  const want = expected(m, r);
  expect(
    s.entries.map(({ path, kind, onPath, writable }) => ({ path, kind, onPath, writable })),
    "entries",
  ).toEqual(want.entries);
  expect({ active: s.active, installed: s.installed, manual: s.manual, stale: s.stale, shadowedBy: s.shadowedBy, notOnPath: s.notOnPath }).toEqual({
    active: want.active,
    installed: want.installed,
    manual: want.manual,
    stale: want.stale,
    shadowedBy: want.shadowedBy,
    notOnPath: want.notOnPath,
  });
  expect(s.bundled).toBe(r.bundled());
  expect(s.blocked).toBeNull();
  cov.invariant("status");
  if (HAS_WHICH) {
    const w = spawnSync(WHICH, ["-a", "axe"], { env: { PATH: pathOf(r, m) }, encoding: "utf8" });
    const lines = w.stdout.split("\n").filter(Boolean);
    expect(whichAll(pathOf(r, m)), "which -a axe").toEqual([...new Set(lines)]);
    cov.invariant("which_parity");
  }
  if (s.installed) {
    cov.state(s.shadowedBy ? "installed:shadowed" : s.notOnPath ? "installed:not_on_path" : "installed");
    if (s.shadowedBy) cov.fault("shadowed", true);
    if (s.notOnPath) cov.fault("not_on_path", true);
  } else cov.state(s.manual ? "manual_kept" : s.stale ? "stale" : "none");
  if (s.stale) cov.state("stale");
}

// ---- commands ----------------------------------------------------------------

abstract class Cmd implements fc.AsyncCommand<Model, Real> {
  abstract name: string;
  /** The test acting as the user (or an admin) on the filesystem, not Desktop. */
  harness = false;
  check(m: Readonly<Model>) {
    return !!m;
  }
  abstract apply(m: Model, r: Real): Promise<void>;
  async run(m: Model, r: Real) {
    const from = expected(m, r).installed ? "installed" : "none";
    const before = this.harness ? null : snapshot(r, m);
    await this.apply(m, r);
    await check(m, r, before);
    cov.transition(from, this.name, expected(m, r).installed ? "installed" : "none");
  }
  toString() {
    return this.name;
  }
}

class Status extends Cmd {
  name = "status";
  async apply() {}
}

/** The model of install: see cli-installer.ts. Returns the status code. */
function modelInstall(m: Model, replace: boolean): number {
  const e = expected(m, { dir: (d: DirName) => d } as unknown as Real);
  if (e.manual && !replace) return 409;
  const plan: { d: DirName; backup: boolean }[] = [];
  let has = false;
  for (const d of targetsOf()) {
    const dm = m.dirs[d];
    if (!dm.exists) continue;
    const k = kindOf(dm.entry);
    if (k === "ours") has = true;
    else if (k === "stale" && dm.writable) plan.push({ d, backup: false });
    else if (k === "manual") {
      if (!dm.writable) return 403;
      plan.push({ d, backup: true });
    }
  }
  if (!has && plan.length === 0) {
    const sys = m.dirs.sys;
    const user = m.dirs.user;
    if (sys.exists && sys.writable && sys.entry.kind === "none") plan.push({ d: "sys", backup: false });
    else if (user.entry.kind === "none" && (!user.exists || user.writable)) plan.push({ d: "user", backup: false });
    else return 403;
  }
  for (const { d, backup } of plan) {
    const dm = m.dirs[d];
    if (backup) dm.bak.push(manualAt(dm.entry)!);
    dm.exists = true;
    dm.entry = { kind: "ours" };
  }
  return 200;
}

class Install extends Cmd {
  constructor(readonly replace: boolean) {
    super();
  }
  get name() {
    return this.replace ? "switch" : "install";
  }
  async apply(m: Model, r: Real) {
    const manual = expected(m, r).manual;
    if (!this.replace) cov.guard("install:manual_present", !manual);
    const want = modelInstall(m, this.replace);
    const res = await r.call<CliResult>(CH.installCli, { replace: this.replace });
    if (want === 200) {
      expect(res, JSON.stringify(res)).toMatchObject({ ok: true });
      cov.guard(this.replace ? "switch:target_writable" : "install:target_writable", true);
    } else {
      expect(res).toMatchObject({ ok: false, status: want });
      if (want === 403) cov.guard(this.replace ? "switch:target_writable" : "install:target_writable", false);
    }
  }
  toString() {
    return `Install(${this.replace})`;
  }
}

class Repair extends Cmd {
  name = "repair";
  async apply(m: Model, r: Real) {
    for (const d of targetsOf()) {
      const dm = m.dirs[d];
      if (dm.exists && kindOf(dm.entry) === "stale" && dm.writable) dm.entry = { kind: "ours" };
    }
    expect(await r.call(CH.repairCli)).toMatchObject({ ok: true });
  }
}

class DropManual extends Cmd {
  name = "drop_manual";
  harness = true;
  constructor(
    readonly d: DirName,
    readonly link: boolean,
  ) {
    super();
  }
  check(m: Readonly<Model>) {
    return m.dirs[this.d].exists && m.dirs[this.d].entry.kind === "none";
  }
  async apply(m: Model, r: Real) {
    const marker = `manual-${++m.n}`;
    const e: Entry = this.link ? { kind: "mlink", marker } : { kind: "file", marker };
    m.dirs[this.d].entry = e;
    asAdmin(r, this.d, () => place(r, this.d, e));
    if (!m.dirs[this.d].writable) chmodSync(r.dir(this.d), 0o555);
    cov.fault(this.link ? "manual_link" : "manual_file", true);
  }
  toString() {
    return `DropManual(${this.d},${this.link})`;
  }
}

class Remove extends Cmd {
  name = "remove";
  harness = true;
  constructor(readonly d: DirName) {
    super();
  }
  check(m: Readonly<Model>) {
    return m.dirs[this.d].exists && m.dirs[this.d].entry.kind !== "none";
  }
  async apply(m: Model, r: Real) {
    m.dirs[this.d].entry = { kind: "none" };
    asAdmin(r, this.d, () => rmSync(join(r.dir(this.d), "axe")));
    if (!m.dirs[this.d].writable) chmodSync(r.dir(this.d), 0o555);
  }
  toString() {
    return `Remove(${this.d})`;
  }
}

class ToggleWritable extends Cmd {
  name = "toggle_writable";
  harness = true;
  constructor(readonly d: DirName) {
    super();
  }
  check(m: Readonly<Model>) {
    return !ROOT_USER && m.dirs[this.d].exists;
  }
  async apply(m: Model, r: Real) {
    const dm = m.dirs[this.d];
    dm.writable = !dm.writable;
    chmodSync(r.dir(this.d), dm.writable ? 0o755 : 0o555);
    if (!dm.writable) cov.fault("read_only_dir", true);
  }
  toString() {
    return `ToggleWritable(${this.d})`;
  }
}

class ReorderPath extends Cmd {
  name = "reorder_path";
  harness = true;
  constructor(readonly path: DirName[]) {
    super();
  }
  async apply(m: Model) {
    m.path = [...this.path];
  }
  toString() {
    return `ReorderPath(${this.path.join(",")})`;
  }
}

/** The user moves the app to another folder (and opens it from there): its
 * old links dangle; Desktop now runs from the new bundle. */
class MoveApp extends Cmd {
  name = "move_app";
  harness = true;
  async apply(m: Model, r: Real) {
    const old = join(r.root, `Applications/v${m.app}`);
    m.app++;
    mkdirSync(join(r.root, "Applications"), { recursive: true });
    renameSync(old, join(r.root, `Applications/v${m.app}`));
    for (const d of DIRS) if (m.dirs[d].entry.kind === "ours") m.dirs[d].entry = { kind: "stale_dangling" };
    r.deps.installer = installer(r, m);
    cov.fault("app_moved", true);
  }
}

// ---- generators -------------------------------------------------------------

const dirArb = fc.constantFrom(...DIRS);
const pathArb = fc.subarray([...DIRS], { minLength: 1 }).chain((ds) => fc.shuffledSubarray(ds, { minLength: ds.length, maxLength: ds.length }));
const entryArb: fc.Arbitrary<Entry> = fc.oneof(
  { arbitrary: fc.constant<Entry>({ kind: "none" }), weight: 4 },
  { arbitrary: fc.constant<Entry>({ kind: "file", marker: "" }), weight: 2 },
  { arbitrary: fc.constant<Entry>({ kind: "mlink", marker: "" }), weight: 1 },
  { arbitrary: fc.constant<Entry>({ kind: "ours" }), weight: 1 },
  { arbitrary: fc.constant<Entry>({ kind: "stale_dangling" }), weight: 1 },
  { arbitrary: fc.constant<Entry>({ kind: "stale_other" }), weight: 1 },
);
const layoutArb = fc.record({
  path: pathArb,
  entries: fc.tuple(entryArb, entryArb, entryArb, entryArb, entryArb),
  readOnly: fc.tuple(fc.boolean(), fc.boolean(), fc.boolean(), fc.boolean(), fc.boolean()).map((t) => (ROOT_USER ? t.map(() => false) : t)),
  sysExists: fc.boolean(),
  userExists: fc.boolean(),
});

const commands = [
  fc.constant(new Status()),
  fc.boolean().map((b) => new Install(b)),
  fc.constant(new Install(false)),
  fc.constant(new Repair()),
  fc.tuple(dirArb, fc.boolean()).map(([d, l]) => new DropManual(d, l)),
  dirArb.map((d) => new Remove(d)),
  dirArb.map((d) => new ToggleWritable(d)),
  pathArb.map((p) => new ReorderPath(p)),
  fc.constant(new MoveApp()),
];

describe("CliInstaller (MBT)", () => {
  afterAll(() => cov.write(config, COMMAND));

  it("never overwrites a manual axe or a read-only directory, and reports PATH as the shell sees it", async () => {
    await runMbt(
      fc.asyncProperty(layoutArb, mbtCommands(config, commands, { maxCommands: 16, size: "+2" }), async (layout, cmds) => {
        cov.sequence();
        const model: Model = { dirs: {} as Record<DirName, Dir>, path: layout.path, app: 1, n: 0 };
        DIRS.forEach((d, i) => {
          const exists = d === "sys" ? layout.sysExists : d === "user" ? layout.userExists : true;
          let e = layout.entries[i];
          if (e.kind === "file" || e.kind === "mlink") e = { ...e, marker: `manual-${++model.n}` };
          model.dirs[d] = { exists, writable: !(exists && layout.readOnly[i]), entry: exists ? e : { kind: "none" }, bak: [] };
          if (!exists && d === "user") cov.fault("user_dir_missing", true);
          if (exists && layout.readOnly[i]) cov.fault("read_only_dir", true);
          if (exists && (e.kind === "stale_dangling" || e.kind === "stale_other")) cov.fault(e.kind, true);
          if (exists && (e.kind === "file" || e.kind === "mlink")) cov.fault(e.kind === "file" ? "manual_file" : "manual_link", true);
        });
        const real = build(model);
        try {
          await check(model, real, null);
          await fc.asyncModelRun(() => ({ model, real }), cmds);
        } finally {
          teardown(real);
        }
      }),
      config,
      COMMAND,
    );
    const missing = cov.missing();
    expect(missing.invariants).toEqual(HAS_WHICH ? [] : ["which_parity"]);
    expect(missing.transitions).toEqual([]);
    expect(missing.states).toEqual([]);
    expect(missing.guards).toEqual([]);
    expect(missing.faults).toEqual(ROOT_USER ? ["read_only_dir"] : []);
  }, 240_000);
});
