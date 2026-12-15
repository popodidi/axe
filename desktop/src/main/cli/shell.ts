/**
 * The user's shell as the CLI installer needs it.
 *
 * - `loginShellPath`: an app opened from Finder gets launchd's short PATH
 *   (`/usr/bin:/bin:/usr/sbin:/sbin`), not the one a terminal has, so the
 *   PATH comes from the user's login shell (`$SHELL -ilc`, bounded by a
 *   timeout; the process PATH when that fails).
 * - `shellEnv`: the "Copy shell env" lines that point a terminal's `axe` at
 *   a profile (`AXE_SERVER`, and `AXE_CONFIG` / `AXE_TOKEN_FILE` when the
 *   profile has its own directory, and a local server's token file).
 *   Paths only: a key that
 *   lives in the Keychain is never written out.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Profile } from "../profile/profile-store";
import { serverUrlOf } from "../profile/profile-store";

const MARK = "__AXE_DESKTOP_PATH__=";

export type Exec = (file: string, args: string[], opts: { timeout: number; env: NodeJS.ProcessEnv }) => Promise<string>;

const run: Exec = (file, args, opts) =>
  new Promise((ok, fail) => {
    execFile(file, args, { ...opts, encoding: "utf8", maxBuffer: 1 << 20 }, (err, stdout) => (err ? fail(err) : ok(stdout)));
  });

export async function loginShellPath(env: NodeJS.ProcessEnv = process.env, exec: Exec = run): Promise<string> {
  const shell = env.SHELL && env.SHELL.startsWith("/") ? env.SHELL : "/bin/zsh";
  try {
    // Interactive login (-il) reads the files a terminal reads (.zprofile,
    // .zshrc, .bash_profile); the marker skips anything they print.
    const out = await exec(shell, ["-ilc", `printf '\\n${MARK}%s\\n' "$PATH"`], { timeout: 5000, env: { ...env, TERM: "dumb" } });
    const line = out.split("\n").find((l) => l.startsWith(MARK));
    const path = line?.slice(MARK.length).trim();
    if (path) return path;
  } catch {
    // Falls back to the process's PATH.
  }
  return env.PATH ?? "";
}

/** Caches the login shell's PATH; `fresh` asks the shell again. */
export function cachedPath(get: () => Promise<string> = () => loginShellPath()) {
  let cur: Promise<string> | null = null;
  return (fresh: boolean) => {
    if (fresh || !cur) cur = get();
    return cur;
  };
}

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export function shellEnv(p: Profile): string {
  const lines = [`# Axe Desktop profile: ${p.name.replace(/[\r\n]/g, " ")}`, `export AXE_SERVER=${shq(serverUrlOf(p))}`];
  const dir = p.server.mode === "local" ? p.server.dir : p.node.enabled ? p.node.dir : undefined;
  if (dir && existsSync(dir)) lines.push(`export AXE_CONFIG=${shq(join(dir, "config.toml"))}`);
  // A local server's owner token; a node's key is no CLI key.
  const token = p.server.mode === "local" ? join(p.server.dir, "token") : undefined;
  if (token && existsSync(token)) lines.push(`export AXE_TOKEN_FILE=${shq(token)}`);
  else if (p.server.mode === "remote" && p.server.tokenRef)
    lines.push("# The API key stays in the Keychain: save one (axe token create) to a 0600 file and export AXE_TOKEN_FILE=<that file>");
  return lines.join("\n") + "\n";
}
