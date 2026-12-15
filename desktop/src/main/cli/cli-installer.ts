/**
 * CliInstaller (axe-desktop-app.md §3.4): puts the app's bundled `axe` on the
 * user's PATH as a symlink, beside whatever `axe` is already there.
 *
 * - Detection: every `axe` the user's login shell finds, in PATH order
 *   (`which -a axe`, done here over the shell's PATH so a dangling or
 *   non-executable entry is still seen), plus `/usr/local/bin/axe` and
 *   `~/.local/bin/axe`. Each is ours (a symlink to this app's `axe`), stale
 *   (a symlink to an Axe Desktop bundle that is not this app) or manual
 *   (anything else).
 * - Install links `/usr/local/bin/axe`, or `~/.local/bin/axe` when
 *   `/usr/local/bin` is not writable; it never asks for admin rights and
 *   never edits a shell rc file. A stale link in a writable target is
 *   re-pointed (repair). A manual `axe` anywhere refuses the install unless
 *   the user explicitly switches (`replace`): then a manual `axe` in a
 *   target is renamed to `axe.bak` (or `axe.bak.N`) before the link, and a
 *   manual `axe` elsewhere on PATH is left alone (status reports it as
 *   shadowing).
 * - Every change re-checks the path right before it (a file that appeared
 *   since the status is never overwritten) and swaps links atomically
 *   (temp link, rename).
 */
