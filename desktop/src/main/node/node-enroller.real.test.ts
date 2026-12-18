/**
 * NodeEnroller against a real `axe server` and `axe node` (opt in:
 * `AXE_DESKTOP_TEST_AXE=<path to a built axe>`; CI's desktop job has no
 * Rust build). Two profiles on one Mac host name: the second enrolls as
 * `<host>-2`; its node runs on the identity alone (no key file), survives a
 * lost identity file (put back above the server's epoch), and is removed
 * on the server only when asked.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { fakeBox } from "../../test/fake-box";
import { ProfileStore } from "../profile/profile-store";
import { nodeConfig } from "./node-controller";
import { identityFile, NodeEnroller, RESTORE_MARGIN } from "./node-enroller";

const AXE = process.env.AXE_DESKTOP_TEST_AXE;
const PORT = 18000 + Math.floor(Math.random() * 1000);
const URL_ = `http://127.0.0.1:${PORT}`;

const kids: ChildProcess[] = [];
afterAll(() => {
  for (const k of kids) k.kill("SIGKILL");
});

async function until<T>(what: string, f: () => Promise<T | undefined>, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f().catch(() => undefined);
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

type NodeRow = { name: string; state: string; connected: boolean; pubkey?: string };
const nodes = async () => (await (await fetch(`${URL_}/api/nodes`)).json()) as NodeRow[];

describe.skipIf(!AXE)("NodeEnroller with a real axe", () => {
  it("enrolls as <host>-2, runs by its own key, and is removed only when asked", { timeout: 120_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "axe-enroll-real-"));
    const home = join(dir, "home");
    mkdirSync(home);
    const env = { HOME: home, PATH: "/usr/bin:/bin" };
    const server = spawn(AXE!, ["server", "--listen", `127.0.0.1:${PORT}`, "--no-auth"], {
      env: { ...env, AXE_CONFIG: join(dir, "server.toml"), AXE_DB: join(dir, "axe.db") },
      stdio: "ignore",
    });
    kids.push(server);
    await until("server", async () => ((await fetch(`${URL_}/healthz`)).ok ? true : undefined));

    const store = new ProfileStore({ file: join(dir, "profiles.json"), root: join(dir, "profiles"), box: fakeBox() });
    const enroller = new NodeEnroller({ store, axe: AXE!, env: async () => env, fetch: (u, i) => fetch(u, i), hostName: () => "macbook-pro" });
    const make = (name: string) => store.create({ name, server: { mode: "remote", url: URL_, apiKey: "axe_k_unused_with_no_auth" }, node: { enabled: true } });
    const first = await enroller.prepare(await make("Old Mac"));
    expect(first.node.enrollment!.name).toBe("macbook-pro");
    const p = await enroller.prepare(await make("Cloud"));
    const e = p.node.enrollment!;
    expect(e).toMatchObject({ name: "macbook-pro-2", requested: "macbook-pro", server: URL_ });
    expect((await nodes()).find((n) => n.name === "macbook-pro-2")?.pubkey).toBe(e.pubkey);

    // The node as NodeController starts it: its identity, no key file.
    const dirN = p.node.dir!;
    for (const d of ["log", "runtimes", "cli", "worktrees"]) mkdirSync(join(dirN, d), { recursive: true });
    writeFileSync(join(dirN, "config.toml"), nodeConfig(dirN));
    const run = () => {
      const n = spawn(AXE!, ["node"], {
        cwd: dirN,
        env: { ...env, AXE_CONFIG: join(dirN, "config.toml"), AXE_SERVER: URL_, AXE_NODE_IDENTITY: identityFile(dirN), AXE_TOKEN_FILE: join(dirN, "token"), AXE_ADMISSION_HOLD: join(dirN, "admission-hold.json") },
        stdio: "ignore",
      });
      kids.push(n);
      return n;
    };
    const connected = (want: boolean) =>
      until(`macbook-pro-2 connected=${want}`, async () => ((await nodes()).find((n) => n.name === "macbook-pro-2")?.connected === want ? true : undefined));
    const stop = async (n: ChildProcess) => {
      n.kill("SIGTERM");
      await new Promise((r) => n.once("exit", r));
      await connected(false);
    };
    let n = run();
    await connected(true);
    await stop(n);

    // The next start records the node's epoch; a lost file comes back above it.
    await enroller.prepare(store.get(p.id)!);
    const epoch = store.get(p.id)!.node.enrollment!.epoch;
    expect(epoch).toBeGreaterThanOrEqual(1);
    rmSync(identityFile(dirN));
    await enroller.prepare(store.get(p.id)!);
    expect((JSON.parse(readFileSync(identityFile(dirN), "utf8")) as { epoch: number }).epoch).toBe(epoch + RESTORE_MARGIN);
    n = run();
    await connected(true);
    await stop(n);

    // Removed on the server: its name is never given out again.
    await enroller.remove(store.get(p.id)!);
    expect(store.get(p.id)!.node.enrollment).toBeUndefined();
    const again = await enroller.prepare(store.get(p.id)!);
    expect(again.node.enrollment!.name).toBe("macbook-pro-3");
    server.kill("SIGTERM");
  });
});
