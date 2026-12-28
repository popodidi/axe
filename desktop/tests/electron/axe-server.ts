/**
 * A real local axe for the Electron check: `axe mono` (server and node) on
 * a free loopback port in a scratch HOME, with nothing inherited from the
 * caller's axe (env cleared). Loopback means no sign-in, so the test can
 * also speak as a bot over HTTP (`actor`), the way an open server allows.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, openSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export function axeBinary(): string {
  const candidates = [process.env.AXE_BIN, resolve(import.meta.dirname, "../../../target/debug/axe"), resolve(import.meta.dirname, "../../../target/release/axe")];
  const found = candidates.find((p) => p && existsSync(p));
  if (!found) throw new Error("No axe binary: build it (cargo build -p axe-os) or set AXE_BIN");
  return found;
}

const freePort = () =>
  new Promise<number>((res, rej) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => res(port));
    });
    s.on("error", rej);
  });

export class LocalAxe {
  proc!: ChildProcess;
  url = "";
  dir = mkdtempSync(join(tmpdir(), "axe-desktop-e2e-"));
  private env: Record<string, string> = {};

  async start() {
    const port = await freePort();
    this.url = `http://127.0.0.1:${port}`;
    const home = join(this.dir, "home");
    mkdirSync(home, { recursive: true });
    // A release build would be counted as an install.
    this.env = { HOME: home, PATH: "/usr/bin:/bin", TMPDIR: tmpdir(), AXE_SERVER: this.url, DO_NOT_TRACK: "1" };
    // Its log, for checks that nothing secret is logged.
    const log = openSync(join(this.dir, "mono.log"), "a");
    this.proc = spawn(axeBinary(), ["mono", "--listen", `127.0.0.1:${port}`], { env: this.env, stdio: ["ignore", log, log] });
    const deadline = Date.now() + 30_000;
    for (;;) {
      try {
        if ((await fetch(`${this.url}/healthz`)).ok) break;
      } catch {
        // Not up yet.
      }
      if (Date.now() > deadline) throw new Error("axe mono did not start");
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  cli(...args: string[]) {
    return this.cliAs({}, ...args);
  }

  /** The CLI with `env` added (`AXE_ACTOR=bot:cos`: a bot, on this open loopback server). */
  cliAs(env: Record<string, string>, ...args: string[]) {
    const r = spawnSync(axeBinary(), args, { env: { ...this.env, ...env }, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`axe ${args.join(" ")}: ${r.stderr}`);
    return r.stdout;
  }

  async api<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(this.url + path, {
      method,
      headers: { "content-type": "application/json", "x-axe-protocol": "2" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
    return (await res.json()) as T;
  }

  stop() {
    this.proc?.kill("SIGINT");
  }
}
