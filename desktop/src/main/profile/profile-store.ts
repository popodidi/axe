/**
 * ProfileStore: every saved profile, which one is active and the encrypted
 * keys, in one `profiles.json` (mode 0600,
 * written atomically: temp file, then rename). Keys are stored as
 * `safeStorage` ciphertext under a `tokenRef`; `secret()` decrypts one, in
 * Main only, and `views()` (what crosses IPC) carries only `hasKey`.
 *
 * Creating a profile allocates its directories under `root/<id>/`:
 * `server/` for a local server, `node/` for a local node (mode 0700).
 * Deleting a profile drops its keys but leaves those directories (a local
 * server's database lives there).
 *
 * A local node that enrolled with its own key keeps its `enrollment`: the
 * name the server gave it, its public key, and its identity (the Ed25519
 * private key and the node's reconnect epoch, `node-identity.json` as
 * `axe node join` writes it) sealed like the other keys. It stays when the
 * node is turned off (drained and kept enrolled) and goes only when the
 * node is removed on the server (`dropEnrollment`) or the profile is
 * deleted.
 *
 * `file: null` keeps everything in memory (the `AXE_SERVER` development
 * profile).
 *
 * App settings live in `settings.json` (src/main/settings.ts); an `app`
 * object left here by an earlier build is kept as it was and read once to
 * seed that file (`legacyApp`).
 */
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  DEFAULT_LISTEN,
  PROFILE_ID,
  type ClientSettings,
  type NodeEnrollment,
  type NewProfile,
  type ProfilePatch,
  type ProfileView,
} from "../../shared/profiles";
import type { SecretBox } from "./secrets";

/** The stored profile (§3.6). `tokenRef`s name ciphertexts in `secrets`. */
export interface Profile {
  id: string;
  name: string;
  server:
    | { mode: "local"; dir: string; listen: string; auth: boolean; tokenRef?: string }
    | { mode: "remote"; url: string; tokenRef?: string };
  node:
    | { enabled: false; dir?: string; tokenRef?: string; enrollment?: Enrollment }
    | { enabled: true; dir: string; tokenRef?: string; enrollment?: Enrollment };
  /** `rcClientId`: this profile's remote-control client id (random, made
   * on first use, never shown to the renderer). */
  client: { lastChatId?: string; rcClientId?: string } & ClientSettings;
}

/** A node enrolled with its own key: what the server knows it as, and
 * its identity file's content under `identityRef` (sealed). `epoch`: the
 * reconnect epoch its identity file held when the node last started (a
 * restored file starts above it, never below what the server holds). */
export type Enrollment = NodeEnrollment & { identityRef: string; epoch: number };

type File = {
  version: 1;
  active: string | null;
  profiles: Profile[];
  secrets: Record<string, string>;
  /** App settings from before settings.json, kept untouched. */
  app?: unknown;
};

export const FILE_MODE = 0o600;
const VERSION = 1;

export class ProfileStoreError extends Error {}

const empty = (): File => ({ version: VERSION, active: null, profiles: [], secrets: {} });

function slug(name: string) {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "profile"
  );
}

export type StoreOptions = {
  /** `profiles.json`, or null for memory only. */
  file: string | null;
  /** Where profile directories are allocated (`<root>/<id>/{server,node}`). */
  root: string;
  box: SecretBox;
  /** A random suffix for ids and token refs (tests pin it). */
  random?: () => string;
};

export class ProfileStore {
  private data: File;
  private readonly random: () => string;

  constructor(private readonly opts: StoreOptions) {
    this.random = opts.random ?? (() => randomBytes(4).toString("hex"));
    this.data = this.load();
  }

  get file() {
    return this.opts.file;
  }

  private load(): File {
    const f = this.opts.file;
    if (!f || !existsSync(f)) return empty();
    // An existing file readable by others is tightened before it is read.
    if ((statSync(f).mode & 0o077) !== 0) chmodSync(f, FILE_MODE);
    try {
      const v = JSON.parse(readFileSync(f, "utf8")) as Partial<File>;
      if (v.version !== VERSION || !Array.isArray(v.profiles)) throw new Error("unknown shape");
      const profiles = v.profiles.filter((p): p is Profile => !!p && typeof p.id === "string" && PROFILE_ID.test(p.id) && !!p.server && !!p.node);
      return {
        version: VERSION,
        active: typeof v.active === "string" && profiles.some((p) => p.id === v.active) ? v.active : null,
        profiles: profiles.map((p) => ({ ...p, client: p.client ?? {} })),
        secrets: v.secrets && typeof v.secrets === "object" ? { ...v.secrets } : {},
        ...(v.app !== undefined ? { app: v.app } : {}),
      };
    } catch {
      // Unreadable: kept aside for a human, never overwritten in place.
      renameSync(f, `${f}.unreadable-${Date.now()}`);
      return empty();
    }
  }

  private save(next: File) {
    const f = this.opts.file;
    if (f) {
      mkdirSync(dirname(f), { recursive: true, mode: 0o700 });
      const tmp = `${f}.tmp`;
      writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n", { mode: FILE_MODE });
      // A leftover temp file keeps its old mode: set it before the rename.
      chmodSync(tmp, FILE_MODE);
      renameSync(tmp, f);
    }
    this.data = next;
  }

