/**
 * The local server part, until Desktop supervises its own daemons (PR 4:
 * `DaemonSupervisor` and launchctl). A remote server is never touched. A
 * local profile attaches to whatever already answers `GET /healthz` on its
 * listen address (an `axe server` or `axe mono` the user runs) and never
 * stops it; with nothing there it reports `stopped`, and the client shows
 * the server as unreachable with how to start one.
 */
import type { PartStatus } from "../../shared/profiles";
import type { ServerPart } from "../profile/parts";
import type { Profile } from "../profile/profile-store";

export async function healthy(fetch: typeof globalThis.fetch, url: string, timeoutMs = 1500): Promise<boolean> {
  try {
    const res = await fetch(`${url}/healthz`, { signal: AbortSignal.timeout(timeoutMs) });
    return res.ok;
  } catch {
    return false;
  }
}

export class AttachServerController implements ServerPart {
  constructor(private readonly fetch: typeof globalThis.fetch) {}

  async start(p: Profile): Promise<PartStatus> {
    if (p.server.mode === "remote") return "remote";
    return (await healthy(this.fetch, `http://${p.server.listen}`)) ? "external" : "stopped";
  }

  async stop() {
    // Attached servers are external: never stopped.
  }
}
