/**
 * An Axe server for the tests of the app's screens. What it says of chats,
 * messages, threads, presses and the live connection comes from the shared
 * models the real server is checked against (crates/axe-model, `stage.rs`);
 * the rest is sample data (things.ts). Here it sits behind the app's own
 * `fetch` and `WebSocket`; screens/server.mjs serves it to a real phone.
 */
import type { Attachment, Chat, ChatMessage } from "@axe-os/api-types";
import { Model } from "../../../crates/axe-model/ts/model.ts";
import { at, NOW, Things, type Init, type Reply } from "./things.ts";

export { NOW, result, said, SHA, step } from "./things.ts";

type Listener = { onopen?: () => void; onmessage?: (e: { data: string }) => void; onclose?: (e: { code: number; reason: string }) => void };
/** What becomes of a request: it or its answer is lost, or it is refused. */
export type How = "lose" | "lose-answer" | { status: number; error: string };
type More = Record<string, unknown>;

const BEGIN = NOW - 10_000 * 60_000;
const lost = () => new TypeError("Network request failed");

/** The made-up chats of a small company that runs a booking service. */
export function company(s: Server) {
  s.at(9999);
  for (const bot of ["ledger", "harbor", "scout"]) s.makes("owner", bot);
  s.makes("bot:harbor", "scout");
  s.at(5000);
  s.thread(2, s.says("bot:harbor", 2, "The calendar feed skips the last day of a month.", { id: 90 }).id, 20, { title: "Calendar sync bug" });
  s.says("bot:harbor", 20, "Found it: the feed ends at midnight.");
  s.says("bot:harbor", 20, "It ends a minute later now.");
  s.reads(20);
  s.at(46);
  s.says("owner", 1, "How did December go?", { id: 101 });
  s.says("bot:ledger", 1, "## December\n\n- 318 bookings\n- [the sheet](https://example.com/sheet)");
  s.at(36);
  s.says("bot:harbor", 4, "The calendar is back.", { id: 150 });
  s.rest();
  s.at(17);
  s.says("owner", 2, "Why was checkout slow?", { id: 200 });
  s.run("harbor", 2);
  s.says("bot:harbor", 2, "Checkout is back to 0.3 s.");
  s.reads(2);
  s.at(6);
  s.thread(2, 201, 21, { title: "Slow **checkout**" });
  s.says("owner", 21, "Is it safe?", { id: 210 });
  s.run("harbor", 21);
  s.at(5);
  s.says("bot:scout", 3, "Nobody complained today.");
  s.reads(3);
}

export class Server extends Things {
  origin = "https://axe.example.com";
  key = "key-1";
  pair = `axe_p_${"a".repeat(43)}`;
  up = true;
  version = "0.19.0";
  /** What this server can do; undefined: what the one of this checkout can. */
  capabilities?: string[];
  /** Open sockets carry nothing any more and never close, as after a change of network. */
  mute = false;
  /** The paths this key may not read. */
  refused: string[] = [];
  /** An answer waits for what this returns. */
  wait?: (url: string) => Promise<void> | undefined;
  requests: { method: string; url: string; headers: Record<string, string>; body?: string }[] = [];
  sockets: { url: string; headers: Record<string, string>; ws: Listener & { readyState: number } }[] = [];
  /** The largest upload it takes, as it says itself. */
  maxBlobBytes: number | null = null;
  private readonly model = new Model();
  private readonly clock: () => number;
  private readonly faults: { on: RegExp; how: How[] }[] = [];
  /** What the models leave out of a chat or a message, by its number: refs, attachments, reactions, a better title. */
  private readonly more = { chat: new Map<number, More>(), message: new Map<number, More>() };
  /** The bots that are called something else than in the models. */
  private readonly names = new Map<string, string>();
  private seq = 0;

  constructor(past: (s: Server) => void = company, clock = () => Date.now()) {
    super();
    this.clock = clock;
    this.model.ask({ ask: "stage", begin: BEGIN / 1000, version: this.version });
    past(this);
  }

  private act<T>(what: string, more: More = {}): T {
    return this.model.ask<T>({ ask: "act", do: what, ...more });
  }

  /** This happens now, and the app hears of it. */
  live<T>(what: () => T): T {
    this.act("now", { ms: this.clock() - BEGIN });
    const out = what();
    this.tell();
    return out;
  }

