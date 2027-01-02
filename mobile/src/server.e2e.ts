/**
 * One story from the server to the phone: a real `axe mono`, the app's own
 * connection, data and message box (`Session`), and between them a network that
 * can be cut. The same models as in the other suites say at each step what is
 * so (crates/axe-model, `stage.rs`): the real server is asked the same as they
 * are and must answer the same, tell the phone the same, and the phone must
 * show it. Prints the three side by side.
 *
 * `npm run e2e`, with AXE_BIN or a debug build of this checkout.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, readdirSync, readFileSync } from "node:fs";
import * as http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Chat, ChatMessage } from "@axe-os/api-types";
import { flagsOf } from "@axe-os/api-types";
import { pressesIn } from "@axe-os/client-core";
import { AppState } from "react-native";
import { Model } from "../../crates/axe-model/ts/model";
import { sealing } from "./forms";
import { Session } from "./session";

/** What this uses of a connection of `ws`. */
interface Wire {
  readyState: number;
  on(what: "open" | "error", cb: () => void): void;
  on(what: "message", cb: (data: unknown) => void): void;
  on(what: "close", cb: (code: number) => void): void;
  ping(): void;
  close(code?: number): void;
  terminate(): void;
}
const Socket = jest.requireActual<{ WebSocket: new (url: string, options: { headers: Record<string, string> }) => Wire }>("ws").WebSocket;

type Json = Record<string, unknown>;
type Answer = { status: number; body: unknown };
type Frame = { type: string } & Json;

const BOTS = ["ada", "bo"];
/** What the server tells a client of chats; the models know nothing else. */
const OF_CHATS = /^(hello|ready|message|message_updated|message_deleted|chat_changed|chat_removed|thread_created|read_cursor_updated|context_state_changed)$/;

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
async function until(what: string, holds: () => boolean, ms = 30_000) {
  for (const end = Date.now() + ms; !holds(); await sleep(20)) if (Date.now() > end) throw new Error(`still not so: ${what}`);
}

/**
 * Without when it was: the models have a clock of their own. And without what a
 * bot's message answers: they know that of a run, and here is none, so the
 * server takes the last message of another.
 */
const plain = (v: unknown): unknown =>
  JSON.parse(JSON.stringify(v), (k, x) => (k === "cause" ? null : typeof x === "string" && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(x) ? "then" : x));

/** The real server and the models: whoever asks one asks both. */
class Servers {
  url = "";
  key = "any-key";
  private dir = mkdtempSync(join(tmpdir(), "axe-phone-e2e-"));
  private proc?: ChildProcess;
  private model = new Model();
  private began = Date.now();
  private line: Promise<unknown> = Promise.resolve();

  /** What the phone must say of itself too. */
  readonly ours = { "x-axe-protocol": "2", authorization: `Bearer ${this.key}` };

  private env = (more: Record<string, string> = {}) => ({ HOME: this.dir, PATH: "/usr/bin:/bin", TMPDIR: tmpdir(), DO_NOT_TRACK: "1", AXE_SERVER: this.url, ...more }) as unknown as NodeJS.ProcessEnv;

  private get program() {
    const found = [process.env.AXE_BIN, resolve(__dirname, "../../target/debug/axe")].find((p) => p && existsSync(p));
    if (!found) throw new Error("No axe binary: build it (cargo build -p axe-os) or set AXE_BIN");
    return found;
  }

  private cli(...args: string[]) {
    const r = spawnSync(this.program, args, { env: this.env(), encoding: "utf8" });
    if (r.status !== 0) throw new Error(`axe ${args.join(" ")}: ${r.stderr}`);
    return r.stdout;
  }

  async start() {
    const port = await new Promise<number>((done) => {
      const s = http.createServer().listen(0, "127.0.0.1", () => {
        const { port } = s.address() as { port: number };
        s.close(() => done(port));
      });
    });
    this.url = `http://127.0.0.1:${port}`;
    // Open on its own machine: a request says who it is from. Its node has nothing to run bots with.
    this.proc = spawn(this.program, ["mono", "--listen", `127.0.0.1:${port}`], { env: this.env(), stdio: "ignore" });
    for (const end = Date.now() + 30_000; ; await sleep(100)) {
      const up = await this.real("GET", "/healthz").catch(() => null);
      if (up?.status === 200) break;
      if (Date.now() > end) throw new Error("axe did not start");
    }
    for (const bot of BOTS) this.cli("bot", "add", bot);
    const { version } = (await this.real("GET", "/api/version")).body as { version: string };
    this.model.ask({ ask: "stage", begin: Math.floor(this.began / 1000), version });
  }

