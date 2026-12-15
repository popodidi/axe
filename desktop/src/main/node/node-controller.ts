/**
 * The local node part, until Desktop supervises its own daemons (PR 4
 * writes the node's 0600 token file in its allocated dir and runs
 * `axe node` under launchctl). Until then an enabled node is `unmanaged`:
 * its directory is allocated and its key stored, but nothing runs.
 */
import type { PartStatus } from "../../shared/profiles";
import type { NodePart } from "../profile/parts";

export class UnmanagedNodeController implements NodePart {
  async start(): Promise<PartStatus> {
    return "unmanaged";
  }

  async stop() {}
}
