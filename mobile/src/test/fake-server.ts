/**
 * An Axe server for the tests: the made-up chats of a small company that runs
 * a booking service. Here it sits behind the app's own `fetch` and `WebSocket`;
 * screens/server.mjs serves it to the app on a real phone.
 */
import type { BotDetail, BotRun, Chat, ChatMessage, NodeSample, NewBot, NodeSummary, Pin, PinSize, RoutineSummary, RuntimeReport, SearchItem, Service, TaskRun } from "@axe-os/api-types";

const T0 = Date.parse("2026-12-28T09:41:00Z");
export const NOW = T0;
const at = (minutesAgo: number) => new Date(T0 - minutesAgo * 60_000).toISOString();
const person = (principal: string) => ({ principal, role: "member", joined_at: at(9999), last_read_seq: 0 });

export function chat(id: number, bots: string[], minutesAgo: number, more: Partial<Chat> = {}): Chat {
  return {
    id,
    kind: "direct",
    title: bots.join(", "),
    created_by: "owner",
    bot_wake: "all",
    archived_at: null,
    created_at: at(9999),
    updated_at: at(minutesAgo),
    members: [...(bots.length > 1 ? [] : [person("owner")]), ...bots.map((b) => person(`bot:${b}`))],
    unread: 0,
    last_message: null,
    status: "idle",
    thread_summary: { total: 0, unread: 0, working: 0 },
    ...more,
  } as unknown as Chat;
}

export const message = (id: number, chatId: number, sender: string, text: string, more: Partial<ChatMessage> = {}): ChatMessage =>
  ({ id, chat_id: chatId, sender, kind: "text", text, refs: [], attachments: [], reply_to: null, edit_of: null, cause: null, hops: 0, flags: {}, at: at(20), ...more }) as ChatMessage;

export const SHA = { chart: "a1".repeat(32), note: "b2".repeat(32), zip: "c3".repeat(32), page: "d4".repeat(32) };

/** A line of an agent's log, as Claude Code writes it. */
const logged = (minutesAgo: number, type: "assistant" | "user", ...content: unknown[]) => JSON.stringify({ type, timestamp: at(minutesAgo), message: { role: type, content } });
export const said = (minutesAgo: number, text: string) => logged(minutesAgo, "assistant", { type: "text", text });
export const step = (minutesAgo: number, id: string, command: string, description: string) => logged(minutesAgo, "assistant", { type: "tool_use", id, name: "Bash", input: { command, description } });
export const result = (minutesAgo: number, id: string, content: string, is_error = false) => logged(minutesAgo, "user", { type: "tool_result", tool_use_id: id, content, is_error });

const task = (id: number, title: string, more = {}) => ({
  id,
  title,
  detail: "",
  state: "in_progress",
  status: "in_progress",
  owner: "bot:harbor",
  repos: ["calendar"],
  labels: [],
  runs: 1,
  created_at: at(900),
  updated_at: at(6),
  waiting_on: [],
  ...more,
});

const run = (id: number, bot: string, context: string, minutesAgo: number, more: Partial<BotRun> = {}) =>
  ({ id, bot, context, agent: "claude", started_at: at(minutesAgo), ended_at: at(minutesAgo - 2), live: false, ok: true, exit_code: 0, stop_reason: null, ...more }) as unknown as BotRun;

type Listener = { onopen?: () => void; onmessage?: (e: { data: string }) => void; onclose?: (e: { code: number; reason: string }) => void };

