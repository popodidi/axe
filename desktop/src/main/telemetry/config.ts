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

export type LogPlace = SendPlace & { enabled: boolean };
/** Where the log is, the most that may be sent of it, and where to (empty: nowhere). */
export type SendPlace = { dir: string; send: "off" | "basic" | "usage"; endpoint: string };

/** Where an installed app sends to. A development run has no destination: it sends nothing unless `[telemetry] endpoint` names one. `axe` has the same address (crates/axe-core/src/telemetry/send/allowed.rs). */
export const DESTINATION = "https://telemetry.axe-os.io";

/** Where batches go: `https`, or plain `http` to this Mac. Null: nothing is sent. */
export const destination = (p: SendPlace): string | null => (p.send === "off" ? null : address(p));

/** Where a problem report a person sends goes: that is their own doing, whatever `[telemetry] send` says. */
export function address(p: Pick<SendPlace, "endpoint">): string | null {
  const at = p.endpoint.trim().replace(/\/+$/, "");
  if (!URL.canParse(at)) return null;
  const u = new URL(at);
  const here = ["127.0.0.1", "[::1]", "localhost"].includes(u.hostname);
  return !u.username && !u.password && !/[?#]/.test(at) && (u.protocol === "https:" || (u.protocol === "http:" && here)) ? at : null;
}

/** `[telemetry]` of `$AXE_CONFIG` or ~/.config/axe/config.toml; `own` is where this build sends to when the file names no other place. A file that cannot be read as TOML might say `enabled = false`: nothing is recorded then. */
export async function logPlace(env: NodeJS.ProcessEnv, home: string, own = ""): Promise<LogPlace> {
  const place: LogPlace = { dir: join(home, ".local", "state", "axe", "telemetry"), enabled: true, send: "usage", endpoint: own };
  try {
    const t = parse(await readFile(env.AXE_CONFIG || join(home, ".config", "axe", "config.toml"), "utf8")).telemetry;
    if (t === undefined) return place;
    if (typeof t !== "object" || Array.isArray(t) || t instanceof Date) return { ...place, enabled: false };
    if (typeof t.dir === "string" && t.dir.trim()) place.dir = t.dir.startsWith("~/") ? join(home, t.dir.slice(2)) : t.dir;
    if (typeof t.endpoint === "string" && t.endpoint.trim()) place.endpoint = t.endpoint;
    // Anything but a level it knows sends nothing.
    if (t.send !== undefined) place.send = t.send === "basic" || t.send === "usage" ? t.send : "off";
    return { ...place, enabled: t.enabled === undefined || t.enabled === true };
  } catch (e) {
    return { ...place, enabled: (e as NodeJS.ErrnoException).code === "ENOENT" };
  }
}
