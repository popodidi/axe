/**
 * A local axe with sign-in on and a node the test speaks for, so it can
 * start and finish real runs of a bot (`cos`) and call `axe` with a run's
 * own token, as the bot would.
 */
import { expect } from "@playwright/test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { NODE_PROTOCOL } from "@axe-os/client-core";
import { axeBinary } from "./axe-server";

export type BotRun = { run: number; fence: number; token: string; rcClients: unknown };

export class BotRig {
  dir = mkdtempSync(join(tmpdir(), "axe-rc-bot-e2e-"));
  url = "";
  ownerToken = "";
  /** The bot, by the name it has now. */
  bot = "cos";
  /** The test node's generation. */
  gen = "";
  private mono: ChildProcess | null = null;
  private link!: WebSocket;
  private onOffer: ((offer: { fence: number; context: string }) => void) | null = null;
  /** The context (its start) the node takes a run of. */
  private wants = "background";
  private wakeSeq = 0;

  async start() {
    const home = join(this.dir, "home");
    mkdirSync(home, { recursive: true });
    const port = await new Promise<number>((res, rej) => {
      const s = createServer();
      s.listen(0, "127.0.0.1", () => {
        const p = (s.address() as { port: number }).port;
        s.close(() => res(p));
      });
      s.on("error", rej);
    });
    this.url = `http://127.0.0.1:${port}`;
    this.mono = spawn(axeBinary(), ["mono", "--listen", `127.0.0.1:${port}`, "--auth"], {
      env: { HOME: home, PATH: "/usr/bin:/bin", TMPDIR: tmpdir(), AXE_SERVER: this.url, DO_NOT_TRACK: "1" },
      stdio: "ignore",
    });
    await expect
      .poll(
        async () => {
          try {
            return (await fetch(`${this.url}/healthz`)).ok;
          } catch {
            return false;
          }
        },
        { timeout: 30_000 },
      )
      .toBe(true);
    this.ownerToken = readFileSync(join(home, ".config", "axe", "token"), "utf8").trim();
    // A node of an old release (its level is also Axe Desktop's) waits for its upgrade: Desktop connects all the same.
    const old = await this.apiCall("POST", "/api/dispatcher/register", this.ownerToken, { id: "old-node", generation: "", protocol: 2 });
    // `MIN_NODE_PROTOCOL` (crates/axe-core/src/version.rs), which may stay below the current level.
    expect(old.json.server).toMatchObject({ min_protocol: 4 });

    // Register a dedicated test node so the local mono node never runs our fixture bot's wakes.
    const reg = await this.apiCall("POST", "/api/dispatcher/register", this.ownerToken, { id: "e2e-node", generation: "", protocol: NODE_PROTOCOL, relay_ids: true });
    expect(reg.status).toBe(200);
    this.gen = reg.json.generation as string;
    // Its link: the server pushes work there. It has no room until a test run is minted.
    this.link = new WebSocket(`${this.url.replace("http", "ws")}/api/dispatcher/connect?id=e2e-node&generation=${this.gen}`, {
      headers: { authorization: `Bearer ${this.ownerToken}` },
    });
    this.link.on("message", (data) => {
      const q = JSON.parse(String(data)) as { kind?: string; rid?: unknown; fence_token?: number; work?: { bot?: string; context?: string } };
      const take = q.kind === "dispatch_bot" && q.work?.bot === this.bot && q.work.context?.startsWith(this.wants) ? this.onOffer : null;
      const answer = take ? { status: "accepted" } : q.kind?.startsWith("dispatch_") ? { status: "busy" } : { ok: true };
      this.link.send(JSON.stringify({ ...answer, ...(q.rid === undefined ? {} : { rid: q.rid }) }));
      if (take) {
        this.onOffer = null;
        take({ fence: q.fence_token as number, context: q.work!.context! });
      }
    });
    await new Promise<void>((ok, fail) => this.link.once("open", ok).once("error", fail));
    this.room(0);
    const addBot = this.cliWith(this.ownerToken, null, "bot", "add", "cos", "--node", "e2e-node");
    expect(addBot.ok, addBot.err).toBe(true);
  }