  async sealedReply() {
    // /healthz can be ready before mono's node opens the signing link.
    // Wait for the link before creating the request, which cannot be retried.
    await until("the signing node connected", () => {
      const nodes: { connected: boolean }[] = JSON.parse(this.cli("node", "list", "--json"));
      return nodes.some((node) => node.connected);
    });
    const chat = JSON.parse(this.cli("chat","new","--with","ada","--json")).id;
    const request = JSON.parse(this.cli("form","ask","--channel","chat","--chat",String(chat),"--for-bot","ada","--purpose","Phone check",
      "--field","pass:secret:required","--field","note:text","--field","pin:code:chars=digits","--field","place:choice=A|B","--field","sample:file","--json"));
    const api = sealing(this.url);
    const opened = await api.openFormLink(request.link,request.form);
    const words = {pass:"made-up-2240",note:"你好 — café\n'--'",pin:"0072",place:"B"};
    const bytes = new Uint8Array([0,255,1,128,10]);
    const sealed = await api.sealForm(opened,{...words,sample:{name:"sample.bin",size:bytes.length,arrayBuffer:async () => bytes.buffer}});
    const result = await this.real("POST","/api/forms/"+request.form+"/submit",JSON.stringify({sealed}));
    expect(result.status).toBe(200);
    await until("node wrote the file", () => readdirSync(this.dir,{recursive:true,encoding:"utf8"}).some(p => p.endsWith("bot-ada/.secrets/sample")));
    const dir = readdirSync(this.dir,{recursive:true,encoding:"utf8"}).find(p => p.endsWith("bot-ada/.secrets"))!;
    for (const [name,value] of Object.entries({...words,sample:bytes})) {
      expect(readFileSync(join(this.dir,dir,name))).toEqual(Buffer.from(value));
    }
  }

  stop() {
    this.proc?.kill("SIGKILL");
    rmSync(this.dir, { recursive: true, force: true });
  }

  act<T>(what: string, more: Json = {}): T {
    return this.model.ask<T>({ ask: "act", do: what, ...more });
  }

  real(method: string, path: string, body?: string, headers: Record<string, string> = this.ours) {
    return new Promise<Answer & { text: string }>((done, fail) => {
      const all = { ...headers, ...(body === undefined ? {} : { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) }) };
      const req = http.request(this.url + path, { method, headers: all, agent: false }, (res) => {
        let text = "";
        res.setEncoding("utf8").on("data", (d: string) => (text += d));
        res.on("end", () => done({ status: res.statusCode!, text, body: text.startsWith("{") ? JSON.parse(text) : text }));
      });
      req.on("error", fail).end(body);
    });
  }

  /** Asks both, one request after the other, and compares what they say. */
  async ask(who: string, method: string, path: string, body?: string, headers?: Record<string, string>) {
    const turn = this.line.then(async () => {
      const real = await this.real(method, path, who === "owner" ? body : JSON.stringify({ ...JSON.parse(body ?? "{}"), actor: who }), headers);
      if (!path.startsWith("/api/chats")) return real;
      this.act("now", { ms: Date.now() - this.began });
      const want = this.act<Answer | null>("ask", { who, method, path, body: JSON.parse(body ?? "{}") });
      if (!want) throw new Error(`the models know no ${method} ${path} ${body}`);
      expect({ path, status: real.status, body: plain(real.body) }).toEqual({ path, status: want.status, body: plain(want.body) });
      return real;
    });
    this.line = turn.catch(() => {});
    return turn;
  }

  /** Both have done what they were asked. */
  settled = () => this.line;
}

/** What is between them: it can be cut, lose one answer, or keep the live news back. */
class Network {
  cut = false;
  loses?: { what: RegExp; breaks: boolean };
  private late?: (() => void)[];
  /** Who the phone said it was, in every request and connection. */
  private said = new Set<string>();
  asked: string[] = [];
  /** What the phone was told over its connection, and what the models would have told it. */
  told: Frame[] = [];
  want: Frame[] = [];
  private sockets = new Set<Wire>();

