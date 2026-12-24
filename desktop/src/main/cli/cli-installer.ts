/**
 * CliInstaller (axe-desktop-app.md §3.4): puts the app's bundled
 * `Contents/Resources/bin/axe` on the user's PATH as a symlink, and lives
 * beside an `axe` the user installed by hand.
 *
 * - Link spots: `/usr/local/bin/axe` first, `~/.local/bin/axe` when that is
 *   not writable (no administrator needed). Desktop never edits a shell
 *   profile: when `~/.local/bin` is not on PATH it hands over the line.
 * - Inspection: every `axe` on the login shell's PATH (`which -a axe`) and
 *   at the link spots, classified `bundled` (a link to this app), `stale`
 *   (a link into an app bundle that is gone or another copy) or `manual`.
 * - A manual `axe` is never changed silently: `install` skips its spot,
 *   and only `replaceManual` moves it aside to `axe.bak` (never over an
 *   existing backup) before linking. A stale link is ours: `repair` and
 *   `install` replace it in one atomic rename.
 * - Shadowing: an `axe` earlier on PATH than Desktop's link is reported.
 * - Axe owns `axe` (task 4217): Axe Edge (`owner`: the installed Axe's
 *   bundled `axe`) links one only while Axe is not installed, and never
 *   repairs or replaces one while it is; Axe repairs a link to Axe Edge
 *   (another app's) to its own. There is no `axe-edge` command: each app's
 *   agent runs use its own bundled `axe` (the node puts it first on PATH).
 */
