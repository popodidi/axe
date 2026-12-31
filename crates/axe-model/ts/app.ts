/**
 * An app beside the models. `crates/axe-model/src/app.rs` picks every step
 * (what the person, the network, the servers and the clock do), answers every
 * request and says what the app must do and may show. This file carries that
 * out: it holds the clock and the wires, and tells the model what the app
 * did. A sequence that fails is cut down and printed with its seed.
 *
 * Desktop (desktop/src/main/client/app.mbt.test.ts) and the phone
 * (mobile/src/app.mbt.test.ts) each put their own app in it.
 *
 * AXE_MBT_CASES, AXE_MBT_SEED and AXE_MBT_REPORT as in the other suites.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { HubAction, ViewSnapshot, ViewSpec } from "@axe-os/data-hub";
import { Model, ModelStopped } from "./model";

const STEPS = 80;
/** What the model takes for the page sizes. */
const LOG = 4;
const PAGE = 2;
/** What the app's clock says at first: long after 0, as on every machine. */
export const START = Date.UTC(2030, 0, 1);

export type Do = { do: string } & Record<string, never>;
export type Done = Record<string, unknown>;
type Init = { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal };
type Hub = {
  subscribe(spec: ViewSpec, got: (next: ViewSnapshot, rev: number) => void): { snapshot: ViewSnapshot; rev: number; unsubscribe: () => void };
  setViewing(chats: number[]): void;
  action(a: HubAction): Promise<{ ok: boolean }>;
};
type Shown = { rev: number; view: ViewSnapshot; end: () => void };

/** Everything that waits for a promise has run. */
export const settle = () => new Promise<void>((r) => setImmediate(r));

/** One run of an app, from its start. */
export abstract class App {
  protected now = 0;
  protected timers = new Map<number, { at: number; fn: () => void }>();
  protected numbers = 0;
  private did: Done[] = [];
  protected calls = new Map<number, { reply: (status: number, body: string) => void; fail: (e: Error) => void }>();
  protected sockets = new Map<number, (what: "open" | "message" | "close" | "pong", ...a: unknown[]) => void>();
  /** Sockets that were made, that nothing comes through any more, and that were closed. */
  protected made = new Set<number>();
  protected dead = new Set<number>();
  private over = new Set<number>();
  protected views = new Map<string, Shown>();
  /** What the person does now, for the requests that come of it. */
  protected said = new AsyncLocalStorage<number>();
  private changed = true;

  readonly clock = {
    now: () => START + this.now,
    setTimeout: (fn: () => void, ms = 0) => {
      this.timers.set(++this.numbers, { at: this.now + ms, fn });
      return this.numbers;
    },
    clearTimeout: (h: unknown) => void this.timers.delete(h as number),
  };

  protected abstract hub: Hub;
  /** To another server; away from every one; again. */
  protected abstract go(url: string, key: string): unknown;
  protected abstract leave(): unknown;
  protected abstract retry(): unknown;
  /** What only this app does. */
  protected abstract own(d: Record<string, never>): unknown;
  abstract stop(): void;

  /** A view's next state; Desktop's windows get it as a patch. */
  protected next(_key: string, _had: Shown, view: ViewSnapshot, _rev: number): ViewSnapshot {
    return view;
  }

  /** What it says beside its views. */
  protected out(): Done | null {
    return null;
  }

  protected note(did: string, n: number, more: Done = {}) {
    this.did.push({ did, n, at: this.now, ...more });
  }

  protected fetch(url: string, init: Init) {
    const n = ++this.numbers;
    const key = init.headers.authorization?.replace("Bearer ", "");
    this.note("call", n, { url, method: init.method, key, protocol: init.headers["x-axe-protocol"], body: init.body ? JSON.parse(init.body) : null, act: this.said.getStore() ?? null });
    return new Promise<{ ok: boolean; status: number; text: () => Promise<string> }>((done, fail) => {
      this.calls.set(n, { reply: (status, body) => done({ ok: status >= 200 && status < 300, status, text: async () => body }), fail });
      init.signal.addEventListener("abort", () => {
        if (!this.calls.delete(n)) return;
        this.note("left", n);
        fail(Object.assign(new Error("aborted"), { name: "AbortError" }));
      });
    });
  }

  /** A new connection, that `on` hears of; what ends it, on the app's side. */
  protected connect(url: string, headers: Record<string, string>, on: (what: "open" | "message" | "close" | "pong", ...a: unknown[]) => void) {
    const n = ++this.numbers;
    this.sockets.set(n, on);
    this.note("open", n, { url, key: headers.authorization?.replace("Bearer ", ""), protocol: headers["x-axe-protocol"] });
    const shut = () => {
      if (!this.over.has(n)) this.note("shut", n);
      this.over.add(n);
    };
    return { n, shut };
  }