  constructor(readonly servers: Servers) {
    const net = this;
    global.fetch = ((url: string, init: { method: string; headers: Record<string, string>; body?: string }) => net.fetch(url, init)) as unknown as typeof fetch;
    global.WebSocket = class {
      static OPEN = 1;
      onopen?: () => void;
      onmessage?: (e: { data: unknown }) => void;
      onclose?: (e: { code: number; reason: string }) => void;
      private ws: Wire;
      constructor(url: string, _: undefined, { headers }: { headers: Record<string, string> }) {
        net.hearsWho(headers);
        this.ws = new Socket(url, { headers });
        this.ws.on("error", () => {});
        if (net.cut) this.ws.terminate();
        this.ws.on("open", () => {
          net.sockets.add(this.ws);
          net.asked.push(`connects${/&after=\d+/.exec(url)?.[0].replace("&", " ") ?? ""}`);
          net.dials(url);
          this.onopen?.();
        });
        this.ws.on("message", (data) => {
          const comes = () => {
            if (!net.sockets.has(this.ws)) return;
            const f = JSON.parse(String(data)) as Frame;
            if (OF_CHATS.test(f.type)) net.told.push(f);
            this.onmessage?.({ data: String(data) });
          };
          if (net.late) net.late.push(comes);
          else comes();
        });
        this.ws.on("close", (code) => {
          net.sockets.delete(this.ws);
          this.onclose?.({ code, reason: "" });
        });
      }
      get readyState() {
        return this.ws.readyState;
      }
      ping() {
        this.ws.ping();
      }
      close(code?: number) {
        // The app is done with it, whatever is still on its way.
        if (net.sockets.delete(this.ws)) net.servers.act("cut");
        this.ws.close(code);
      }
    } as unknown as typeof WebSocket;
  }

  private hearsWho(headers: Record<string, string>) {
    this.said.add(JSON.stringify(Object.keys(this.servers.ours).map((k) => headers[k])));
  }

  /** The live news waits until `comes`. */
  holds() {
    this.late = [];
  }

  comes() {
    const late = this.late ?? [];
    this.late = undefined;
    for (const f of late) f();
  }

  private dials(url: string) {
    const after = /[?&]after=(\d+)/.exec(url)?.[1];
    this.servers.act("dial", after ? { after: Number(after) } : {});
    this.hears();
  }

  /** What the models tell by now. */
  hears() {
    if (this.sockets.size) this.want.push(...this.servers.act<Frame[]>("frames"));
  }

  private async fetch(url: string, { method, headers, body }: { method: string; headers: Record<string, string>; body?: string }) {
    const path = url.slice(this.servers.url.length);
    if (this.cut) throw new TypeError("Network request failed");
    if (method !== "GET") this.asked.push(`${method} ${path}`);
    if (path.startsWith("/api/")) this.hearsWho(headers);
    const lost = this.loses?.what.test(`${method} ${path}`) ? this.loses : undefined;
    if (lost) {
      this.loses = undefined;
      this.asked.push("its answer is lost");
      // It is on its way, and nothing comes back.
      if (lost.breaks) this.breaks();
    }
    const r = await this.servers.ask("owner", method, path, body, headers);
    this.hears();
    if (this.cut || lost) throw new TypeError("Network request failed");
    return { ok: r.status < 400, status: r.status, headers: { get: () => null }, text: async () => r.text };
  }

  get connected() {
    return this.sockets.size > 0;
  }

  breaks() {
    this.cut = true;
    if (this.sockets.size) this.servers.act("cut");
    for (const s of this.sockets) s.terminate();
    this.sockets.clear();
  }

  mends() {
    this.cut = false;
  }

  /** It was told what the models say, no more and no less, in that order. */
  async same() {
    this.hears();
    await until("the phone is told all of it", () => this.told.length >= this.want.length);
    await sleep(100);
    // Notifications have no model.
    const chats = (all: Frame[]) => all.map(({ notifications: _, ...f }) => plain(f));
    expect(chats(this.told)).toEqual(chats(this.want));
    if (this.said.size) expect([...this.said]).toEqual([JSON.stringify(Object.values(this.servers.ours))]);
    const told = this.told.map((f) => {
      const m = f.message as ChatMessage | undefined;
      return m ? `${f.type} ${m.id} "${m.text}"` : f.type;
    });
    [this.told, this.want] = [[], []];
    return told;
  }
}

type View = { status: string } & Json;
/** The app, and what its screens would show. */
class Phone {
  session = new Session();
  private views = new Map<string, View>();
  private appState = (_: "active" | "background") => {};