  /** A copy to change and save: a failed write leaves the store as it was. */
  private draft(): File {
    return structuredClone(this.data);
  }

  list(): Profile[] {
    return structuredClone(this.data.profiles);
  }

  get(id: string): Profile | undefined {
    const p = this.data.profiles.find((x) => x.id === id);
    return p && structuredClone(p);
  }

  get activeId(): string | null {
    return this.data.active;
  }

  setActive(id: string | null) {
    if (id !== null && !this.get(id)) throw new ProfileStoreError(`no profile ${id}`);
    if (this.data.active === id) return;
    const d = this.draft();
    d.active = id;
    this.save(d);
  }

  /** The app settings an earlier build kept here, if any (settings.ts seeds from it). */
  get legacyApp(): unknown {
    return structuredClone(this.data.app);
  }

  keyStore() {
    return this.opts.box.kind();
  }

  async canStoreKey() {
    return this.opts.box.available ? this.opts.box.available() : this.keyStore() !== "unavailable";
  }

  /** A stored key, decrypted. Main only: never send it over IPC. */
  async secret(ref: string | undefined): Promise<string | undefined> {
    if (!ref) return undefined;
    const c = this.data.secrets[ref];
    if (c === undefined) throw new ProfileStoreError("Missing saved credential");
    const value = await this.opts.box.decrypt(c);
    if (this.data.secrets[ref] !== c) throw new ProfileStoreError("Saved credential changed during access");
    return value;
  }

  private seal(d: File, cipher: string, old?: string): string {
    if (old) delete d.secrets[old];
    const ref = `key-${this.random()}${this.random()}`;
    d.secrets[ref] = cipher;
    return ref;
  }