import { execFile } from "node:child_process";
import { accessSync, constants, lstatSync, mkdirSync, readlinkSync, realpathSync, renameSync, statSync, symlinkSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import type { CliEntry, CliInstallOptions, CliInstallResult, CliStatus } from "../../shared/cli";

/** A link Axe Desktop made: into an app bundle's `Contents/Resources/bin/axe`. */
const APP_LINK = /\.app\/Contents\/Resources\/bin\/axe$/i;

export class CliError extends Error {
  constructor(
    message: string,
    /** 403: no permission anywhere; 409: refused to touch a manual axe. */
    readonly status = 409,
  ) {
    super(message);
  }
}

/** The filesystem the installer touches (tests wrap it to inject faults). */
export interface CliFs {
  /** Without following a symlink; null when nothing is there. */
  lstat(p: string): "file" | "dir" | "link" | "other" | null;
  readlink(p: string): string;
  /** Following symlinks; null when it does not resolve. */
  realpath(p: string): string | null;
  /** An executable regular file (following symlinks). */
  executable(p: string): boolean;
  mkdirp(dir: string): void;
  /** Fails when `path` exists. */
  symlink(target: string, path: string): void;
  rename(from: string, to: string): void;
  unlink(p: string): void;
}

/** An administrator step (macOS: an authorization prompt). */
export type AdminOp =
  | { op: "link"; bundled: string; path: string; /** a stale link to remove first, if it still points here */ stale?: string }
  | { op: "replace"; bundled: string; path: string; backup: string };
export type AdminRunner = (op: AdminOp) => Promise<void>;

export type InstallerOptions = {
  /** This app's bundled `axe` (null: none, e.g. a development run). */
  bundled: string | null;
  home: string;
  /** Default `/usr/local/bin`. */
  systemDir?: string;
  /** Default `~/.local/bin`. */
  userDir?: string;
  /** The login shell's PATH, in order. */
  pathDirs: () => Promise<string[]> | string[];
  fs?: CliFs;
  admin?: AdminRunner;
  /** Axe Edge: the installed Axe's bundled `axe`, or null while Axe is not installed. */
  owner?: () => string | null;
  /** Temp link names (tests pin it). */
  random?: () => string;
};

const denied = (e: unknown) => {
  const code = (e as NodeJS.ErrnoException)?.code;
  return code === "EACCES" || code === "EPERM" || code === "EROFS";
};

export class CliInstaller {
  readonly systemDir: string;
  readonly userDir: string;
  private readonly fs: CliFs;
  private readonly random: () => string;
  constructor(private readonly o: InstallerOptions) {
    this.systemDir = o.systemDir ?? "/usr/local/bin";
    this.userDir = o.userDir ?? join(o.home, ".local", "bin");
    this.fs = o.fs ?? nodeCliFs;
    this.random = o.random ?? (() => Math.random().toString(36).slice(2, 10));
  }

  get bundled() {
    return this.o.bundled;
  }
  get spots() {
    return [join(this.systemDir, "axe"), join(this.userDir, "axe")];
  }

  private classify(path: string, onPath: boolean, owner: string | null): CliEntry | null {
    const kind = this.fs.lstat(path);
    if (kind === null) return null;
    if (kind === "dir") return this.spots.includes(path) ? { path, kind: "manual", onPath } : null;
    if (kind !== "link") return this.fs.executable(path) || this.spots.includes(path) ? { path, kind: "manual", onPath } : null;
    const target = this.fs.readlink(path);
    const real = this.fs.realpath(path);
    const mine = this.o.bundled ? this.fs.realpath(this.o.bundled) : null;
    if (mine && real === mine) return { path, kind: "bundled", target, onPath };
    if (owner && real === owner) return { path, kind: "app", target, onPath };
    const abs = resolve(dirname(path), target);
    // A link into an app bundle that is gone, or not this app's.
    if (APP_LINK.test(abs) && (real === null || mine !== null)) return { path, kind: "stale", target, onPath };
    if (real === null && !this.spots.includes(path)) return null;
    return { path, kind: "manual", target, onPath };
  }

  async inspect(): Promise<CliStatus> {
    const ownerAxe = this.o.owner?.() ?? null;
    const owner = ownerAxe ? (this.fs.realpath(ownerAxe) ?? ownerAxe) : null;
    const dirs = [...new Set((await this.o.pathDirs()).filter((d) => d.startsWith("/")).map((d) => resolve(d)))];
    const entries: CliEntry[] = [];
    const seen = new Set<string>();
    for (const d of dirs) {
      const p = join(d, "axe");
      if (seen.has(p)) continue;
      seen.add(p);
      const e = this.classify(p, true, owner);
      if (e) entries.push(e);
    }
    for (const p of this.spots) {
      if (seen.has(p)) continue;
      seen.add(p);
      const e = this.classify(p, false, owner);
      if (e) entries.push(e);
    }
    const onPath = entries.filter((e) => e.onPath);
    const active = onPath[0] ?? null;
    const ours = entries.find((e) => e.kind === "bundled") ?? null;
    const oursOnPath = onPath.find((e) => e.kind === "bundled");
    const userDirOnPath = dirs.includes(resolve(this.userDir));
    return {
      bundled: this.o.bundled,
      entries,
      active,
      installed: ours?.path ?? null,
      manual: entries.some((e) => e.kind === "manual"),
      shadow: active && oursOnPath && active.kind !== "bundled" ? { by: active.path, hides: oursOnPath.path } : null,
      owner: ownerAxe,
      userDir: this.userDir,
      userDirOnPath,
      pathLine: `export PATH="${this.userDir.startsWith(this.o.home + "/") ? "$HOME" + this.userDir.slice(this.o.home.length) : this.userDir}:$PATH"`,
    };
  }

  private need(): string {
    if (!this.o.bundled || this.fs.lstat(this.o.bundled) === null) throw new CliError("This build of Axe has no bundled axe", 404);
    return this.o.bundled;
  }

  /** A link at `path`, replacing a stale link there in one rename. */
  private link(bundled: string, path: string, stale: boolean) {
    const dir = dirname(path);
    this.fs.mkdirp(dir);
    if (!stale) return this.fs.symlink(bundled, path);
    const tmp = join(dir, `.axe-link-${this.random()}`);
    this.fs.symlink(bundled, tmp);
    try {
      this.fs.rename(tmp, path);
    } catch (e) {
      this.fs.unlink(tmp);
      throw e;
    }
  }

  /** The first free backup name beside `path`. */
  private backupOf(path: string) {
    for (let i = 0; ; i++) {
      const b = i === 0 ? `${path}.bak` : `${path}.bak.${i}`;
      if (this.fs.lstat(b) === null) return b;
    }
  }

  private async write(bundled: string, path: string, entry: CliEntry | undefined, o: CliInstallOptions, replace: boolean): Promise<string | undefined> {
    const backup = replace ? this.backupOf(path) : undefined;
    try {
      if (backup) {
        this.fs.rename(path, backup);
        try {
          this.fs.symlink(bundled, path);
        } catch (e) {
          this.fs.rename(backup, path);
          throw e;
        }
      } else this.link(bundled, path, entry?.kind === "stale");
      return backup;
    } catch (e) {
      if (!denied(e)) throw e;
      if (!o.admin || !this.o.admin) throw new CliError(`No permission to write ${dirname(path)}`, 403);
      await this.o.admin(
        backup ? { op: "replace", bundled, path, backup } : { op: "link", bundled, path, stale: entry?.kind === "stale" ? entry.target : undefined },
      );
      return backup;
    }
  }

  /**
   * Links Desktop's `axe` at the first link spot that has no manual `axe`
   * (repairing a stale link there). With `replaceManual`, a manual `axe`
   * at a link spot that the shell runs is moved to `axe.bak` first.
   */
  async install(o: CliInstallOptions = {}): Promise<CliInstallResult> {
    const bundled = this.need();
    let st = await this.inspect();
    if (st.owner) return { outcome: "owned", path: st.owner, status: st };
    const at = (p: string) => st.entries.find((e) => e.path === p);
    const done = async (outcome: "installed" | "already" | "repaired", path: string, backup?: string): Promise<CliInstallResult> => {
      st = await this.inspect();
      return { outcome, path, backup, offPath: !st.entries.find((e) => e.path === path)?.onPath, status: st };
    };
    if (o.replaceManual) {
      // Only the manual axe the shell runs, and only at a link spot; one
      // elsewhere (Homebrew, cargo) is never Desktop's to move.
      const target = st.active?.kind === "manual" && this.spots.includes(st.active.path) ? st.active.path : undefined;
      if (target) {
        const backup = await this.write(bundled, target, at(target), o, true);
        return done("installed", target, backup);
      }
    }
    const current = this.spots.find((p) => at(p)?.kind === "bundled");
    if (current) return done("already", current);
    let manualAt: string | undefined;
    const denials: string[] = [];
    for (const p of this.spots) {
      const e = at(p);
      if (e?.kind === "manual") {
        manualAt ??= p;
        continue;
      }
      try {
        await this.write(bundled, p, e, o, false);
        return done(e?.kind === "stale" ? "repaired" : "installed", p);
      } catch (err) {
        // No permission (or the administrator prompt was cancelled): the next spot.
        if (!(err instanceof CliError) || err.status !== 403) throw err;
        denials.push(err.message);
      }
    }
    if (manualAt) return { outcome: "manual_present", path: manualAt, status: st };
    throw new CliError(denials.join("; "), 403);
  }

  /** Points every stale link at this app's `axe` (each in one rename). */
  async repair(o: CliInstallOptions = {}): Promise<{ repaired: string[]; failed: { path: string; error: string }[]; status: CliStatus }> {
    const bundled = this.need();
    const st = await this.inspect();
    const repaired: string[] = [];
    if (st.owner) return { repaired, failed: [], status: st };
    const failed: { path: string; error: string }[] = [];
    for (const e of st.entries.filter((x) => x.kind === "stale")) {
      try {
        await this.write(bundled, e.path, e, o, false);
        repaired.push(e.path);
      } catch (err) {
        failed.push({ path: e.path, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return { repaired, failed, status: await this.inspect() };
  }
}

export const nodeCliFs: CliFs = {
  lstat(p) {
    try {
      const s = lstatSync(p);
      return s.isSymbolicLink() ? "link" : s.isDirectory() ? "dir" : s.isFile() ? "file" : "other";
    } catch {
      return null;
    }
  },
  readlink: (p) => readlinkSync(p),
  realpath(p) {
    try {
      return realpathSync(p);
    } catch {
      return null;
    }
  },
  executable(p) {
    try {
      if (!statSync(p).isFile()) return false;
      accessSync(p, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  },
  mkdirp: (d) => void mkdirSync(d, { recursive: true }),
  symlink: (t, p) => symlinkSync(t, p),
  rename: (a, b) => renameSync(a, b),
  unlink: (p) => unlinkSync(p),
};

// ---- the real environment ---------------------------------------------

const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** The shell script for one administrator step. `ln -s` never replaces an
 * existing file, and a stale link is removed only if it still points where
 * the inspection saw it point. */
export function adminScript(op: AdminOp): string {
  const p = sq(op.path);
  const parts = [`/bin/mkdir -p ${sq(dirname(op.path))}`];
  if (op.op === "replace") parts.push(`/bin/mv -n ${p} ${sq(op.backup)}`, `[ ! -e ${p} ] && [ ! -L ${p} ]`);
  else if (op.stale !== undefined) parts.push(`{ [ "$(/usr/bin/readlink ${p})" != ${sq(op.stale)} ] || /bin/rm -f ${p}; }`);
  parts.push(`/bin/ln -s ${sq(op.bundled)} ${p}`);
  return parts.join(" && ");
}

/** macOS: runs the step with an administrator password prompt. */
export const osascriptAdmin: AdminRunner = (op) =>
  new Promise((res, rej) => {
    const script = adminScript(op).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    execFile("/usr/bin/osascript", ["-e", `do shell script "${script}" with administrator privileges`], (err, _out, stderr) => {
      if (err) rej(new CliError(/-128/.test(String(stderr)) ? "Cancelled" : `Administrator step failed: ${String(stderr).trim() || err.message}`, 403));
      else res();
    });
  });

const MARK = "__AXE_DESKTOP_PATH__";

/**
 * The PATH a new terminal gets: an app opened from the Finder has only the
 * system default, so ask the login shell (interactive, as Terminal starts
 * it). Falls back to this process's PATH.
 */
export function loginShellPath(env: NodeJS.ProcessEnv = process.env, timeoutMs = 4000): Promise<string[]> {
  const fallback = (env.PATH ?? "").split(delimiter).filter(Boolean);
  if (process.platform !== "darwin" || env.AXE_DESKTOP_SHELL_PATH === "0") return Promise.resolve(fallback);
  return loginShellVar("PATH", env, timeoutMs).then((path) => (path ? path.split(delimiter).filter(Boolean) : fallback));
}

/** What the login shell sets `name` to on macOS (undefined elsewhere, when it is unset and when the shell does not answer). */
export const loginShellVar = async (name: "PATH" | "DO_NOT_TRACK", env?: NodeJS.ProcessEnv, timeoutMs?: number): Promise<string | undefined> => (await loginShellAnswer(name, env, timeoutMs)) || undefined;

/** The same, with "" for a variable that is not set and null when the shell did not say. */
export function loginShellAnswer(name: "PATH" | "DO_NOT_TRACK", env: NodeJS.ProcessEnv = process.env, timeoutMs = 4000): Promise<string | null> {
  if (process.platform !== "darwin" || env.AXE_DESKTOP_SHELL_PATH === "0") return Promise.resolve("");
  const shell = env.SHELL && env.SHELL.startsWith("/") ? env.SHELL : "/bin/zsh";
  return new Promise((res) => {
    execFile(shell, ["-ilc", `printf '\\n${MARK}%s${MARK}\\n' "$${name}"`], { timeout: timeoutMs, env: { ...env, HOME: env.HOME ?? homedir() } }, (err, out) => {
      const m = new RegExp(`${MARK}(.*)${MARK}`).exec(String(out ?? ""));
      res(err || !m ? null : m[1]);
    });
  });
}