  /** `v` with the names of `all`, which say what a bot is called instead. */
  private named(all: Map<string, string>, v: unknown): unknown {
    return JSON.parse(JSON.stringify(v), (k, x) => (typeof x === "string" && (k === "with" || k === "title" || x.startsWith("bot:")) ? (x.startsWith("bot:") ? `bot:${all.get(x.slice(4)) ?? x.slice(4)}` : (all.get(x) ?? x)) : x));
  }

  private request(who: string, method: string, path: string, body: More = {}) {
    const from = new Map([...this.names].map(([a, b]) => [b, a]));
    const r = this.act<{ status: number; body: unknown } | null>("ask", { who, method, path, body: this.named(from, body) });
    return r && { status: r.status, body: this.dressed(r.body) };
  }

  /** `v` with what the models leave out. */
  private dressed(v: unknown): unknown {
    return JSON.parse(JSON.stringify(this.named(this.names, v)), (_, x) => {
      if (!x || typeof x !== "object" || !("id" in x)) return x;
      const m = "sender" in x ? this.more.message.get(x.id) : "members" in x ? this.more.chat.get(x.id) : undefined;
      return m ? { ...x, ...m, ...(m.flags ? { flags: { ...x.flags, ...m.flags } } : {}) } : x;
    });
  }

  private done<T>(who: string, method: string, path: string, body?: More): T {
    const r = this.request(who, method, path, body);
    if (!r || r.status >= 300) throw new Error(`${who} may not ${method} ${path}: ${r?.status ?? "unknown"}`);
    return r.body as T;
  }

  // ---- What happens on it, by anyone.

  /** For `company` and its like: it is so many minutes ago. */
  at(minutesAgo: number) {
    this.act("now", { ms: NOW - minutesAgo * 60_000 - BEGIN });
  }

  /** `who` writes. `id`: at least this number; the rest: what the models leave out. */
  says(who: string, chat: number, text: string, { id, reply_to, buttons, ...more }: { id?: number; reply_to?: number; buttons?: boolean } & More = {}): ChatMessage {
    if (id) this.act("count", { message: id });
    const m = this.done<ChatMessage>(who, "POST", `/api/chats/${chat}/messages`, { text, reply_to, ...(buttons ? { buttons: [["YES", "yes"], ["NO", "no"]] } : {}) });
    if (Object.keys(more).length) this.more.message.set(m.id, more);
    return m;
  }

  /** The same while the app looks on. */
  post: Server["says"] = (...a) => this.live(() => this.says(...a));

  /** A chat of `who` with that bot, new unless there is one. */
  makes(who: string, bot: string, id?: number): Chat {
    if (id) this.act("count", { chat: id });
    return this.done(who, "POST", "/api/chats/pair", { with: bot });
  }

  /** The owner opens the thread of a message. */
  thread(chat: number, root: number, id: number, more?: More): Chat {
    this.act("count", { chat: id });
    if (more) this.more.chat.set(id, more);
    return this.done("owner", "POST", `/api/chats/${chat}/messages/${root}/thread`);
  }

  archive(chat: number) {
    this.done("owner", "PATCH", `/api/chats/${chat}`, { archived: true });
  }

  /** The owner has read these chats. */
  reads(...chats: number[]) {
    for (const c of chats) this.done("owner", "POST", `/api/chats/${c}/read`, { seq: this.messages(c).at(-1)?.id ?? 0 });
  }

  /** `who` presses button `data` of message `id`. */
  press(id: number, data: string, who = "owner") {
    return this.live(() => this.done<ChatMessage>(who, "POST", `/api/chats/${this.message(id).chat_id}/messages/${id}/press`, { data }));
  }

  /** That bot works in that chat, on what waits for it there; or it is done. */
  run(bot: string, chat: number, on = true) {
    this.act("run", { bot, chat, on });
  }

  /** Every bot is done with everything. */
  rest() {
    for (const c of this.chats()) for (const m of c.members) if (m.principal !== "owner") this.run(m.principal, c.id, false);
  }

  /** Something no model says changed on message `id`. */
  change(id: number, more: More) {
    this.more.message.set(id, { ...this.more.message.get(id), ...more });
    const m = this.message(id);
    this.send({ type: "message_updated", chat_id: m.chat_id, message: m });
    return m;
  }

  /** Something these topics name changed. */
  touch(...topics: string[]) {
    this.send({ type: "topics_changed", seq: ++this.seq, topics });
  }

  /** The next requests like this (`POST /api/…`) end so. */
  fail(on: RegExp, ...how: How[]) {
    this.faults.push({ on, how });
  }