  private dir(id: string, part: "server" | "node") {
    const dir = join(this.opts.root, id, part);
    if (this.opts.file) mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  async create(input: NewProfile): Promise<Profile> {
    // Do all asynchronous work before drafting so concurrent changes survive.
    const apiKey = input.server.mode === "remote" && input.server.apiKey ? await this.opts.box.encrypt(input.server.apiKey) : undefined;
    const nodeKey = input.node.enabled && input.node.nodeKey ? await this.opts.box.encrypt(input.node.nodeKey) : undefined;
    const d = this.draft();
    const name = input.name ?? (input.server.mode === "local" ? "This Mac" : new URL(input.server.url).host);
    let id = slug(name);
    if (d.profiles.some((p) => p.id === id)) id = `${id.slice(0, 54)}-${this.random()}`;
    const server: Profile["server"] =
      input.server.mode === "local"
        ? { mode: "local", dir: join(this.opts.root, id, "server"), listen: input.server.listen ?? DEFAULT_LISTEN, auth: false }
        : { mode: "remote", url: input.server.url, tokenRef: apiKey ? this.seal(d, apiKey) : undefined };
    const node: Profile["node"] = input.node.enabled
      ? { enabled: true, dir: join(this.opts.root, id, "node"), tokenRef: nodeKey ? this.seal(d, nodeKey) : undefined }
      : { enabled: false };
    const p: Profile = { id, name, server, node, client: {} };
    if (server.mode === "local") this.dir(id, "server");
    if (node.enabled) this.dir(id, "node");
    d.profiles.push(p);
    this.save(d);
    return structuredClone(p);
  }

  async update(id: string, patch: ProfilePatch): Promise<Profile> {
    const original = this.get(id);
    const apiKey = patch.apiKey !== undefined ? await this.opts.box.encrypt(patch.apiKey) : undefined;
    const nodeKey = patch.nodeKey !== undefined ? await this.opts.box.encrypt(patch.nodeKey) : undefined;
    const d = this.draft();
    const p = d.profiles.find((x) => x.id === id);
    if (!p) throw new ProfileStoreError(`no profile ${id}`);
    // The IPC origin check ran before Keychain consent. Refuse a stale key
    // if another edit changed the destination while the prompt was open.
    if ((apiKey !== undefined || nodeKey !== undefined) && (!original || serverUrlOf(original) !== serverUrlOf(p)))
      throw new ProfileStoreError("Server changed during Keychain access. Retry the edit.");
    if (patch.name !== undefined) p.name = patch.name;
    if (p.server.mode === "remote") {
      if (patch.listen !== undefined) throw new ProfileStoreError("a remote server has no listen address");
      if (patch.url !== undefined) p.server.url = patch.url;
      if (apiKey !== undefined) p.server.tokenRef = this.seal(d, apiKey, p.server.tokenRef);
    } else {
      if (patch.url !== undefined) throw new ProfileStoreError("a local server has no URL; set its listen address");
      if (patch.listen !== undefined) p.server.listen = patch.listen;
      if (apiKey !== undefined) {
        p.server.tokenRef = this.seal(d, apiKey, p.server.tokenRef);
        p.server.auth = true;
      }
    }
    if (patch.nodeEnabled === true && !p.node.enabled) p.node = { enabled: true, dir: this.dir(id, "node"), tokenRef: p.node.tokenRef, enrollment: p.node.enrollment };
    if (patch.nodeEnabled === false && p.node.enabled) p.node = { enabled: false, dir: p.node.dir, tokenRef: p.node.tokenRef, enrollment: p.node.enrollment };
    if (!p.node.enrollment) delete p.node.enrollment;
    if (nodeKey !== undefined) p.node.tokenRef = this.seal(d, nodeKey, p.node.tokenRef);
    if (patch.companionSide !== undefined) p.client.companionSide = patch.companionSide;
    if (patch.sideWidth !== undefined) p.client.sideWidth = patch.sideWidth;
    if (patch.railWidth !== undefined) p.client.railWidth = patch.railWidth;
    this.save(d);
    return structuredClone(p);
  }

  /** Profile `id`'s remote-control client id: made once, then kept, so a
   * reconnect replaces its own registration on the server. */
  rcClientId(id: string): string {
    const d = this.draft();
    const p = d.profiles.find((x) => x.id === id);
    if (!p) throw new ProfileStoreError(`no profile ${id}`);
    if (p.client.rcClientId) return p.client.rcClientId;
    p.client.rcClientId = randomBytes(12).toString("hex");
    this.save(d);
    return p.client.rcClientId;
  }

  /** Removes a profile and its keys (its directories stay). */
  remove(id: string) {
    const d = this.draft();
    const p = d.profiles.find((x) => x.id === id);
    if (!p) throw new ProfileStoreError(`no profile ${id}`);
    for (const ref of [p.server.tokenRef, p.node.tokenRef, p.node.enrollment?.identityRef]) if (ref) delete d.secrets[ref];
    d.profiles = d.profiles.filter((x) => x.id !== id);
    if (d.active === id) d.active = null;
    this.save(d);
  }

  /** Records the node's enrollment: `identity` (the identity file, with
   * its private key) is sealed; a previous one is replaced. */
  async enroll(id: string, e: NodeEnrollment & { identity: string; epoch: number }): Promise<Profile> {
    const identity = await this.opts.box.encrypt(e.identity);
    const d = this.draft();
    const p = d.profiles.find((x) => x.id === id);
    if (!p) throw new ProfileStoreError(`no profile ${id}`);
    if (p.server.mode !== "remote" || p.server.url !== e.server) throw new ProfileStoreError("Enrollment server changed during Keychain access");
    const identityRef = this.seal(d, identity, p.node.enrollment?.identityRef);
    p.node.enrollment = { name: e.name, requested: e.requested, pubkey: e.pubkey, server: e.server, identityRef, epoch: e.epoch };
    this.save(d);
    return structuredClone(p);
  }

  /** The highest reconnect epoch seen in the node's identity file. */
  setEpoch(id: string, epoch: number) {
    const p = this.data.profiles.find((x) => x.id === id);
    if (!p?.node.enrollment || epoch <= p.node.enrollment.epoch) return;
    const d = this.draft();
    d.profiles.find((x) => x.id === id)!.node.enrollment!.epoch = epoch;
    this.save(d);
  }

  /** Forgets the node's enrollment and its sealed identity (removed on the server). */
  dropEnrollment(id: string) {
    const d = this.draft();
    const p = d.profiles.find((x) => x.id === id);
    if (!p?.node.enrollment) return;
    delete d.secrets[p.node.enrollment.identityRef];
    delete p.node.enrollment;
    this.save(d);
  }

  /** The redacted profiles, for IPC: no keys, no ciphertext, no refs. */
  views(): ProfileView[] {
    return this.data.profiles.map((p) => view(p, (ref) => !!ref && ref in this.data.secrets));
  }
}

export function view(p: Profile, has: (ref: string | undefined) => boolean): ProfileView {
  return {
    id: p.id,
    name: p.name,
    server:
      p.server.mode === "local"
        ? { mode: "local", dir: p.server.dir, listen: p.server.listen, auth: p.server.auth, hasKey: has(p.server.tokenRef) }
        : { mode: "remote", url: p.server.url, hasKey: has(p.server.tokenRef) },
    node: {
      ...(p.node.enabled ? { enabled: true, dir: p.node.dir, hasKey: has(p.node.tokenRef) } : { enabled: false }),
      ...(p.node.enrollment ? { enrollment: enrollmentView(p.node.enrollment) } : {}),
    } as ProfileView["node"],
    client: clientView(p.client),
  };
}

/** The client settings the renderer reads (unknown keys from older builds dropped). */
function clientView(c: Profile["client"]): ClientSettings {
  const v: ClientSettings = {};
  if (c.companionSide === "left" || c.companionSide === "right") v.companionSide = c.companionSide;
  if (typeof c.sideWidth === "number") v.sideWidth = c.sideWidth;
  if (typeof c.railWidth === "number") v.railWidth = c.railWidth;
  return v;
}

const enrollmentView = (e: Enrollment): NodeEnrollment => ({ name: e.name, requested: e.requested, pubkey: e.pubkey, server: e.server });

/** The URL the client reaches a profile's server at. */
export function serverUrlOf(p: Profile): string {
  return p.server.mode === "remote" ? p.server.url : `http://${p.server.listen}`;
}
