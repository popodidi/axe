/**
 * Whether and where this app keeps the local activity log: the same two off
 * switches as `axe server` and `axe node` (docs/user/guides/activity-log.md),
 * `[telemetry] enabled = false` in the axe config file and `DO_NOT_TRACK`.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "smol-toml";

/** Any value but empty, `0` or `false` (https://consoledonottrack.com). */
export const doNotTrack = (v: string | undefined) => !["", "0", "false"].includes((v ?? "").trim().toLowerCase());

export type LogPlace = { dir: string; enabled: boolean };

/** `[telemetry]` of `$AXE_CONFIG` or ~/.config/axe/config.toml. A file that cannot be read as TOML might say `enabled = false`: nothing is recorded then. */
export async function logPlace(env: NodeJS.ProcessEnv, home: string): Promise<LogPlace> {
  const place = { dir: join(home, ".local", "state", "axe", "telemetry"), enabled: true };
  try {
    const t = parse(await readFile(env.AXE_CONFIG || join(home, ".config", "axe", "config.toml"), "utf8")).telemetry;
    if (t === undefined) return place;
    if (typeof t !== "object" || Array.isArray(t) || t instanceof Date) return { ...place, enabled: false };
    if (typeof t.dir === "string" && t.dir.trim()) place.dir = t.dir.startsWith("~/") ? join(home, t.dir.slice(2)) : t.dir;
    return { ...place, enabled: t.enabled === undefined || t.enabled === true };
  } catch (e) {
    return { ...place, enabled: (e as NodeJS.ErrnoException).code === "ENOENT" };
  }
}
