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
  /** How it stands now, without changing anything. */
  status(p: Profile): Promise<PartStatus>;
  /** A daemon Desktop runs for this profile is an older `axe` than the
   * bundled one (Desktop was upgraded under it). */
  stale(p: Profile): Promise<boolean>;
}

/** How a node with active runs stops: `drain` lets them finish first,
 * `force` stops them now. */
export type StopHow = "drain" | "force";

export interface NodePart {
  /** Starts the profile's local node against its server, with the node key
   * (decrypted in Main for the node's own 0600 token file). */
  start(p: Profile, server: { url: string; nodeKey?: string }): Promise<PartStatus>;
  /** Stops it; with active runs, `how` says whether they finish first. A
   * drain that does not end in time throws and leaves it draining. */
  stop(p: Profile, how?: StopHow): Promise<void>;
  status(p: Profile): Promise<PartStatus>;
  stale(p: Profile): Promise<boolean>;
  /** Task and bot runs the profile's node has in flight now. */
  activeRuns(p: Profile): Promise<number>;
  /** Why the profile's node failed (its exit status and last error), while
   * it stands failed. */
  failure?(p: Profile): Promise<string | undefined>;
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
