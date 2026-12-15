/**
 * The seams ProfileActivator drives, one per part of a profile. Only the
 * activator coordinates them (axe-desktop-app.md §3.2): `main/server` and
 * `main/node` implement theirs without importing each other, and
 * `main/client` never learns whether its server is local or remote.
 */
import type { PartStatus } from "../../shared/profiles";
import type { Profile } from "./profile-store";

export interface ServerPart {
  /** Brings the profile's server up (or attaches to it) and says how it
   * stands; throws when it cannot. A remote server is never touched. */
  start(p: Profile): Promise<PartStatus>;
  /** Stops what `start` started for this profile; an external server is
   * left running. */
  stop(p: Profile): Promise<void>;
}

export interface NodePart {
  /** Starts the profile's local node against its server, with the node key
   * (decrypted in Main for the node's own 0600 token file). */
  start(p: Profile, server: { url: string; nodeKey?: string }): Promise<PartStatus>;
  stop(p: Profile): Promise<void>;
}

export interface ClientPart {
  /** Closes the chat socket and drops anything in flight. */
  disconnect(): void;
  /** Connects to a server: the version and auth handshake, then the socket. */
  connect(cfg: { serverUrl: string; bearerToken?: string }): Promise<void>;
}

/** The stable `active/{server,node}.toml` pointers at the active profile's
 * directories (null: no active profile). */
export type Pointers = (p: Profile | null) => void;