  // ---- How it is now.

  /** Every chat, archived or not. */
  chats(): Chat[] {
    return this.done<{ chats: Chat[] }>("owner", "GET", "/api/chats?archived=true").chats;
  }

  messages(chat?: number): ChatMessage[] {
    const all = chat ? [chat] : this.chats().map((c) => c.id);
    return all.flatMap((c) => this.done<{ messages: ChatMessage[] }>("owner", "GET", `/api/chats/${c}/messages?limit=1000`).messages).sort((a, b) => a.id - b.id);
  }

  message(id: number): ChatMessage {
    return this.messages().find((m) => m.id === id)!;
  }

  // ---- The network.

  install() {
    const server = this;
    global.fetch = ((url: string, init: Init) => server.answer(url, init)) as unknown as typeof fetch;
    class Socket implements Listener {
      static OPEN = 1;
      readyState = 0;
      onopen?: () => void;
      onmessage?: (e: { data: string }) => void;
      onclose?: (e: { code: number; reason: string }) => void;
      constructor(url: string, _: undefined, options: { headers: Record<string, string> }) {
        const me = { url, headers: options.headers, ws: this };
        server.sockets.push(me);
        void Promise.resolve().then(() => {
          if (!server.up || options.headers.authorization !== `Bearer ${server.key}`) return this.close(1006);
          this.readyState = 1;
          this.onopen?.();
          server.greet(url);
        });
      }
      ping() {}
      close(code = 1000) {
        if (this.readyState === 3) return;
        this.readyState = 3;
        this.onclose?.({ code, reason: "" });
      }
    }
    global.WebSocket = Socket as unknown as typeof WebSocket;
    return this;
  }

  get open() {
    return this.sockets.filter((s) => s.ws.readyState === 1);
  }

  /** The newest socket is the app's connection: it is told what it missed, and all that happens from now on. */
  greet(url: string) {
    const after = /[?&]after=(\d+)/.exec(url)?.[1];
    this.live(() => this.act("dial", after ? { after: Number(after) } : {}));
  }

  private send(frame: unknown) {
    if (this.mute) return;
    for (const s of this.open) s.ws.onmessage?.({ data: JSON.stringify(frame) });
  }

  private capsOf(base?: unknown): string[] | undefined {
    if (this.capabilities) return this.capabilities;
    const list = Array.isArray(base) ? (base as string[]) : [];
    if (this.inbox !== null && !list.includes("inbox")) return [...list, "inbox"];
    return undefined;
  }

  private tell() {
    if (!this.open.length) return;
    for (const f of this.act<{ type: string; capabilities?: unknown }[]>("frames")) {
      const caps = f.type === "hello" ? this.capsOf(f.capabilities) : undefined;
      this.send(caps ? { ...f, capabilities: caps } : this.dressed(f));
    }
  }

  drop(code = 1006) {
    if (this.open.length) this.act("cut");
    for (const s of this.open) (s.ws as unknown as { close(code: number): void }).close(code);
  }

  protected breaks(): never {
    this.up = false;
    this.drop();
    throw lost();
  }

  async answer(url: string, init: Init) {
    this.requests.push({ ...init, url });
    if (!this.up || !url.startsWith(`${this.origin}/`)) throw lost();
    await this.wait?.(url);
    const path = url.slice(this.origin.length);
    const reply = (status: number, body: unknown) => ({ ok: status < 400, status, text: async () => (typeof body === "string" ? body : JSON.stringify(body)) });
    if (path === "/healthz") return reply(200, "ok");
    if (path === "/api/tokens/pairing/redeem" && init.method === "POST") {
      if (!this.pair || JSON.parse(init.body!).code !== this.pair) return reply(400, { error: "invalid pairing code" });
      this.pair = "";
      return reply(201, { secret: this.key });
    }
    if (init.headers.authorization !== `Bearer ${this.key}`) return reply(401, { error: "unauthorized" });
    if (path === "/api/version") {
      const v = this.act<{ capabilities?: unknown }>("version");
      const caps = this.capsOf(v.capabilities);
      return reply(200, { ...v, version: this.version, max_blob_bytes: this.maxBlobBytes, ...(caps ? { capabilities: caps } : {}) });
    }
    if (this.refused.includes(path.split("?")[0]!)) return reply(403, { error: "forbidden" });
    const fault = this.faults.find((f) => f.how.length && f.on.test(`${init.method} ${path}`))?.how.shift();
    if (fault === "lose") throw lost();
    if (typeof fault === "object") return reply(fault.status, { error: fault.error });
    if (path === "/api/blobs" && init.method === "POST") {
      const { sha256, size } = await this.keep(init.body as unknown as Uint8Array<ArrayBuffer>);
      if (fault === "lose-answer") throw lost();
      return reply(201, { sha256, size });
    }
    const answer = path.startsWith("/api/chats") ? this.live(() => this.chat(path, init, reply)) : this.thing(path.split("?")[0]!, new URLSearchParams(path.split("?")[1]), init, reply);
    if (fault === "lose-answer") throw lost();
    return answer;
  }