export class FakeServer {
  origin = "https://axe.example.com";
  key = "key-1";
  up = true;
  version = "0.18.0";
  chats: Chat[] = [
    chat(1, ["ledger"], 46, { unread: 1 }),
    chat(2, ["harbor"], 17, { status: "working", thread_summary: { total: 2, unread: 0, working: 1 } }),
    chat(3, ["scout"], 5),
    chat(4, ["harbor", "scout"], 36),
    chat(21, ["harbor"], 6, { kind: "thread", title: "Slow **checkout**", parent_chat_id: 2, root_message_id: 201, status: "working" }),
  ];
  messages: ChatMessage[] = [
    message(101, 1, "owner", "How did December go?"),
    message(102, 1, "bot:ledger", "## December\n\n- 318 bookings\n- [the sheet](https://example.com/sheet)"),
    message(201, 2, "bot:harbor", "Checkout is back to 0.3 s.", { thread: { chat_id: 21, reply_count: 1, last_at: at(6), unread: 0 } }),
    message(210, 21, "owner", "Is it safe?"),
  ];
  bots = ["ledger", "harbor", "scout", "front-desk"];
  /** What the server knows of a bot beside its name. */
  about: Record<string, Partial<BotDetail> & { backup?: string; queued?: number; next_wake?: string; allowed_nodes?: string[]; telegram?: string }> = {
    harbor: { agent: "claude-1", backup: "codex-1", identity: "Runs the web shop: orders, stock and the calendar.", conduct: "Ask before anything customers see changes.", queued: 1, next_wake: new Date(T0 + 40 * 60_000).toISOString(), telegram: "harbor_shop_bot" },
  };
  /** What becomes of the next changes of a bot, in their order; `lose`: the connection breaks before the server has it. */
  changes: ("lose" | { status: number; error: string })[] = [];
  /** The bot routes this server does not have, by their last part. */
  lacks: string[] = [];
  goals = [{ id: 1, name: "faster-checkout", state: "active", owner: "bot:harbor", intent: "Checkout answers in under half a second, also on a Saturday.", deadline: null, budget_cost_week: null, budget_attention_week: null, labels: [], bots: ["harbor"], created_at: at(9000), updated_at: at(60) }];
  routines: RoutineSummary[] = [{ id: 5, name: "evening-check", cron: "0 18 * * *", timezone: "UTC", title: "Check the day's orders", owner: "bot:harbor", labels: [], enabled: true, archived: false, next_at: (T0 + 8 * 3_600_000) / 1000, latest_task: 418, created_at: at(9000), updated_at: at(60) }];
  /** What each bot cost in a week. */
  costs: Record<string, number> = { harbor: 12.4, ledger: 3.1 };
  /** The bots this key may not write to. */
  unreachable: string[] = [];
  private nextChat = 60;
  /** What becomes of the next sends: the answer or the message itself is lost, or it is refused. */
  sends: ("lose-answer" | "lose" | "refuse")[] = [];
  /** What becomes of the next threads started from the message box. */
  starts: ("lose-answer" | "lose" | "refuse")[] = [];
  /** What becomes of the next presses: the press is made and its answer lost, or it is refused. */
  presses: ("lose-answer" | "refuse")[] = [];
  /** Open sockets carry nothing any more and never close, as after a change of network. */
  mute = false;
  /** What `/api/refs` knows, by reference. */
  refs: Record<string, Record<string, unknown>> = {
    "task:418": { title: "Speed up the booking calendar", state: "in_progress" },
    "doc:ops/slow-checkout.md": { title: "Saturday’s slow checkout", version: "9f2c1ab7" },
    "run:bot/90": { bot: "harbor", live: true, started_at: at(5) },
    "service:nightly-backup": { state: "running", kind: "schedule" },
    "widget:school-map": { title: "School map", version: 3 },
    "chat:21": { title: "Slow checkout" },
    [`blob:${SHA.chart}`]: { name: "checkout-times.png", content_type: "image/png", size: 84_000 },
    [`blob:${SHA.note}`]: { name: "notes.txt", content_type: "text/plain", size: 24 },
    [`blob:${SHA.zip}`]: { name: "export.zip", content_type: "application/zip", size: 2_400_000 },
    [`blob:${SHA.page}`]: { name: "report.html", content_type: "text/html", size: 400 },
  };
  tasks = [
    task(418, "Speed up the booking calendar", { detail: "## Outcome\n\nThe calendar opens in under half a second. See [the checklist](doc:ops/release.md)." }),
    task(419, "Group bookings", { state: "escalated", status: "escalated", runs: 0 }),
  ];
  events = [
    { id: 1, task_id: 418, at: at(30), actor: "bot:harbor", kind: "created", body: "Speed up the booking calendar" },
    { id: 2, task_id: 418, at: at(8), actor: "agent", kind: "artifact", body: "doc:ops/release.md" },
  ];
  taskRuns = [{ id: 77, task_id: 418, agent: "claude", mode: "fresh", session_id: null, claim: "c", started_at: at(20), ended_at: at(10) as string | null, exit_code: 0 as number | null, end_reason: "exit", log_path: "runs/77.jsonl", current_activity: null, last_activity_at: null, live: false }];
  botRuns: BotRun[] = [
    run(90, "harbor", "axe_chat:2", 5, { ended_at: null, exit_code: null, live: true } as never),
    run(9, "harbor", "axe_chat:21", 6, { ended_at: null, live: true, current_activity: "Reading the slow query log" } as never),
    run(8, "harbor", "axe_chat:2", 20),
    run(7, "harbor", "background", 90, { ok: false, exit_code: 1 } as never),
  ];
  nodes: NodeSummary[] = [];
  /** Each node's load now. */
  loads: Record<string, NodeSample> = {};
  runtimes: RuntimeReport[] = [];
  services: Service[] = [];
  /** The paths this key may not read. */
  refused: string[] = [];
  /** Each run's log lines, by `bot/90`. */
  logs: Record<string, string[]> = {
    "task/77": [said(19, "I time the calendar on a copy.")],
    "bot/90": [said(5, "I build the index on staging."), step(4, "t1", "psql -f index.sql", "Start the index build"), result(4, "t1", "CREATE INDEX")],
  };
  /** The home screen's pins; null: an older server, which has no such list. */
  pins: Pin[] | null = null;
  /** Why the next changes of the pins are refused, in their order. */
  pinRefusals: { status: number; error: string }[] = [];
  docs: Record<string, { content?: string; content_type?: string; kind?: string; /** Who wrote it first. */ author?: string; files?: { path: string; content: string }[] }> = {
    "ops/slow-checkout.md": { content: "---\ntitle: Saturday’s slow checkout\n---\n\n# Saturday’s slow checkout\n\nIt took 6.8 s. The work is task 418: [open it](task:418)." },
    "ops/release.md": { content: "# Release\n\n- [ ] The calendar fix is live\n\nWatch [the site](https://example.com/status)." },
    "ops/hostile.html": { content: "<h1>Report</h1>", content_type: "text/html" },
    "ops/totals.csv": { content: "Day,Seconds\nSat,6.8\nSun,0.4", content_type: "text/csv" },
  };
  blobs: Record<string, string | Uint8Array> = { [SHA.chart]: "png", [SHA.note]: "Ring the school first.", [SHA.zip]: "zip", [SHA.page]: "<h1>Totals</h1>" };
  /** Desktops connected for remote control; null: this key may not ask. */
  desktops: { client_id: string; name: string; enabled: boolean }[] | null = [{ client_id: "mac-1", name: "Studio Mac", enabled: true }];
  /** What a search finds beside chats, and the kinds this key may not read. */
  items: SearchItem[] = [];
  denied: string[] = [];
  /** An answer waits for what this returns. */
  wait?: (url: string) => Promise<void> | undefined;
  requests: { method: string; url: string; headers: Record<string, string>; body?: string }[] = [];
  sockets: { url: string; headers: Record<string, string>; ws: Listener & { readyState: number } }[] = [];