  constructor() {
    jest.spyOn(AppState, "addEventListener").mockImplementation(((_: string, cb: Phone["appState"]) => {
      this.appState = cb;
      return { remove() {} };
    }) as never);
    void this.session.open();
    this.show("chats", { kind: "chats.summary" });
  }

  private show(name: string, spec: object) {
    this.session.hub.subscribe(spec as never, ((v: View) => this.views.set(name, v)) as never);
  }

  opens(chat: number) {
    this.show(`log ${chat}`, { kind: "chat.messages", chatId: chat, limit: 50 });
  }

  goes = (to: "active" | "background") => this.appState(to);

  chats = () => (this.views.get("chats") as { chats?: Chat[] } | undefined)?.chats ?? [];
  messages = (chat: number) => (this.views.get(`log ${chat}`) as { messages?: ChatMessage[] } | undefined)?.messages ?? [];
  unsent = (chat: number) => this.session.writing.unsentIn(chat);

  write(chat: number, text: string) {
    this.session.writing.setDraft(chat, text);
    this.session.writing.send(chat);
  }

  press(chat: number, id: number, data: string) {
    const all = this.messages(chat);
    return this.session.presses.press(all.find((m) => m.id === id)!, data, pressesIn(all).get(id));
  }
}

const words = (m: ChatMessage) => `${m.id} ${m.sender.replace("bot:", "")}: ${m.text}${(m.flags as Json)?.edited_at ? " (edited)" : ""}`;
/** Of a live message the phone knows its time, which is more exact than the list's. */
const SECOND = "2026-12-31T23:59:59".length;
const row = (c: Chat) => `chat ${c.id} ${c.status}, ${c.unread} unread, last ${c.last_message}`;

const global_ = { fetch: global.fetch, WebSocket: global.WebSocket };
const servers = new Servers();
let phone: Phone | undefined;
const ends = () => servers.stop();
process.on("exit", ends);
// Also after a step that never ended.
afterAll(() => {
  phone?.session["link"].stop();
  phone?.session.hub.dispose();
  Object.assign(global, global_);
  process.off("exit", ends);
  ends();
});

