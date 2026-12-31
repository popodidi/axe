/**
 * Desktop's connection and data layer beside the models: the real
 * `ClientBridge` and the real `AxeDataHub`, wired as in `main/index.ts`,
 * against two servers that are the Chat, Link and Retry models.
 *
 * `crates/axe-model/src/app.rs` picks every step (what the person, the
 * network, the servers and the clock do), answers every request and says
 * what the app must do and may show. This file only carries that out: it
 * holds the clock and the wires, and tells the model what the app did.
 * A sequence that fails is cut down and printed with its seed.
 *
 * AXE_MBT_CASES, AXE_MBT_SEED and AXE_MBT_REPORT as in the other suites.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { applyViewPatch, AxeDataHub, computePatch, type HubAction, type ViewSnapshot, type ViewSpec } from "@axe-os/data-hub";
import { bridgeTransport } from "../hub/bridge-transport";
import { ClientBridge, type WsLike } from "./client-bridge";
import { Model, ModelStopped } from "../../test/axe-model";

/** What it reaches is checked. When it misses something after a change, look
 * first why that no longer happens; then raise its weight in `app.rs`. */
const PINNED = 7;
const STEPS = 80;
const CASES = Number(process.env.AXE_MBT_CASES) || 400;
const SEED = Number(process.env.AXE_MBT_SEED) || PINNED;
/** What the model takes for this app's version and its page sizes. */
const VERSION = "0.19.0";
const LOG = 4;
const PAGE = 2;
/** What the app's clock says at first: long after 0, as on every machine. */
const START = Date.UTC(2030, 0, 1);

type Do = { do: string } & Record<string, never>;
type Done = Record<string, unknown>;

/** Everything that waits for a promise has run. */
const settle = () => new Promise<void>((r) => setImmediate(r));

/** One run of the app, from its start. */
class App {
  private now = 0;
  private timers = new Map<number, { at: number; fn: () => void }>();
  private numbers = 0;
  private did: Done[] = [];
  private calls = new Map<number, { reply: (r: Response) => void; fail: (e: Error) => void }>();
  private sockets = new Map<number, Record<string, ((...a: unknown[]) => void)[]>>();
  /** Sockets that were made, that nothing comes through any more, and that were closed. */
  private made = new Set<number>();
  private dead = new Set<number>();
  private over = new Set<number>();
  private views = new Map<string, { spec: ViewSpec; rev: number; view: ViewSnapshot; end: () => void }>();
  private said = new AsyncLocalStorage<number>();
  private changed = true;

  private readonly clock = {
    now: () => START + this.now,
    setTimeout: (fn: () => void, ms: number) => {
      this.timers.set(++this.numbers, { at: this.now + ms, fn });
      return this.numbers;
    },
    clearTimeout: (h: unknown) => void this.timers.delete(h as number),
  };
  private readonly bridge: ClientBridge;
  private readonly hub: AxeDataHub;