  private room(bots: number) {
    this.link.send(JSON.stringify({ kind: "node_telemetry", telemetry: { tasks_free: 0, bots_free: bots, tasks: false, bots: bots > 0 } }));
  }

  apiCall = async (method: string, path: string, token: string, body?: unknown) => {
    const res = await fetch(`${this.url}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "x-axe-protocol": "2",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { status: res.status, json };
  };

  apiBlob = async (sha256: string) => new Uint8Array(await (await fetch(`${this.url}/api/blobs/${sha256}`, { headers: { authorization: `Bearer ${this.ownerToken}` } })).arrayBuffer());

  private env(token: string, actor: string | null): Record<string, string> {
    return { HOME: join(this.dir, "home"), PATH: "/usr/bin:/bin", AXE_SERVER: this.url, AXE_TOKEN: token, AXE_RETRY_SECS: "0", ...(actor ? { AXE_ACTOR: actor } : {}) };
  }

  cliWith = (token: string, actor: string | null, ...args: string[]) => {
    const r = spawnSync(axeBinary(), args, { env: this.env(token, actor), encoding: "utf8" });
    return { ok: r.status === 0, out: r.stdout, err: r.stderr };
  };

  spawnCliWith = (token: string, actor: string | null, ...args: string[]) => {
    const child = spawn(axeBinary(), args, { env: this.env(token, actor) });
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d: string) => (out += d));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d: string) => (err += d));
    const done = new Promise<{ ok: boolean; out: string; err: string }>((res) => child.on("close", (code) => res({ ok: code === 0, out, err })));
    return { child, done };
  };

  private node(op: string, id: string, body: Record<string, unknown>) {
    return this.apiCall("POST", "/api/dispatcher/operation", this.ownerToken, { op, operation_id: id, dispatcher: "e2e-node", generation: this.gen, body });
  }

  /** Wakes `cos` and claims the run, as the node would. */
  mintBotRun = async (opId: string): Promise<BotRun> => {
    this.wakeSeq += 1;
    const at = `2020-01-01T00:00:${String(this.wakeSeq).padStart(2, "0")}Z`;
    expect(this.cliWith(this.ownerToken, null, "bot", "wake", "cos", "--at", at, "--note", opId).ok).toBe(true);
    return this.claim(opId, "background");
  };

  /** Claims the run a chat message woke `cos` for; its chat too. */
  chatRun = async (opId: string): Promise<BotRun & { chat: string }> => {
    const run = await this.claim(opId, "axe_chat:");
    return { ...run, chat: run.context.slice("axe_chat:".length) };
  };

  private async claim(opId: string, wants: string): Promise<BotRun & { context: string }> {
    this.wants = wants;
    const offered = new Promise<{ fence: number; context: string }>((ok) => (this.onOffer = ok));
    this.room(1);
    const { fence, context } = await offered;
    this.room(0);
    const claim = await this.node("bot_claim", opId, { bot: this.bot, context, claim: opId, fence });
    expect(claim.status).toBe(200);
    const run = claim.json.run as number;
    const tok = await this.node("run_token", `${opId}-tok`, { run, fence });
    expect(tok.status).toBe(200);
    return { run, fence, token: tok.json.token as string, rcClients: claim.json.rc_clients, context };
  }

  /** Ends a run, as the node reports it. */
  finish = async (r: BotRun) => {
    const fin = await this.node("bot_finish", `fin-${r.run}`, { run: r.run, code: 0, reason: "exit", fence: r.fence });
    expect(fin.status).toBe(200);
  };

  stop() {
    this.link?.close();
    this.mono?.kill("SIGINT");
  }
}