  private async keep(body: Uint8Array<ArrayBuffer>) {
    const bytes = new Uint8Array(body);
    const sha256 = [...new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
    this.blobs[sha256] = bytes;
    return { sha256, size: bytes.length };
  }

  private chat(path: string, { method, body: text }: Init, reply: Reply) {
    let body = JSON.parse(text || "{}") as { title?: string; with?: string; react?: string; reply_to?: number; text?: string; attachments?: Attachment[] };
    const id = Number(/\/messages\/(\d+)$/.exec(path)?.[1]);
    if (body.with && this.unreachable.includes(body.with)) return reply(403, { error: "forbidden" });
    // The models have no reactions, no search and no quote in a thread's first message.
    if (body.react !== undefined) {
      const m = this.message(id) as ChatMessage | undefined;
      if (!m || (m.flags as More).deleted) return reply(404, { error: `no message ${id}` });
      const member = this.chats().some((c) => c.id === m.chat_id && c.members.some((x) => x.principal === "owner"));
      return member ? reply(200, this.change(id, { flags: { reactions: body.react ? { owner: body.react } : {} } })) : reply(403, { error: "forbidden" });
    }
    // The models give each thread its first title only.
    if (method === "PATCH" && body.title !== undefined) {
      const chat = Number(path.split("/").at(-1));
      this.more.chat.set(chat, { ...this.more.chat.get(chat), title: body.title });
      return reply(200, this.chats().find((c) => c.id === chat));
    }
    const words = /[?&]q=([^&]*)/.exec(path)?.[1];
    const limit = Number(/[?&]limit=(\d+)/.exec(path)?.[1] ?? Infinity);
    if (words) path = path.replace(/([?&])(q|limit)=[^&]*(?=&|$)/g, "$1");
    const quote = path.endsWith("/threads") ? body.reply_to : undefined;
    if (quote) body = { ...body, reply_to: undefined };
    // The models have no files, and no message without words: these stand for one.
    const { attachments = [] } = body;
    if (attachments.length) body = { ...body, attachments: [], text: body.text || "(files)" };
    const r = this.request("owner", method, path, body);
    // Not as if the server were gone: what waits for that would pass.
    if (!r) return reply(404, { error: `the models know no ${method} ${path} ${text}` });
    if (quote && r.status === 201) this.more.message.set((r.body as { message: ChatMessage }).message.id, { reply_to: quote });
    if (attachments.length && r.status === 201) {
      const { id } = "message" in (r.body as object) ? (r.body as { message: ChatMessage }).message : (r.body as ChatMessage);
      this.more.message.set(id, { ...this.more.message.get(id), attachments, ...(body.text === "(files)" ? { text: "" } : {}) });
      return reply(201, this.dressed(r.body));
    }
    if (words) {
      const find = decodeURIComponent(words.replaceAll("+", " ")).toLowerCase();
      const named = (c: Chat) => `${c.title} ${path.includes("parent_chat_id") ? "" : c.members.map((m) => m.principal.replace(/^owner$|^bot:/, "")).join(" ")}`.toLowerCase().includes(find);
      return reply(200, { chats: (r.body as { chats: Chat[] }).chats.filter(named).slice(0, limit), next: null });
    }
    return reply(r.status, r.body);
  }

  // ---- What the sample data has to do with chats.

  protected stopped(bot: string, context?: string) {
    this.live(() => {
      for (const c of this.chats()) if (c.members.some((m) => m.principal === `bot:${bot}`) && (!context || context === `axe_chat:${c.id}`)) this.run([...this.names].find(([, b]) => b === bot)?.[0] ?? bot, c.id, false);
    });
  }

  protected renamed(from: string, to: string) {
    this.names.set([...this.names].find(([, b]) => b === from)?.[0] ?? from, to);
  }
}