  constructor(edge: boolean) {
    this.bridge = new ClientBridge(
      { serverUrl: "" },
      {
        fetch: ((url: string, init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal }) => this.fetch(url, init)) as unknown as typeof fetch,
        openWs: (url, headers) => this.open(url, headers),
        timers: this.clock,
        clientVersion: VERSION,
        app: { kind: edge ? "edge" : "stable", version: VERSION },
      },
    );
    this.hub = new AxeDataHub({ transport: bridgeTransport(this.bridge), clock: this.clock, connected: false });
    // As in main/index.ts.
    this.bridge.onState((s) => {
      this.did.push({ did: "state", status: s.status, principal: s.principal, capabilities: s.capabilities });
      this.hub.setPrincipal(s.principal);
      this.hub.setConnected(s.status === "connected" || s.status === "reconnecting");
    });
    this.bridge.onEvent((e) => {
      if (e.type === "message") this.note("heard", e.message.id);
      if (e.type !== "notification" && e.type !== "notification_read" && e.type !== "notifications_sync") this.hub.applyEvent(e);
    });
    this.show("chats", { kind: "chats.summary" });
  }

  private note(did: string, n: number, more: Done = {}) {
    this.did.push({ did, n, at: this.now, ...more });
  }

  private fetch(url: string, init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal }) {
    const n = ++this.numbers;
    const key = init.headers.authorization?.replace("Bearer ", "");
    this.note("call", n, { url, method: init.method, key, protocol: init.headers["x-axe-protocol"], body: init.body ? JSON.parse(init.body) : null, act: this.said.getStore() ?? null });
    return new Promise<Response>((reply, fail) => {
      this.calls.set(n, { reply, fail });
      init.signal.addEventListener("abort", () => {
        if (!this.calls.delete(n)) return;
        this.note("left", n);
        fail(Object.assign(new Error("aborted"), { name: "AbortError" }));
      });
    });
  }

  private open(url: string, headers: Record<string, string>): WsLike {
    const n = ++this.numbers;
    const on: Record<string, ((...a: unknown[]) => void)[]> = {};
    this.sockets.set(n, on);
    this.note("open", n, { url, key: headers.authorization?.replace("Bearer ", ""), protocol: headers["x-axe-protocol"] });
    const shut = () => {
      if (!this.over.has(n)) this.note("shut", n);
      this.over.add(n);
    };
    return {
      on: (e: string, cb: (...a: never[]) => void) => void (on[e] ??= []).push(cb as never),
      close: shut,
      terminate: shut,
      ping: () => {
        if (!this.made.has(n)) throw new Error("not open");
        this.note("ping", n);
        // The model says when nothing comes through any more.
        if (!this.dead.has(n)) for (const cb of on.pong ?? []) cb();
      },
    } as unknown as WsLike;
  }

  private show(key: string, spec: ViewSpec) {
    // What a window gets: a patch on what it had.
    const got = this.hub.subscribe(spec, (next, rev) => {
      const v = this.views.get(key);
      if (!v) return; // still subscribing: the snapshot it returns has this
      const patched = applyViewPatch(v.view, computePatch(key, v.rev, rev, v.view, next));
      expect(patched).toEqual(next);
      this.views.set(key, { ...v, rev, view: patched });
      this.changed = true;
    });
    this.views.set(key, { spec, rev: got.rev, view: got.snapshot, end: got.unsubscribe });
    this.changed = true;
  }

  private hide(key: string) {
    this.views.get(key)?.end();
    this.views.delete(key);
    this.changed = true;
  }

  async carryOut(d: Do) {
    const v = d as Record<string, never>;
    switch (d.do) {
      case "reply": {
        const c = this.calls.get(v.call);
        this.calls.delete(v.call);
        c?.reply(new Response(v.body, { status: v.status }));
        break;
      }
      case "fail": {
        const c = this.calls.get(v.call);
        this.calls.delete(v.call);
        c?.fail(new Error("the network is gone"));
        break;
      }
      case "open":
        this.made.add(v.socket);
        for (const cb of this.sockets.get(v.socket)?.open ?? []) cb();
        break;
      case "frame":
        for (const cb of this.sockets.get(v.socket)?.message ?? []) cb(v.text);
        break;
      case "close": {
        this.over.add(v.socket);
        for (const cb of this.sockets.get(v.socket)?.close ?? []) cb(v.code, "");
        break;
      }
      case "silence":
        this.dead.add(v.socket);
        break;
      case "later": {
        const end = this.now + (v.ms as number);
        for (;;) {
          const [n, next] = [...this.timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0] ?? [];
          if (!next) break;
          this.timers.delete(n!);
          this.now = next.at;
          next.fn();
          await settle();
        }
        this.now = end;
        break;
      }
      case "go":
        this.hub.setConnected(false);
        this.hub.reset();
        void this.bridge.configure({ serverUrl: v.url, bearerToken: v.key });
        break;
      case "stop":
        this.hub.setConnected(false);
        this.hub.reset();
        this.bridge.stop();
        break;
      case "retry":
        void this.bridge.retry();
        break;
      case "wake":
        this.bridge.wake();
        break;
      case "look":
        if (v.on) {
          this.show(`log ${v.chat}`, { kind: "chat.messages", chatId: v.chat, limit: LOG });
          this.show(`threads ${v.chat}`, { kind: "chat.threads", parentChatId: v.chat, limit: PAGE });
        } else {
          this.hide(`log ${v.chat}`);
          this.hide(`threads ${v.chat}`);
        }
        break;
      case "watch":
        this.hub.setViewing(v.chat === null ? [] : [v.chat]);
        break;
      case "say":
        this.said.run(v.n, () => {
          void this.hub.action(v.action as HubAction).then((r) => this.note("told", v.n, { ok: r.ok }));
        });
        break;
      default:
        throw new Error(`the model asks for ${d.do}`);
    }
    await settle();
  }

  /** What it did since the last time, and what it shows if that changed. */
  saw() {
    const did = this.did;
    this.did = [];
    const all = (kind: string) => [...this.views].filter(([k]) => k.startsWith(`${kind} `)).map(([k, v]) => ({ chat: Number(k.split(" ")[1]), view: v.view }));
    const shows = this.changed ? { chats: this.views.get("chats")!.view, logs: all("log"), threads: all("threads") } : null;
    this.changed = false;
    return { did, shows };
  }

  stop() {
    this.bridge.stop();
    this.hub.dispose();
  }
}

