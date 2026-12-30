/**
 * NodeEnroller: a remote profile's local node joins its server with its own
 * Ed25519 key (decision D of store doc
 * harvis/docs/decisions/axe-multi-node-ux.md; the server side is
 * crates/axe-core/src/node_identity.rs).
 *
 * Before the node starts (`prepare`), a remote profile's node with neither
 * an enrollment nor a node key enrolls: Desktop mints a 10-minute join code
 * with the profile's API key (`POST /api/nodes/join-codes`), or takes the
 * one an `axe-desktop://connect` link brought, and runs the bundled
 * `axe node join <server> <code> --name <host name>`. The `axe` binary makes
 * the keypair and sends `POST /api/nodes/join` with this Mac's machine id
 * (the same one the node later registers with). The server never reuses a
 * name: a taken one comes back with a `-2` (`-3`, …) suffix, a new slot.
 * The private key never leaves this Mac: the identity is sealed into
 * `profiles.json` with the other keys (`safeStorage`, the macOS Keychain),
 * and the node reads its working copy, `node/node-identity.json` (0600,
 * `AXE_NODE_IDENTITY`).
 *
 * An enrolled node is never enrolled again while its server has it: each
 * start first asks the server (`GET /api/nodes/<name>`, with the profile's
 * API key) and joins again, as a new slot, only when it was removed there
 * (its key no longer works; task 4237). Each start records the file's
 * reconnect epoch, or puts the sealed identity back if its file is gone, at
 * the highest epoch Desktop saw plus [`RESTORE_MARGIN`] (launchd may have
 * restarted the node, raising its epoch, while Desktop was not looking; the
 * server takes any epoch at or above the one it holds). A joined identity
 * file left by an interrupted enrollment for this server is adopted, not
 * thrown away (that would orphan its slot). A remote profile with neither
 * an API key nor a pairing code, or a server without join codes (404), runs
 * its node as before, without an identity. The file exists only for an enrollment: it is
 * deleted once the node is removed on its server (`remove`, the "Also
 * remove" choice when the node is turned off or its profile deleted).
 */
import { execFile } from "node:child_process";
import { createPrivateKey, createPublicKey } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { CLIENT_PROTOCOL, PROTOCOL_HEADER } from "@axe-os/client-core";
import type { Profile, ProfileStore } from "../profile/profile-store";
import { writeSecret, type BaseEnv } from "../supervisor/daemon-files";

export const IDENTITY_FILE = "node-identity.json";
export const identityFile = (nodeDir: string) => join(nodeDir, IDENTITY_FILE);

/** Runs `axe node join` with its identity file at `file`. */
export type JoinRunner = (o: { axe: string; server: string; code: string; name: string; file: string; env: BaseEnv }) => Promise<void>;

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export type NodeEnrollerDeps = {
  store: ProfileStore;
  /** The bundled `axe` (null: enrolling is not possible). */
  axe: string | null;
  env: () => Promise<BaseEnv>;
  fetch: Fetch;
  join?: JoinRunner;
  /** The name to ask for (default: this Mac's host name, as `axe` reads it). */
  hostName?: () => string;
};

export class EnrollError extends Error {}

/** How far above the last seen epoch a restored identity starts. */
export const RESTORE_MARGIN = 1000;

/** The host name as crates/axe-core/src/node_identity.rs `host_name` makes
 * it: the first label, letters, digits, `-` and `_`, lower case. */
export function nodeHostName(raw = hostname()): string {
  const n = (raw.trim().split(".")[0] ?? "")
    .replace(/[^A-Za-z0-9_-]/g, "")
    .slice(0, 60)
    .toLowerCase();
  return n || "node";
}

type IdentityFile = { key: string; server?: string | null; name?: string | null; epoch?: number };

function readIdentity(file: string): IdentityFile | null {
  if (!existsSync(file)) return null;
  try {
    const v = JSON.parse(readFileSync(file, "utf8")) as IdentityFile;
    return typeof v?.key === "string" ? v : null;
  } catch {
    return null;
  }
}

/** The base64url Ed25519 public key of an identity's PKCS#8 key. */
export function publicKeyOf(pkcs8: string): string {
  const der = Buffer.from(pkcs8, "base64url");
  try {
    const jwk = createPublicKey(createPrivateKey({ key: der, format: "der", type: "pkcs8" })).export({ format: "jwk" });
    if (typeof jwk.x === "string") return jwk.x;
  } catch {
    // A v2 document Node does not parse: its public key is the last 32 bytes.
  }
  return der.subarray(der.length - 32).toString("base64url");
}