test("what the server knows reaches the phone, and what is written without a connection reaches the server, once", async () => {
  await servers.start();
  const net = new Network(servers);
  const says = (who: string, chat: number, text: string, more: Json = {}) => servers.ask(who, "POST", `/api/chats/${chat}/messages`, JSON.stringify({ text, client: "headless_cli", client_version: "1", ...more }));
  /** What is so, by both servers: the chats of the owner, and the messages of those open. */
  const open = [1];
  const truth = async () => {
    const chats = ((await servers.ask("owner", "GET", "/api/chats")).body as { chats: Chat[] }).chats;
    const messages: ChatMessage[] = [];
    for (const chat of open) messages.push(...((await servers.ask("owner", "GET", `/api/chats/${chat}/messages?limit=50`)).body as { messages: ChatMessage[] }).messages);
    return { chats, messages };
  };
  const seen = (t: { chats: Chat[]; messages: ChatMessage[] }) => JSON.stringify([t.chats.map((c) => [c.id, c.title, row(c), c.updated_at.slice(0, SECOND)]), t.messages.map((m) => [m.id, m.sender, m.kind, m.text, m.reply_to, m.at, flagsOf(m)])]);
  let before: Awaited<ReturnType<typeof truth>>;
  /** One step, and then: what is so, what the phone was told, what it shows. Connected, that is what is so; without, what was. */
  const step = async (what: string, does: () => unknown) => {
    net.asked = [];
    await does();
    await servers.settled();
    const now = await truth();
    if (!net.cut) before = now;
    const shows = () => ({ chats: phone!.chats(), messages: open.flatMap((chat) => phone!.messages(chat)) });
    const told = await net.same();
    await until(`${what}: the phone shows ${seen(before)}, not ${seen(shows())}`, () => seen(shows()) === seen(before)).catch(() => expect(seen(shows())).toBe(seen(before)));
    const unsent = phone!.unsent(1).map((u) => `"${u.text}" ${u.state}`);
    const lines = [
      `\n${what}`,
      ...now.chats.map((c) => `  is so   ${row(c)}`),
      ...now.messages.map((m) => `          ${words(m)}`),
      `  asks    ${net.asked.join(", ") || "nothing"}`,
      `  told    ${told.join(", ") || "nothing"}`,
      ...shows().chats.map((c, i) => `  ${i ? "     " : "shows"}   ${row(c)}`),
      ...shows().messages.map((m) => `          ${words(m)}`),
      `          not sent: ${unsent.join(", ") || "nothing"}; ${phone!.session.getState().conn.status}`,
    ];
    // At once: a step that never ends still says where it was.
    process.stdout.write(`${lines.join("\n")}\n`);
    return { now, unsent: phone!.unsent(1) };
  };

  for (const bot of BOTS) await servers.ask("owner", "POST", "/api/chats/pair", JSON.stringify({ with: bot }));
  await says("bot:ada", 1, "The report is ready.");

  phone = new Phone();
  const p = phone;
  const connected = () => net.connected && p.session.getState().conn.status === "connected";
  await step("The phone connects and opens the chat with ada", async () => {
    await until("the app has started", () => p.session.getState().ready);
    await p.session.connect({ url: servers.url, key: servers.key });
    p.opens(1);
    await until("it is connected", connected);
  });
  await step("ada asks something", () => says("bot:ada", 1, "Shall I send it?", { buttons: [["YES", "yes"], ["NO", "no"]] }));
  await step("The person presses YES", async () => {
    await p.press(1, 2, "yes");
    expect(p.session.presses.of(p.messages(1).find((m) => m.id === 2)!)).toEqual({ state: "done", data: "yes" });
  });
  await step("The person answers", async () => {
    p.write(1, "And tell bo.");
    await until("it is sent", () => !p.unsent(1).length);
  });

  const offline = await step("The network is cut. ada goes on, and the person writes without it", async () => {
    net.breaks();
    await says("bot:ada", 1, "Sent to 31 schools.");
    await servers.ask("bot:ada", "PATCH", "/api/chats/1/messages/1", JSON.stringify({ text: "The January report is ready." }));
    await says("bot:bo", 2, "ada told me.");
    p.write(1, "Thanks, both.");
    await until("it says that this was not sent", () => p.unsent(1)[0]?.state === "failed");
  });
  expect(offline.now.messages.map((m) => m.text)).not.toContain("Thanks, both.");
  expect(offline.unsent).toMatchObject([{ text: "Thanks, both.", state: "failed" }]);

  await step("The network is back, and the phone finds that out by itself", async () => {
    net.mends();
    await until("it is connected again", connected);
  });
  expect(net.asked).toEqual(["connects after=4"]);
  const { key } = offline.unsent[0]!;
  await step("The person sends it again, and the network breaks before the answer", async () => {
    net.loses = { what: /POST .*\/messages$/, breaks: true };
    p.session.writing.retry(1, key);
    await until("it says that this was not sent", () => p.unsent(1)[0]?.state === "failed");
  });
  const { now, unsent } = await step("The network is back, and the message with it", async () => {
    net.mends();
    p.session.retry();
    await until("it is not listed any more", () => !p.unsent(1).length);
  });
  expect(now.messages.filter((m) => m.text === "Thanks, both.").map((m) => flagsOf(m).idempotency_key)).toEqual([key]);
  expect(unsent).toEqual([]);

  const twice = await step("An answer is lost and the live news is late: the app sends the message again by itself", async () => {
    net.holds();
    net.loses = { what: /POST .*\/messages$/, breaks: false };
    p.write(1, "Good night.");
    await until("it is sent", () => !p.unsent(1).length);
    net.comes();
  });
  expect(net.asked).toEqual(["POST /api/chats/1/messages", "its answer is lost", "POST /api/chats/1/messages"]);
  expect(twice.now.messages.filter((m) => m.text === "Good night.")).toHaveLength(1);

  await step("The app goes to the background, bo writes, and it comes back", async () => {
    p.goes("background");
    await until("it has no connection", () => !net.connected);
    await says("bot:bo", 2, "All done here.");
    p.goes("active");
    await until("it is connected again", connected);
  });
  expect(net.asked).toEqual(["connects after=8"]);
  await step("The person opens the chat with bo", async () => {
    open.push(2);
    p.opens(2);
    await until("it has loaded", () => p.messages(2).length > 0);
  });
  // Nothing comes late, or twice.
  await sleep(1_000);
  expect(await net.same()).toEqual([]);
}, 120_000);

test("a phone seals all five fields to a disposable loopback node", async () => {
  const local = new Servers();
  try {
    await local.start();
    await local.sealedReply();
  } finally {
    local.stop();
  }
}, 60000);
