/**
 * An Axe server for the tests, behind the app's own `fetch` and `WebSocket`:
 * the made-up chats of a small company that runs a booking service.
 */
import type { BotRun, Chat, ChatMessage } from "@axe-os/api-types";

const T0 = Date.parse("2026-12-28T09:41:00Z");
export const NOW = T0;
const at = (minutesAgo: number) => new Date(T0 - minutesAgo * 60_000).toISOString();
const person = (principal: string) => ({ principal, role: "member", joined_at: at(9999), last_read_seq: 0 });

export function chat(id: number, bots: string[], minutesAgo: number, more: Partial<Chat> = {}): Chat {
  return {
    id,
    kind: "direct",
    title: null,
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
  /** What becomes of the next sends: the answer or the message itself is lost, or it is refused. */
  sends: ("lose-answer" | "lose" | "refuse")[] = [];
  /** What becomes of the next presses: the press is made and its answer lost, or it is refused. */
  presses: ("lose-answer" | "refuse")[] = [];
  runs: BotRun[] = [run(9, "harbor", "axe_chat:21", 6, { ended_at: null, live: true, current_activity: "Reading the slow query log" } as never), run(8, "harbor", "axe_chat:2", 20), run(7, "harbor", "background", 90, { ok: false, exit_code: 1 } as never)];
  /** Open sockets carry nothing any more and never close, as after a change of network. */
  mute = false;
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
          const last = Math.max(0, ...server.messages.map((m) => m.id));
          server.send(me, { type: "hello", protocol: 2, min_protocol: 0, capabilities: ["chat_ws_user", "chat_threads"], server_version: server.version, principal: "owner", last });
          const after = /[?&]after=(\d+)/.exec(url)?.[1];
          if (after) for (const m of server.messages) if (m.id > Number(after)) server.send(me, { type: "message", chat_id: m.chat_id, message: m });
          server.send(me, { type: "ready", last });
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

  private send(to: (typeof this.sockets)[number], frame: unknown) {
    if (!this.mute) to.ws.onmessage?.({ data: JSON.stringify(frame) });
  }

  /** A new message, to the sockets that are open. */
  post(m: ChatMessage) {
    this.messages.push(m);
    for (const s of this.open) this.send(s, { type: "message", chat_id: m.chat_id, message: m });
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

  private async answer(url: string, init: { method: string; headers: Record<string, string>; body?: string }) {
    this.requests.push({ ...init, url });
    if (!this.up || !url.startsWith(`${this.origin}/`)) throw new TypeError("Network request failed");
    const [path, query = ""] = url.slice(this.origin.length).split("?");
    const reply = (status: number, body: unknown) => ({ ok: status < 400, status, text: async () => (typeof body === "string" ? body : JSON.stringify(body)) });
    if (path === "/healthz") return reply(200, "ok");
    if (init.headers.authorization !== `Bearer ${this.key}`) return reply(401, { error: "unauthorized" });
    if (path === "/api/version") return reply(200, { version: this.version, protocol: 6, min_protocol: 0, capabilities: ["chat_ws_user", "chat_threads"] });
    if (path === "/api/bots") return reply(200, this.bots.map((name) => ({ name, agent: "claude", state: "active", archived: false, live_run: null })));
    if (path === "/api/chats") {
      const parent = Number(/parent_chat_id=(\d+)/.exec(query)?.[1] ?? 0);
      const q = new URLSearchParams(query);
      const words = q.get("q")?.toLowerCase() ?? "";
      const chats = this.chats
        .filter((c) => (parent ? c.parent_chat_id === parent : true) && (q.get("archived") === "true" || !c.archived_at) && (c.title ?? "").toLowerCase().includes(words))
        .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
      const last = (c: Chat) => Math.max(0, ...this.messages.filter((m) => m.chat_id === c.id).map((m) => m.id)) || null;
      return reply(200, { chats: chats.map((c) => ({ ...c, last_message: last(c) })), next: null });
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
      return reply(200, this.runs.filter((r) => (!q.get("bot") || r.bot === q.get("bot")) && (!q.get("context") || r.context === q.get("context"))));
    }
    if (/^\/api\/chats\/\d+\/read$/.test(path)) return reply(200, {});
    return reply(404, { error: "not found" });
  }
}