const origin = (u: string) => {
  try {
    return new URL(u).origin;
  } catch {
    return u;
  }
};

export const execJoin: JoinRunner = ({ axe, server, code, name, file, env }) =>
  new Promise((resolve, reject) => {
    execFile(
      axe,
      ["node", "join", server, code, "--name", name],
      { env: { ...env, AXE_NODE_IDENTITY: file }, timeout: 60_000 },
      (err, _stdout, stderr) => {
        if (!err) return resolve();
        const last = String(stderr).trim().split("\n").filter(Boolean).pop();
        reject(new EnrollError(last?.replace(/^(axe: )?(error: )?/i, "") || err.message));
      },
    );
  });

export class NodeEnroller {
  /** Join codes a pairing link brought, by profile (memory only: they
   * last 10 minutes). */
  private codes = new Map<string, string>();
  private readonly join: JoinRunner;

  constructor(private readonly d: NodeEnrollerDeps) {
    this.join = d.join ?? execJoin;
  }

  /** The join code to enroll profile `id`'s node with, instead of minting one. */
  offerCode(id: string, code: string) {
    this.codes.set(id, code);
  }

  /** Before the node starts: enrolls it when it has to, and puts its
   * identity file in place (or removes one that is not its own). Returns
   * the profile as it is now. Throws when it cannot enroll. */
  async prepare(p: Profile): Promise<Profile> {
    if (!p.node.enabled) return p;
    const file = identityFile(p.node.dir);
    const e = p.node.enrollment;
    if (e) {
      if (p.server.mode !== "remote" || origin(e.server) !== origin(p.server.url))
        throw new EnrollError(`it is enrolled as ${e.name} on ${new URL(e.server).host}: turn it off and remove it there first`);
      if (await this.removedOnServer(p, e.name)) {
        // Its slot is gone (removed on the server: its key no longer
        // works), so the node would only be refused: join again as a new
        // slot (task 4237).
        this.d.store.dropEnrollment(p.id);
        rmSync(file, { force: true });
        return this.enroll(this.d.store.get(p.id) ?? p, p.server.url, file);
      }
      this.materialize(p, file);
      return this.d.store.get(p.id) ?? p;
    }
    const left = readIdentity(file);
    if (p.server.mode === "remote" && !p.node.tokenRef && left?.name && left.server && origin(left.server) === origin(p.server.url) && this.d.store.keyStore() !== "unavailable") {
      // An enrollment interrupted after the server took it: keep its slot.
      const text = readFileSync(file, "utf8");
      return this.d.store.enroll(p.id, { name: left.name, requested: (this.d.hostName ?? nodeHostName)(), pubkey: publicKeyOf(left.key), server: p.server.url, identity: text, epoch: left.epoch ?? 0 });
    }
    // Only an enrollment has an identity file (a removed one's is gone).
    rmSync(file, { force: true });
    if (p.server.mode !== "remote" || p.node.tokenRef) return p;
    // No way to get a join code: the node runs as before (an open LAN server).
    if (!this.codes.has(p.id) && !p.server.tokenRef) return p;
    return this.enroll(p, p.server.url, file);
  }

  private materialize(p: Profile, file: string) {
    const e = p.node.enrollment!;
    const sealed = this.d.store.secret(e.identityRef);
    if (sealed === undefined) throw new EnrollError("its key could not be read from the Keychain");
    const want = JSON.parse(sealed) as IdentityFile;
    const have = readIdentity(file);
    if (have && have.key === want.key) {
      // The node's own file: it holds the latest epoch.
      if (typeof have.epoch === "number") this.d.store.setEpoch(p.id, have.epoch);
      return;
    }
    writeSecret(file, JSON.stringify({ ...want, epoch: Math.max(e.epoch, want.epoch ?? 0) + RESTORE_MARGIN }, null, 2));
  }