/** What the app did, for a person who reads the sequence. */
const words = (d: Done) => `        it ${["did", "n", "method", "url", "status", "ok"].flatMap((k) => (d[k] == null ? [] : [d[k]])).join(" ")}`;

const model = new Model();

/** Runs the sequence the model is set to; why it failed, or null. */
async function sequence(edge: boolean, trace: string[] = []): Promise<string | null> {
  const app = new App(edge);
  try {
    for (;;) {
      const next = model.ask<{ over?: true; step: string; do: Do[] }>({ ask: "next" });
      if (next.over) return null;
      trace.push(next.step);
      for (const d of next.do) {
        const done = app.carryOut(d);
        // Two things at the same moment: nothing that waits runs between them.
        if (!d.rush) await done;
      }
      const saw = app.saw();
      trace.push(...saw.did.map(words));
      model.ask({ ask: "saw", ...saw });
    }
  } catch (e) {
    if (e instanceof ModelStopped) throw new Error(`the model stopped after\n  ${trace.slice(-30).join("\n  ")}\n${e.message}`);
    return e instanceof Error ? e.message : String(e);
  } finally {
    app.stop();
  }
}

/** Takes away what the failed sequence does not need. */
async function cutDown(edge: boolean, why: string) {
  let steps = model.ask<string[]>({ ask: "failed" });
  const before = steps.length;
  let tries = 400;
  for (let size = Math.ceil(steps.length / 2); ; size = Math.ceil(size / 2)) {
    let shorter = false;
    for (let at = 0; at < steps.length && tries > 0; tries--) {
      const keep = steps.map((_, i) => i).filter((i) => i < at || i >= at + size);
      model.ask({ ask: "repeat", keep });
      const again = await sequence(edge);
      if (again) {
        [steps, why, shorter] = [model.ask<string[]>({ ask: "failed" }), again, true];
      } else at += size;
    }
    if (tries <= 0 || (size === 1 && !shorter)) break;
  }
  const trace: string[] = [];
  model.ask({ ask: "repeat", keep: steps.map((_, i) => i) });
  await sequence(edge, trace);
  return `${steps.length} steps (cut down from ${before}):\n  ${trace.join("\n  ")}\n${why}`;
}

async function run(seed: number) {
  for (let i = 0; i < CASES; i++) {
    const edge = model.ask<boolean>({ ask: "begin", seed, case: i, steps: STEPS });
    const why = await sequence(edge);
    if (why) throw new Error(`the app and the model disagree\nseed ${seed}, sequence ${i}: ${await cutDown(edge, why)}`);
  }
  const title = `An app, its connection and its data (seed ${seed})`;
  const report = model.ask<{ text: string; missing: string[] }>({ ask: "report", title });
  const dir = process.env.AXE_MBT_REPORT;
  if (dir) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `app-${seed}.md`), report.text);
  }
  return report.missing;
}

it(
  "shows what it was told, says things once, and comes to rest with what is so",
  async () => {
    // Another seed only has to agree; the pinned one also has to get everywhere.
    if (SEED !== PINNED) await run(SEED);
    else expect(await run(PINNED)).toEqual([]);
  },
  30 * 60_000,
);