import { accessSync, constants, existsSync, lstatSync, mkdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { CliEntry, CliEntryKind, CliResult, CliStatus } from "../../shared/cli";

export type CliOptions = {
  /** This app's `axe`, or null (development, no bundle). */
  bundled: string | null;
  /** `/usr/local/bin`. */
  systemDir: string;
  /** `~/.local/bin`. */
  userDir: string;
  /** The user's shell PATH (`fresh`: look again rather than reuse). */
  path: (fresh: boolean) => Promise<string>;
};

export class CliError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** A path inside some Axe Desktop-style bundle: `<x>.app/Contents/Resources/bin/axe`. */
export const BUNDLE_AXE = /\.app\/Contents\/Resources\/bin\/axe$/;

/** Why a bundled `axe` at `p` cannot be linked from: run from the disk
 * image, or a Gatekeeper-translocated copy (a random read-only path that is
 * gone after the next launch). */
export function bundleBlocked(p: string | null): string | null {
  if (!p) return "This build of Axe Desktop has no bundled axe";
  if (p.includes("/AppTranslocation/") || p.startsWith("/Volumes/"))
    return "Move Axe Desktop to Applications and open it from there first: a link to this copy would break";
  if (!existsSync(p)) return `The bundled axe is missing (${p})`;
  return null;
}

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

function lexists(p: string) {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

function canWrite(dir: string): boolean {
  // A missing directory is writable when its nearest existing parent is
  // (install creates it).
  let d = dir;
  while (!existsSync(d)) {
    const up = dirname(d);
    if (up === d) return false;
    d = up;
  }
  try {
    accessSync(d, constants.W_OK);
    return statSync(d).isDirectory();
  } catch {
    return false;
  }
}

/** `which -a axe` over `path`: each directory's `axe` that is an
 * executable file (following symlinks), first occurrence of a directory only. */
export function whichAll(path: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const dir of path.split(":")) {
    if (!dir || !isAbsolute(dir) || seen.has(dir)) continue;
    seen.add(dir);
    const p = join(dir, "axe");
    try {
      if (!statSync(p).isFile()) continue;
      accessSync(p, constants.X_OK);
      out.push(p);
    } catch {
      // Missing, dangling or not executable: the shell would not run it.
    }
  }
  return out;
}

export class CliInstaller {
  constructor(private readonly o: CliOptions) {}

  get targets() {
    return { system: join(this.o.systemDir, "axe"), user: join(this.o.userDir, "axe") };
  }

  /** What is at `p`: null when nothing. */
  classify(p: string): { kind: CliEntryKind; link?: string } | null {
    let st;
    try {
      st = lstatSync(p);
    } catch {
      return null;
    }
    if (!st.isSymbolicLink()) return { kind: "manual" };
    const raw = readlinkSync(p);
    const link = resolve(dirname(p), raw);
    const b = this.o.bundled;
    if (b && (link === b || sameFile(p, b))) return { kind: "ours", link };
    return { kind: BUNDLE_AXE.test(link) ? "stale" : "manual", link };
  }

  async status(fresh = false): Promise<CliStatus> {
    const path = await this.o.path(fresh);
    const t = this.targets;
    const found = whichAll(path);
    const list = [...found, ...[t.system, t.user].filter((p) => !found.includes(p) && lexists(p))];
    const entries: CliEntry[] = [];
    for (const p of list) {
      const c = this.classify(p);
      if (!c) continue;
      const e: CliEntry = { path: p, kind: c.kind, onPath: found.includes(p), writable: canWrite(dirname(p)) };
      if (c.link) e.link = c.link;
      entries.push(e);
    }
    const first = entries.find((e) => e.onPath) ?? null;
    const ours = entries.filter((e) => e.kind === "ours");
    const installed = ours[0]?.path ?? null;
    const blocked = bundleBlocked(this.o.bundled);
    const sudo =
      this.o.bundled && !blocked
        ? entries.filter((e) => e.kind === "stale" && !e.writable && (e.path === t.system || e.path === t.user)).map((e) => `sudo ln -sfn ${shq(this.o.bundled!)} ${shq(e.path)}`)
        : [];
    return {
      bundled: this.o.bundled,
      blocked,
      targets: t,
      entries,
      active: first?.path ?? null,
      installed,
      manual: entries.some((e) => e.kind === "manual"),
      stale: entries.some((e) => e.kind === "stale"),
      shadowedBy: installed && first && first.kind !== "ours" ? first.path : null,
      notOnPath: installed !== null && !ours.some((e) => e.onPath),
      sudo,
    };
  }

  /** Links the bundled `axe` (see the module comment). `replace`: the
   * user confirmed switching from a manual `axe` (backed up, not deleted). */
  async install({ replace }: { replace: boolean }): Promise<CliResult> {
    const s = await this.status();
    if (s.blocked) throw new CliError(412, s.blocked);
    const bundled = this.o.bundled!;
    if (s.manual && !replace) {
      const m = s.entries.filter((e) => e.kind === "manual").map((e) => e.path);
      throw new CliError(409, `A manually installed axe is already here (${m.join(", ")}); keep it, or switch to Axe Desktop's axe`);
    }
    const t = this.targets;
    const at = (p: string) => s.entries.find((e) => e.path === p);
    type Step = { path: string; was: CliEntryKind | null; backup?: boolean };
    const plan: Step[] = [];
    let has = false;
    for (const p of [t.system, t.user]) {
      const e = at(p);
      if (!e) continue;
      if (e.kind === "ours") has = true;
      else if (e.kind === "stale" && e.writable) plan.push({ path: p, was: "stale" });
      else if (e.kind === "manual") {
        if (!e.writable) throw new CliError(403, `${p} is a manually installed axe in a directory that needs admin rights; leave it, or move it yourself: sudo mv ${shq(p)} ${shq(p + ".bak")}`);
        plan.push({ path: p, was: "manual", backup: true });
      }
    }
    if (!has && plan.length === 0) {
      const sys = at(t.system);
      if (!sys && existsSync(this.o.systemDir) && canWrite(this.o.systemDir)) plan.push({ path: t.system, was: null });
      else if (!at(t.user) && canWrite(this.o.userDir)) plan.push({ path: t.user, was: null });
      else throw new CliError(403, `Neither ${this.o.systemDir} nor ${this.o.userDir} is writable; link it yourself: sudo ln -sfn ${shq(bundled)} ${shq(t.system)}`);
    }
    const changed: string[] = [];
    const backups: string[] = [];
    for (const step of plan) {
      // The path must still be what the plan saw.
      const now = this.classify(step.path)?.kind ?? null;
      if (now !== step.was) throw new CliError(409, `${step.path} changed while installing; look again`);
      mkdirSync(dirname(step.path), { recursive: true });
      if (step.backup) {
        const bak = freeBackup(step.path);
        renameSync(step.path, bak);
        backups.push(bak);
      }
      link(bundled, step.path);
      changed.push(step.path);
    }
    return { status: await this.status(), changed, backups };
  }

  /** Re-points stale links in writable targets; nothing else. */
  async repair(): Promise<CliResult> {
    const s = await this.status();
    if (s.blocked) throw new CliError(412, s.blocked);
    const changed: string[] = [];
    const t = this.targets;
    for (const e of s.entries) {
      if (e.kind !== "stale" || !e.writable || (e.path !== t.system && e.path !== t.user)) continue;
      if (this.classify(e.path)?.kind !== "stale") continue;
      link(this.o.bundled!, e.path);
      changed.push(e.path);
    }
    return { status: await this.status(), changed, backups: [] };
  }
}

function sameFile(a: string, b: string) {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

function freeBackup(p: string) {
  for (let n = 0; ; n++) {
    const bak = n === 0 ? `${p}.bak` : `${p}.bak.${n}`;
    if (!lexists(bak)) return bak;
  }
}

/** `p` becomes a symlink to `target` in one rename. */
function link(target: string, p: string) {
  const tmp = `${p}.axe-desktop-${process.pid}`;
  rmSync(tmp, { force: true });
  symlinkSync(target, tmp);
  try {
    renameSync(tmp, p);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}