  private async enroll(p: Profile, server: string, file: string): Promise<Profile> {
    if (!this.d.axe) throw new EnrollError("this build has no bundled axe to enroll it with");
    // Its key could not be kept: joining would take a slot it never uses.
    if (this.d.store.keyStore() === "unavailable") throw new EnrollError("no secure key storage on this system to keep its key");
    const offered = this.codes.get(p.id);
    // A link's code works once (or has expired): the next try mints its own.
    this.codes.delete(p.id);
    const code = offered ?? (await this.mintCode(p, server));
    if (code === null) return p;
    const requested = (this.d.hostName ?? nodeHostName)();
    await this.join({ axe: this.d.axe, server, code, name: requested, file, env: await this.d.env() });
    const text = existsSync(file) ? readFileSync(file, "utf8") : "";
    const id = readIdentity(file);
    if (!id?.name) throw new EnrollError("axe node join wrote no identity");
    return this.d.store.enroll(p.id, { name: id.name, requested, pubkey: publicKeyOf(id.key), server, identity: text, epoch: id.epoch ?? 0 });
  }

  private async call(p: Profile, method: string, path: string, body?: unknown): Promise<{ status: number; value: unknown; error: string }> {
    if (p.server.mode !== "remote") throw new EnrollError("only a remote server enrolls nodes");
    const key = this.d.store.secret(p.server.tokenRef);
    const headers: Record<string, string> = { [PROTOCOL_HEADER]: String(CLIENT_PROTOCOL) };
    if (key) headers.authorization = `Bearer ${key}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    let res: Response;
    try {
      res = await this.d.fetch(`${p.server.url}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
    } catch {
      return { status: 0, value: null, error: `${new URL(p.server.url).host} is unreachable` };
    }
    const text = await res.text().catch(() => "");
    let value: unknown = null;
    try {
      value = text ? JSON.parse(text) : null;
    } catch {
      // Not JSON: the status says enough.
    }
    const error = (value as { error?: unknown } | null)?.error;
    return { status: res.status, value, error: typeof error === "string" ? error : `HTTP ${res.status}` };
  }

  /** Whether the server says enrolled node `name` is gone (404, or
   * `removed`). Without the profile's API key, or unreachable, it cannot
   * say: false. */
  private async removedOnServer(p: Profile, name: string): Promise<boolean> {
    if (p.server.mode !== "remote" || !p.server.tokenRef) return false;
    const r = await this.call(p, "GET", `/api/nodes/${encodeURIComponent(name)}`);
    if (r.status === 404) return (r.value as { code?: unknown } | null)?.code === "not_found";
    return r.status === 200 && (r.value as { state?: unknown } | null)?.state === "removed";
  }

  /** A join code, or null from a server without join codes (it runs as before). */
  private async mintCode(p: Profile, server: string): Promise<string | null> {
    if (p.server.mode === "remote" && !p.server.tokenRef) throw new EnrollError("enrolling it needs the server's API key (Settings → Server)");
    const r = await this.call(p, "POST", "/api/nodes/join-codes", {});
    if (r.status === 404) return null;
    const code = (r.value as { code?: unknown } | null)?.code;
    if (r.status !== 201 && r.status !== 200) throw new EnrollError(`${new URL(server).host} gave no join code: ${r.error}`);
    if (typeof code !== "string") throw new EnrollError(`${new URL(server).host} sent a malformed join code`);
    return code;
  }

  /** Forgets the identity file of a profile deleted without removing its
   * node (its slot stays on the server; the private key leaves this Mac's
   * disk with the sealed copy). */
  forget(p: Profile) {
    if (p.node.dir) rmSync(identityFile(p.node.dir), { force: true });
  }

  /** Removes the profile's enrolled node on its server (`DELETE
   * /api/nodes/<name>`: its key is revoked) and forgets its identity here.
   * Call with the node stopped. A node the server no longer has counts as
   * removed. */
  async remove(p: Profile): Promise<void> {
    const e = p.node.enrollment;
    if (!e) return;
    // Only the server it joined, with that server's key: never a node of the
    // same name elsewhere.
    if (p.server.mode !== "remote" || origin(e.server) !== origin(p.server.url))
      throw new EnrollError(`${e.name} is enrolled on ${new URL(e.server).host}, not this profile's server: remove it there (Portal → Nodes)`);
    const r = await this.call(p, "DELETE", `/api/nodes/${encodeURIComponent(e.name)}`);
    // 409 is also what it says of a node that is removed already.
    const gone = r.status === 404 || (r.status === 409 && (await this.removedOnServer(p, e.name)));
    if (r.status !== 200 && r.status !== 204 && !gone) throw new EnrollError(`${e.name} was not removed on ${new URL(e.server).host}: ${r.error}`);
    this.d.store.dropEnrollment(p.id);
    if (p.node.dir) rmSync(identityFile(p.node.dir), { force: true });
  }
}