  protected show(key: string, spec: ViewSpec) {
    const got = this.hub.subscribe(spec, (next, rev) => {
      const v = this.views.get(key);
      if (!v) return; // still subscribing: the snapshot it returns has this
      this.views.set(key, { ...v, rev, view: this.next(key, v, next, rev) });
      this.changed = true;
    });
    this.views.set(key, { rev: got.rev, view: got.snapshot, end: got.unsubscribe });
    this.changed = true;
  }

  private hide(key: string) {
    this.views.get(key)?.end();
    this.views.delete(key);
    this.changed = true;
  }

  protected all(kind: string) {
    return [...this.views].filter(([k]) => k.startsWith(`${kind} `)).map(([k, v]) => ({ chat: Number(k.split(" ")[1]), view: v.view }));
  }

  /** The model says when nothing comes through any more. */
  protected alive(n: number) {
    if (!this.made.has(n)) throw new Error("not open");
    this.note("ping", n);
    if (!this.dead.has(n)) this.sockets.get(n)!("pong");
  }

  async carryOut(d: Do) {
    const v = d as Record<string, never>;
    switch (d.do) {
      case "reply": {
        const c = this.calls.get(v.call);
        this.calls.delete(v.call);
        c?.reply(v.status, v.body);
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
        this.sockets.get(v.socket)?.("open");
        break;
      case "frame":
        this.sockets.get(v.socket)?.("message", v.text);
        break;
      case "close":
        this.over.add(v.socket);
        this.sockets.get(v.socket)?.("close", v.code, "");
        break;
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
        this.go(v.url, v.key);
        break;
      case "stop":
        this.leave();
        break;
      case "retry":
        this.retry();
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
        this.own(v);
    }
    await settle();
  }

  /** What it did since the last time, and what it shows if that changed. */
  saw() {
    const did = this.did;
    this.did = [];
    const out = this.out();
    const shows = this.changed ? { chats: this.views.get("chats")!.view, logs: this.all("log"), threads: this.all("threads") } : null;
    this.changed = false;
    return { did, shows, out };
  }
}

/** What the app did, for a person who reads the sequence. */
const words = (d: Done) => `        it ${["did", "n", "method", "url", "status", "ok"].flatMap((k) => (d[k] == null ? [] : [d[k]])).join(" ")}`;

/**
 * Runs sequences until one fails, and says what the pinned seed did not
 * reach (another seed only has to agree). When it misses something after a
 * change, look first why that no longer happens; then raise its weight in
 * `app.rs`.
 */
export async function beside(app: { program: string; version: string; pinned: number; cases: number; begin(edge: boolean): App }): Promise<string[]> {
  const model = new Model();
  const cases = Number(process.env.AXE_MBT_CASES) || app.cases;
  const seed = Number(process.env.AXE_MBT_SEED) || app.pinned;

  /** Runs the sequence the model is set to; why it failed, or null. */
  async function sequence(edge: boolean, trace: string[] = []): Promise<string | null> {
    const one = app.begin(edge);
    try {
      for (;;) {
        const next = model.ask<{ over?: true; step: string; do: Do[] }>({ ask: "next" });
        if (next.over) return null;
        trace.push(next.step);
        for (const d of next.do) {
          const done = one.carryOut(d);
          // Two things at the same moment: nothing that waits runs between them.
          if (!d.rush) await done;
        }
        const saw = one.saw();
        trace.push(...saw.did.map(words));
        model.ask({ ask: "saw", ...saw });
      }
    } catch (e) {
      if (e instanceof ModelStopped) throw new Error(`the model stopped after\n  ${trace.slice(-30).join("\n  ")}\n${e.message}`);
      return e instanceof Error ? e.message : String(e);
    } finally {
      one.stop();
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
      if (tries <= 0 || (size <= 1 && !shorter)) break;
    }
    const trace: string[] = [];
    model.ask({ ask: "repeat", keep: steps.map((_, i) => i) });
    await sequence(edge, trace);
    return `${steps.length} steps (cut down from ${before}):\n  ${trace.join("\n  ")}\n${why}`;
  }

  for (let i = 0; i < cases; i++) {
    const edge = model.ask<boolean>({ ask: "begin", program: app.program, version: app.version, seed, case: i, steps: STEPS });
    const why = await sequence(edge);
    if (why) throw new Error(`the app and the model disagree\nseed ${seed}, sequence ${i}: ${await cutDown(edge, why)}`);
  }
  const title = `${app.program}: an app, its connection and its data (seed ${seed})`;
  const report = model.ask<{ text: string; missing: string[] }>({ ask: "report", title });
  const dir = process.env.AXE_MBT_REPORT;
  if (dir) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${app.program}-${seed}.md`), report.text);
  }
  return seed === app.pinned ? report.missing : [];
}
