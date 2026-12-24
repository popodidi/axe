/**
 * Asks our own host which version is newest, before GitHub is asked for the
 * files (`update-service.ts`). We count these requests as totals for a day;
 * `telemetry/README.md` says so. A request has the version, the channel and
 * the system, and nothing else: no id, no cookie, the same whatever the
 * telemetry switches say.
 *
 *     GET <host>/v1/updates?version=0.18.0&channel=release&os=macos&arch=arm64
 *     {"latest": "0.18.1", "update": true}
 *
 * Only a version of the app's own channel counts as an answer. Anything else
 * is none, and GitHub is asked as if there were no such host.
 */
import { parseSemver } from "../../shared/semver";

/** Short: a check waits for it. */
export const ANSWER_MS = 3000;
/** The longest we keep away when the host asks us to. */
const MAX_WAIT_MS = 24 * 60 * 60_000;

export type UpdateHost = { to: string; install: { version: string; channel: string; os: string; arch: string } };

/** The version a reply names, if it is one the channel could have. */
export function latestOf(body: string, channel: string): string | null {
  let latest: unknown;
  try {
    latest = (JSON.parse(body) as { latest?: unknown } | null)?.latest;
  } catch {
    return null;
  }
  if (typeof latest !== "string" || latest.length > 64) return null;
  const pre = parseSemver(latest)?.pre;
  if (!pre) return null;
  return (channel === "edge" ? pre[0] === "edge" && typeof pre[1] === "number" : pre.length === 0) ? latest : null;
}

export class NewestVersion {
  private notBefore = 0;

  constructor(private readonly o: { host: () => Promise<UpdateHost | null>; now: () => number; answerMs?: number }) {}

  async ask(): Promise<string | null> {
    const host = await this.o.host();
    const now = this.o.now();
    if (!host || (now < this.notBefore && this.notBefore - now <= MAX_WAIT_MS)) return null;
    // A build without a host loads nothing for it.
    const { exchange } = await import("../telemetry/send/carrier");
    const r = await exchange(`${host.to}/v1/updates?${new URLSearchParams(host.install)}`, { totalMs: this.o.answerMs ?? ANSWER_MS });
    if ("why" in r) return null;
    if (r.status === 429 || r.status === 503) {
      const seconds = /^\d+$/.test(r.retryAfter ?? "") ? Number(r.retryAfter) : 0;
      this.notBefore = now + Math.min(seconds * 1000, MAX_WAIT_MS);
    }
    return r.status === 200 ? latestOf(r.body.toString("utf8"), host.install.channel) : null;
  }
}