  install() {
    const server = this;
    global.fetch = ((url: string, init: { method: string; headers: Record<string, string>; body?: string }) => server.answer(url, init)) as unknown as typeof fetch;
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
          for (const frame of server.greeting(url)) server.send(me, frame);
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

  /** What a new socket gets: hello, the messages since the last one it saw, ready. */
  greeting(url: string): unknown[] {
    const last = Math.max(0, ...this.messages.map((m) => m.id));
    const after = /[?&]after=(\d+)/.exec(url)?.[1];
    return [
      { type: "hello", protocol: 2, min_protocol: 0, capabilities: ["chat_ws_user", "chat_threads"], server_version: this.version, principal: "owner", last },
      ...(after ? this.messages.filter((m) => m.id > Number(after)).map((m) => ({ type: "message", chat_id: m.chat_id, message: m })) : []),
      { type: "ready", last },
    ];
  }

  private send(to: (typeof this.sockets)[number], frame: unknown) {
    if (!this.mute) to.ws.onmessage?.({ data: JSON.stringify(frame) });
  }

  /** A new message, to the sockets that are open. */
  post(m: ChatMessage) {
    this.messages.push(m);
    for (const s of this.open) this.send(s, { type: "message", chat_id: m.chat_id, message: m });
  }

  /** A new chat, made by this phone or elsewhere; the open sockets hear of it before the one who asked. */
  addChat(c: Chat) {
    this.chats.push(c);
    for (const s of this.open) this.send(s, { type: "chat_changed", chat_id: c.id, chat: c });
  }

  /** Something these topics name changed. */
  touch(...topics: string[]) {
    for (const s of this.open) this.send(s, { type: "topics_changed", seq: ++this.seq, topics });
  }
  private seq = 0;

  /** The pins changed, by this phone or another. */
  setPins(pins: Pin[]) {
    this.pins = pins;
    this.touch("pins");
  }

  /** Message `id` changed, by anyone. */
  change(id: number, more: Partial<ChatMessage>) {
    this.messages = this.messages.map((m) => (m.id === id ? { ...m, ...more } : m));
    const m = this.messages.find((x) => x.id === id)!;
    for (const s of this.open) this.send(s, { type: "message_updated", chat_id: m.chat_id, message: m });
    return m;
  }

  /** `who` presses button `data` of message `id`; the same key is the same press. */
  press(id: number, data: string, who = "owner", key = `${who}-${id}-${data}`): ChatMessage {
    const same = this.byKey(key);
    if (same) return same;
    const of = this.messages.find((m) => m.id === id)!;
    const label = (of.flags as { buttons: [string, string][] }).buttons.find(([, d]) => d === data)![0];
    const m = message(this.next(), of.chat_id, who, data, { kind: "button", reply_to: id, flags: { press: { message: id, data, label }, idempotency_key: key } as never });
    this.post(m);
    return m;
  }

  private next = () => Math.max(...this.messages.map((x) => x.id)) + 1;
  private byKey = (key: string) => this.messages.find((x) => (x.flags as { idempotency_key?: string }).idempotency_key === key);

  drop(code = 1006) {
    for (const s of this.open) (s.ws as unknown as { close(code: number): void }).close(code);
  }

  async answer(url: string, init: { method: string; headers: Record<string, string>; body?: string }) {
    this.requests.push({ ...init, url });
    if (!this.up || !url.startsWith(`${this.origin}/`)) throw new TypeError("Network request failed");
    await this.wait?.(url);
    const [path, query = ""] = url.slice(this.origin.length).split("?");
    const reply = (status: number, body: unknown) => ({ ok: status < 400, status, text: async () => (typeof body === "string" ? body : JSON.stringify(body)) });
    if (path === "/healthz") return reply(200, "ok");
    if (init.headers.authorization !== `Bearer ${this.key}`) return reply(401, { error: "unauthorized" });
    if (path === "/api/version") return reply(200, { version: this.version, protocol: 6, min_protocol: 0, capabilities: ["chat_ws_user", "chat_threads", "chat_ws_topics"] });
    if (this.refused.includes(path)) return reply(403, { error: "forbidden" });
    if (path === "/api/bots" && init.method === "GET") return reply(200, this.bots.map((name) => this.bot(name)));
    if (path === "/api/chats") {
      const parent = Number(/parent_chat_id=(\d+)/.exec(query)?.[1] ?? 0);
      const q = new URLSearchParams(query);
      const words = q.get("q")?.toLowerCase() ?? "";
      const named = (c?: Chat): boolean => !!c && ((c.title ?? "").toLowerCase().includes(words) || c.members.some((m) => m.principal.startsWith("bot:") && m.principal.slice(4).includes(words)));
      const mine = (c: Chat) => Number(c.members.some((m) => m.principal === "owner"));
      const chats = this.chats
        .filter((c) => (parent ? c.parent_chat_id === parent && (c.title ?? "").toLowerCase().includes(words) : named(c)) && (!q.get("kind") || c.kind === q.get("kind")) && (q.get("archived") === "true" || !c.archived_at))
        .sort((a, b) => mine(b) - mine(a) || b.updated_at.localeCompare(a.updated_at));
      const last = (c: Chat) => Math.max(0, ...this.messages.filter((m) => m.chat_id === c.id).map((m) => m.id)) || null;
      return reply(200, { chats: chats.map((c) => ({ ...c, last_message: last(c) ?? c.last_message })), next: null });
    }
    const list = /^\/api\/chats\/(\d+)\/messages$/.exec(path);
    if (list && init.method === "POST") {
      const how = this.sends.shift();
      if (how === "lose") throw new TypeError("Network request failed");
      if (how === "refuse") return reply(400, { error: "text is over 32768 bytes" });
      const { text, idempotency_key, reply_to = null } = JSON.parse(init.body!) as { text: string; idempotency_key: string; reply_to?: number };
      let m = this.byKey(idempotency_key);
      if (!m) {
        m = message(this.next(), Number(list[1]), "owner", text, { reply_to, flags: { idempotency_key } });
        this.post(m);
      }
      if (how === "lose-answer") throw new TypeError("Network request failed");
      return reply(201, m);
    }
    if (list) {
      const before = Number(/before=(\d+)/.exec(query)?.[1] ?? Infinity);
      return reply(200, { messages: this.messages.filter((m) => m.chat_id === Number(list[1]) && m.id < before) });
    }
    const one = /^\/api\/chats\/(\d+)(?:\/messages\/(\d+)(?:\/(press|thread))?)?$/.exec(path);
    if (one && init.method !== "GET") {
      const [, chatId, msgId, what] = one;
      const body = JSON.parse(init.body ?? "{}") as { data: string; idempotency_key: string; archived?: boolean; text?: string; react?: string; delete?: boolean };
      if (what === "press") {
        const how = this.presses.shift();
        if (how === "refuse") return reply(400, { error: `message ${msgId} has no button "${body.data}"` });
        const m = this.press(Number(msgId), body.data, "owner", body.idempotency_key);
        if (how === "lose-answer") throw new TypeError("Network request failed");
        return reply(201, m);
      }
      if (what === "thread") {
        let t = this.chats.find((c) => c.root_message_id === Number(msgId));
        if (!t) this.chats.push((t = chat(50, ["harbor"], 0, { kind: "thread", parent_chat_id: Number(chatId), root_message_id: Number(msgId) })));
        return reply(200, t);
      }
      if (msgId) {
        const m = this.messages.find((x) => x.id === Number(msgId))!;
        const flags = body.delete ? { deleted: true } : body.react !== undefined ? { ...(m.flags as object), reactions: body.react ? { owner: body.react } : {} } : { ...(m.flags as object), edited_at: at(0) };
        return reply(200, this.change(m.id, { flags: flags as never, text: body.delete ? "" : (body.text ?? m.text) }));
      }
      this.chats = this.chats.map((c) => (c.id === Number(chatId) ? ({ ...c, archived_at: body.archived ? at(0) : null } as Chat) : c));
      return reply(200, this.chats.find((c) => c.id === Number(chatId)));
    }
    if (path === "/api/bot-runs") {
      const q = new URLSearchParams(query);
      return reply(200, this.botRuns.filter((r) => (!q.get("bot") || r.bot === q.get("bot")) && (!q.get("context") || r.context === q.get("context"))));
    }
    const starts = /^\/api\/chats\/(\d+)\/threads$/.exec(path);
    if (starts) {
      const how = this.starts.shift();
      if (how === "lose") throw new TypeError("Network request failed");
      if (how === "refuse") return reply(403, { error: "forbidden" });
      const { text, idempotency_key, reply_to = null } = JSON.parse(init.body!) as { text: string; idempotency_key: string; reply_to?: number };
      const parent = this.chats.find((c) => c.id === Number(starts[1]))!;
      let m = this.byKey(idempotency_key);
      let t = m && this.chats.find((c) => c.root_message_id === m!.id);
      if (m && !t) return reply(400, { error: `idempotency_key was already used by message #${m.id} without a thread` });
      if (!m || !t) {
        const id = this.nextChat++;
        m = message(this.next(), parent.id, "owner", text, { reply_to, flags: { idempotency_key }, thread: { chat_id: id, reply_count: 0, last_at: null, unread: 0 } } as never);
        t = { ...parent, id, kind: "thread", title: text.slice(0, 60), parent_chat_id: parent.id, root_message_id: m.id, unread: 0, last_message: null, updated_at: at(0) } as Chat;
        this.post(m);
        this.addChat(t);
      }
      if (how === "lose-answer") throw new TypeError("Network request failed");
      return reply(201, { message: m, thread: t });
    }
    if (/^\/api\/chats\/\d+\/read$/.test(path)) return reply(200, {});
    if (one) return reply(200, this.chats.find((c) => c.id === Number(one[1])));
    return this.item(path, new URLSearchParams(query), init, reply);
  }

  /** A bot as the list has it; its page has the rest too. */
  bot(name: string) {
    const live = this.botRuns.find((r) => r.bot === name && !r.ended_at);
    const { identity: _i, conduct: _c, telegram: _t, ...about } = this.about[name] ?? {};
    return { name, agent: "claude", state: "active", archived: false, live_run: live?.id ?? null, ...about };
  }

  /** Reads or changes one bot, or makes one. */
  private changeBot(name: string | undefined, what: string | undefined, init: { method: string; body?: string }, reply: (status: number, body: unknown) => object) {
    if (name !== undefined && !this.bots.includes(name)) return reply(404, { error: `bot ${name} not found` });
    const full = (n: string) => ({ identity: "", conduct: "", notes: "", nudge_after_seconds: 600, labels: [], repos: [], ...this.about[n], ...this.bot(n) });
    if (init.method === "GET") {
      const username = this.about[name!]?.telegram;
      return reply(200, what === "channels" ? { channels: username ? [{ kind: "telegram", bot: name, state: "active", username, chats: [1], owner_paired: true, has_token: true }] : [] } : full(name!));
    }
    const route = what ?? (init.method === "PATCH" ? "edit" : "create");
    if (this.lacks.includes(route)) return reply(404, { error: `no route for ${init.method} /api/bots` });
    const how = this.changes.shift();
    if (how === "lose") {
      this.up = false;
      this.drop();
      throw new TypeError("Network request failed");
    }
    if (how) return reply(how.status, { error: how.error });
    const body = JSON.parse(init.body || "{}") as { bot?: NewBot; node?: string; to?: string; agent?: string; backup?: string };
    const set = (n: string, more: (typeof this.about)[string]) => (this.about[n] = { ...this.about[n], ...more });
    let said: unknown = {};
    switch (route) {
      case "create": {
        const made = body.bot!;
        if (this.bots.includes(made.name)) return reply(409, { error: `bot ${made.name} already exists` });
        this.bots.push(made.name);
        set(made.name, { agent: made.agent, identity: made.identity ?? "" });
        said = this.bot(made.name);
        break;
      }
      case "edit":
        set(name!, { ...(body.agent ? { agent: body.agent } : {}), ...(body.backup ? { backup: body.backup === "none" ? undefined : body.backup } : {}) });
        said = full(name!);
        break;
      case "resume":
        set(name!, { state: "active" });
        break;
      case "rename": {
        const to = body.to!;
        if (this.bots.includes(to)) return reply(409, { error: `bot ${to} already exists` });
        this.bots = this.bots.map((b) => (b === name ? to : b));
        this.about[to] = this.about[name!]!;
        this.chats = this.chats.map((c) => ({ ...c, title: c.title === name ? to : c.title, members: c.members.map((m) => (m.principal === `bot:${name}` ? { ...m, principal: `bot:${to}` } : m)) }));
        for (const r of this.botRuns) if (r.bot === name) (r as { bot: string }).bot = to;
        said = { bot: this.bot(to) };
        break;
      }
      case "archive": {
        const open = this.tasks.filter((t) => t.owner === `bot:${name}` && t.state !== "done").length;
        if (open) return reply(409, { error: `cannot archive ${name}: it owns ${open} open task(s); give them to another bot` });
        set(name!, { archived: true, state: "paused" });
        said = { bot: name, state: "paused", wakes: 0, schedules: [], services: [] };
        break;
      }
      case "pause":
        set(name!, { state: "paused" });
    }
    if (route === "pause" || route === "stop" || route === "archive") {
      for (const r of this.botRuns) if (r.bot === name && !r.ended_at) Object.assign(r, { ended_at: at(0), exit_code: 143, stop_reason: "kill", live: false });
      this.chats = this.chats.map((c) => (c.members.some((m) => m.principal === `bot:${name}`) ? ({ ...c, status: "idle", thread_summary: c.thread_summary && { ...c.thread_summary, working: 0 } } as Chat) : c));
    }
    this.touch("bots", "chats", "runs");
    return reply(200, said);
  }

  /** Tasks, runs, docs, files and connected Desktops. */
  private item(path: string, q: URLSearchParams, init: { method: string; body?: string }, reply: (status: number, body: unknown) => object) {
    const none = () => reply(404, { error: "not found" });
    if (path === "/api/refs")
      return reply(200, {
        refs: q.get("ids")!.split(",").map((ref) => {
          const at = ref.indexOf(":");
          const known = this.refs[ref];
          return { ref, kind: ref.slice(0, at), id: ref.slice(at + 1), found: !!known, ...known };
        }),
      });
    if (path === "/api/pins" || path.startsWith("/api/pins/")) {
      if (!this.pins) return none();
      if (init.method === "GET") return reply(200, { pins: this.pins });
      const no = this.pinRefusals.shift();
      if (no) return reply(no.status, { error: no.error });
      const body = JSON.parse(init.body || "{}") as { item?: string; size?: PinSize; before?: string | null };
      const item = body.item ?? decodeURIComponent(path.slice("/api/pins/".length));
      const at = this.pins.findIndex((p) => p.item === item);
      if (init.method === "POST" ? at >= 0 : at < 0) return reply(at < 0 ? 404 : 409, { error: at < 0 ? `pin ${item} not found` : `${item} is already pinned` });
      const pin = { item, size: body.size ?? this.pins[at]?.size ?? "small" };
      const rest = this.pins.filter((p) => p.item !== item);
      const to = init.method === "PATCH" && body.before === undefined ? at : body.before ? rest.findIndex((p) => p.item === body.before) : rest.length;
      if (to < 0) return reply(409, { error: `${body.before} is not pinned` });
      this.setPins(init.method === "DELETE" ? rest : [...rest.slice(0, to), pin, ...rest.slice(to)]);
      return reply(init.method === "POST" ? 201 : 200, { pins: this.pins });
    }
    if (path === "/api/chats/pair") {
      const { with: bot } = JSON.parse(init.body!) as { with: string };
      if (this.unreachable.includes(bot)) return reply(403, { error: "forbidden" });
      let c = this.chats.find((c) => c.kind === "direct" && !c.archived_at && c.members.length === 2 && c.members.some((m) => m.principal === `bot:${bot}`) && c.members.some((m) => m.principal === "owner"));
      if (!c) this.addChat((c = chat(this.nextChat++, [bot], 0)));
      return reply(200, c);
    }
    if (path === "/api/search") {
      const words = q.get("q")?.toLowerCase() ?? "";
      const kinds = q.get("kinds")!.split(",");
      const found = this.items.filter((i) => kinds.includes(i.kind) && !this.denied.includes(i.kind) && `${i.title} ${i.path_or_id} ${i.subtitle}`.toLowerCase().includes(words));
      const facets = Object.fromEntries(kinds.map((k) => [k, { status: this.denied.includes(k) ? "denied" : "ok", has_more: false, next_cursor: null, hint: null }]));
      return reply(200, { q: q.get("q"), items: found, facets, next_cursor: null });
    }
    const bot = /^\/api\/bots(?:\/([^/]+)(?:\/(channels|pause|resume|stop|rename|archive))?)?$/.exec(path);
    if (bot && !(bot[2] === "stop" && JSON.parse(init.body || "{}").context)) return this.changeBot(bot[1] && decodeURIComponent(bot[1]), bot[2], init, reply);
    if (path === "/api/rules") return reply(200, []);
    if (path === "/api/goals") return reply(200, this.goals.filter((g) => !q.get("bot") || g.bots.includes(q.get("bot")!)));
    if (path === "/api/routines") return reply(200, this.routines.filter((r) => !q.get("owner") || r.owner === q.get("owner")));
    if (path === "/api/tunnels") return reply(200, []);
    if (path === "/api/stats/cost") {
      const part = { "24h": 0.2, "7d": 1, "30d": 4 }[q.get("since") ?? "7d"] ?? 1;
      const rows = Object.entries(this.costs).map(([key, cost]) => ({ key, cost: cost * part, runs: 9 }));
      return reply(200, { total: { cost: rows.reduce((n, r) => n + r.cost, 0), runs: 18 }, breakdowns: { bot: rows } });
    }
    if (path === "/api/nodes") return reply(200, this.nodes);
    if (path === "/api/node/metrics") return reply(200, { current: this.loads[q.get("node")!] ?? null, points: [] });
    if (path === "/api/runtimes") return reply(200, { runtimes: this.nodes.length && q.get("node") !== this.nodes[0].name ? [] : this.runtimes, harnesses: [] });
    if (path === "/api/services") return reply(200, this.services.filter((s) => !q.get("owner") || `bot:${s.bot}` === q.get("owner")));
    if (path === "/api/tasks") {
      const state = q.get("state");
      const tasks = this.tasks.filter((t) => (state ? t.state === state : q.get("all") || t.state !== "done") && (!q.get("owner") || t.owner === q.get("owner")));
      return reply(200, { cursor: 1, full: true, tasks });
    }
    const task = /^\/api\/tasks\/(\d+)(\/events)?$/.exec(path);
    if (task) {
      if (task[2]) return reply(200, this.events.filter((e) => e.task_id === Number(task[1])));
      const t = this.tasks.find((x) => x.id === Number(task[1]));
      return t ? reply(200, t) : none();
    }
    if (path === "/api/runs") return reply(200, this.taskRuns.filter((r) => !q.get("task") || r.task_id === Number(q.get("task"))));
    const run = /^\/api\/(bot-runs|runs)\/(\d+)\/(log|meta)$/.exec(path);
    if (run) {
      const bot = run[1] === "bot-runs";
      const r = (bot ? this.botRuns : this.taskRuns).find((x) => x.id === Number(run[2]));
      if (!r) return none();
      if (run[3] === "meta") return reply(200, { run: r, start: { harness: "claude-code" }, ...(bot ? {} : { task: { id: 418, title: "Speed up the booking calendar", state: "in_progress" } }) });
      let pos = 0;
      const lines = (this.logs[`${bot ? "bot" : "task"}/${r.id}`] ?? []).map((text) => ({ start: pos, end: (pos += text.length + 1), text, fragment: false }));
      const after = Number(q.get("after") ?? 0);
      return reply(200, { run: r, log_complete: !!r.ended_at, page: { generation: "g", start: after, end: pos, size: pos, lines: lines.filter((l) => l.start >= after) } });
    }
    const stop = /^\/api\/bots\/([^/]+)\/stop$/.exec(path);
    if (stop) {
      const { context } = JSON.parse(init.body!) as { context: string };
      const live = this.botRuns.find((r) => r.bot === stop[1] && r.context === context && !r.ended_at);
      if (!live) return reply(409, { error: `${stop[1]} has no live run in ${context}` });
      Object.assign(live, { ended_at: at(0), exit_code: 143, stop_reason: "kill", live: false });
      return reply(200, {});
    }
    if (path === "/api/docs/file") {
      const doc = this.docs[q.get("path")!];
      return doc ? reply(200, { path: q.get("path"), kind: "file", version: q.get("version") ?? "v2", updated_at: at(11), ...doc }) : reply(404, { error: "no such doc" });
    }
    if (path === "/api/docs") {
      const under = q.get("prefix") ?? "";
      return reply(200, Object.keys(this.docs).filter((d) => !under || d === under || d.startsWith(`${under}/`)).map((d) => ({ path: d, size: 100, version: "v2", updated_at: at(11) })));
    }
    const { author } = this.docs[q.get("path")!] ?? {};
    if (path === "/api/docs/log" && author) return reply(200, [{ version: "v2", at: at(11), author: "owner" }, { version: "v1", at: at(400), author }]);
    if (path === "/api/docs/log") return reply(200, [{ version: "v2", at: at(11), author: "bot:harbor" }, { version: "v1", at: at(400), author: "bot:scout" }]);
    const blob = /^\/api\/blobs\/([0-9a-f]{64})$/.exec(path);
    if (blob) {
      const kept = this.blobs[blob[1]] ?? "";
      const bytes = typeof kept === "string" ? new TextEncoder().encode(kept) : kept;
      if (!bytes.length) return none();
      if (init.method === "HEAD") return { ok: true, status: 200, headers: new Headers({ "content-length": String(bytes.length) }), text: async () => "" };
      let sent = false;
      return { ok: true, status: 200, headers: new Headers(), body: { getReader: () => ({ read: async () => (sent ? { done: true } : ((sent = true), { done: false, value: bytes })) }) } };
    }
    if (path === "/api/rc/clients") return this.desktops ? reply(200, { clients: this.desktops }) : reply(403, { error: "forbidden: rc.read" });
    if (path.startsWith("/api/rc/clients/")) return reply(200, { ok: true });
    return none();
  }
}
