/**
 * What the server and node controllers share about a daemon's files and
 * its binary: the TOML Desktop writes, written once and then left to the
 * user, the 0600 key file, and the bundled `axe`'s build string.
 */
import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** A TOML basic string. */
export const tomlStr = (v: string) => JSON.stringify(v);

/** Writes `file` only when it is missing: once written, the config is the
 * user's to edit. */
export function writeOnce(file: string, body: string) {
  if (existsSync(file)) return;
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, body, { mode: 0o600, flag: "wx" });
}

/** A key file: mode 0600, written atomically; `null` removes it. */
export function writeSecret(file: string, value: string | null) {
  if (value === null) return rmSync(file, { force: true });
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, value + "\n", { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

/** `axe --version` of a binary (its first line), or "unknown". */
export function coreVersion(axe: string): Promise<string> {
  return new Promise((res) =>
    execFile(axe, ["--version"], { timeout: 10_000 }, (err, out) => res(err ? "unknown" : String(out).split("\n")[0].trim() || "unknown")),
  );
}

/** The environment both daemons get: launchd passes on nothing else. */
export type BaseEnv = { HOME: string; PATH: string };

export type Clock = { now: () => number; wait: (ms: number) => Promise<void> };
export const realClock: Clock = { now: Date.now, wait: (ms) => new Promise((r) => setTimeout(r, ms)) };
