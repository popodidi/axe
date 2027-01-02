/**
 * What a server of the tests says of everything but chats: bots and their
 * settings, pins, tasks, runs, docs, files, nodes and search. The shared
 * models (crates/axe-model) have none of these as a client sees them, so
 * these are samples, and what a change does to them is written here by hand.
 * Chats, messages, threads and presses come from the models (server.ts).
 */
import type { DocComment, BotDetail, BotRun, InboxGroup, NewBot, NodeSample, NodeSummary, Pin, PinSize, RoutineRun, RoutineSummary, RuntimeReport, SearchItem, Service } from "@axe-os/api-types";

const T0 = Date.parse("2026-12-28T09:41:00Z");
export const NOW = T0;
export const at = (minutesAgo: number) => new Date(T0 - minutesAgo * 60_000).toISOString();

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

export type Init = { method: string; headers: Record<string, string>; body?: string };
export type Reply = (status: number, body: unknown) => object;

export abstract class Things {
  /** Something these topics name changed. */
  abstract touch(...topics: string[]): void;
  /** The network breaks here. */
  protected abstract breaks(): never;
  /** What these have to do with chats. */
  protected abstract stopped(bot: string, context?: string): void;
  protected abstract renamed(from: string, to: string): void;

  bots = ["ledger", "harbor", "scout", "front-desk"];
  /** What the server knows of a bot beside its name. */
  about: Record<string, Partial<BotDetail> & { backup?: string; queued?: number; next_wake?: string; allowed_nodes?: string[]; telegram?: string }> = {
    harbor: { agent: "claude-1", backup: "codex-1", identity: "Runs the web shop: orders, stock and the calendar.", conduct: "Ask before anything customers see changes.", queued: 1, next_wake: new Date(T0 + 40 * 60_000).toISOString(), telegram: "harbor_shop_bot" },
  };
  /** What becomes of the next changes of a bot, in their order; `lose`: the connection breaks before the server has it. */
  changes: ("lose" | { status: number; error: string })[] = [];
  /** The bot routes this server does not have, by their last part. */
  lacks: string[] = [];
  goals = [{ id: 1, name: "faster-checkout", state: "active", owner: "bot:harbor", intent: "Checkout answers in under half a second, also on a Saturday.", deadline: null, budget_cost_week: 20, budget_attention_week: 4, budget: { cost_spent: 12.4, cost_week: 20, attention_spent: 1, attention_week: 4 }, labels: [], bots: ["harbor"], created_at: at(9000), updated_at: at(60) }];
  routines: RoutineSummary[] = [{ id: 5, name: "evening-check", cron: "0 18 * * *", timezone: "UTC", title: "Check the day's orders", owner: "bot:harbor", labels: [], enabled: true, archived: false, next_at: (T0 + 8 * 3_600_000) / 1000, latest_task: 418, created_at: at(9000), updated_at: at(60) }];
  asks = [
    { id: "e-419", kind: "escalation", task: 419, bot: "harbor", at: at(35), category: "decision", question: "Should groups get the school rate?", rating: null },
    { id: "c-41", kind: "card", task: 418, bot: "ledger", at: at(1800), category: "confirm", question: "Send the reminder today?", rating: null },
  ];
  /** What each bot cost in a week. */
  costs: Record<string, number> = { harbor: 12.4, ledger: 3.1 };
  /** The bots this key may not write to. */
  unreachable: string[] = [];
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
  /** Each run's log lines, by `bot/90`. */
  logs: Record<string, string[]> = {
    "task/77": [said(19, "I time the calendar on a copy.")],
    "bot/90": [said(5, "I build the index on staging."), step(4, "t1", "psql -f index.sql", "Start the index build"), result(4, "t1", "CREATE INDEX")],
  };
  /** The home screen's pins; null: an older server, which has no such list. */
  pins: Pin[] | null = null;
  /** The owner's Inbox groups; null: an older server, which has no Inbox. */
  inbox: InboxGroup[] | null = null;
  /** Archived Inbox groups. */
  archivedInbox: InboxGroup[] = [];
  /** Each service's recent log text, by name. */
  serviceLogs: Record<string, string> = {};
  /** Each routine's recent task firings, by routine id. */
  routineTasks: Record<number, RoutineRun[]> = {};
  /** Why the next changes of the pins are refused, in their order. */
  pinRefusals: { status: number; error: string }[] = [];
  docs: Record<string, { content?: string; content_type?: string; kind?: string; /** Who wrote it first. */ author?: string; files?: { path: string; content: string }[] }> = {
    "ops/slow-checkout.md": { content: "---\ntitle: Saturday’s slow checkout\n---\n\n# Saturday’s slow checkout\n\nIt took 6.8 s. The work is task 418: [open it](task:418).\n\n## What changed\n\nWe added an index for bookings by date.\n\n## Next Saturday\n\nCheck the time again at noon." },
    "ops/release.md": { content: "# Release\n\n- [ ] The calendar fix is live\n\nWatch [the site](https://example.com/status)." },
    "ops/hostile.html": { content: "<h1>Report</h1>", content_type: "text/html" },
    "ops/totals.csv": { content: "Day,Seconds\nSat,6.8\nSun,0.4", content_type: "text/csv" },
  };
  comments: DocComment[] = [{
    id: 1, path: "ops/slow-checkout.md", version: "v2", kind: "line", state: "open",
    anchor: { quote: "It took 6.8 s." }, placement: { status: "anchored", version: "v2" },
    body: "When did you measure this?", author: "bot:scout", created_at: at(6), updated_at: at(6), replies: [],
  }];
  blobs: Record<string, string | Uint8Array> = { [SHA.chart]: "png", [SHA.note]: "Ring the school first.", [SHA.zip]: "zip", [SHA.page]: "<h1>Totals</h1>" };
  /** Desktops connected for remote control; null: this key may not ask. */
  desktops: { client_id: string; name: string; enabled: boolean }[] | null = [{ client_id: "mac-1", name: "Studio Mac", enabled: true }];
  /** What a search finds beside chats, and the kinds this key may not read. */
  items: SearchItem[] = [];
  denied: string[] = [];

  /** The pins changed, by this phone or another. */
  setPins(pins: Pin[]) {
    this.pins = pins;
    this.touch("pins");
  }

  /** The Inbox changed, by this phone or another. */
  setInbox(groups: InboxGroup[]) {
    this.inbox = groups;
    this.touch("inbox");
  }

  /** A bot as the list has it; its page has the rest too. */
  bot(name: string) {
    const live = this.botRuns.find((r) => r.bot === name && !r.ended_at);
    const { identity: _i, conduct: _c, telegram: _t, ...about } = this.about[name] ?? {};
    return { name, agent: "claude", state: "active", archived: false, live_run: live?.id ?? null, ...about };
  }

  /** Reads or changes one bot, or makes one. */
  private changeBot(name: string | undefined, what: string | undefined, init: Init, reply: Reply) {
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
      this.breaks();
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
        this.renamed(name!, to);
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
      this.stopped(name!);
    }
    this.touch("bots", "chats", "runs");
    return reply(200, said);
  }

  /** Tasks, runs, docs, files and connected Desktops. */
  protected thing(path: string, q: URLSearchParams, init: Init, reply: Reply) {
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
    if (path === "/api/search") {
      const words = q.get("q")?.toLowerCase() ?? "";
      const kinds = q.get("kinds")!.split(",");
      const found = this.items.filter((i) => kinds.includes(i.kind) && !this.denied.includes(i.kind) && `${i.title} ${i.path_or_id} ${i.subtitle}`.toLowerCase().includes(words));
      const facets = Object.fromEntries(kinds.map((k) => [k, { status: this.denied.includes(k) ? "denied" : "ok", has_more: false, next_cursor: null, hint: null }]));
      return reply(200, { q: q.get("q"), items: found, facets, next_cursor: null });
    }
    if (path === "/api/bots" && init.method === "GET") return reply(200, this.bots.map((name) => this.bot(name)));
    const bot = /^\/api\/bots(?:\/([^/]+)(?:\/(channels|pause|resume|stop|rename|archive))?)?$/.exec(path);
    if (bot && !(bot[2] === "stop" && JSON.parse(init.body || "{}").context)) return this.changeBot(bot[1] && decodeURIComponent(bot[1]), bot[2], init, reply);
    if (path === "/api/bot-runs") return reply(200, this.botRuns.filter((r) => (!q.get("bot") || r.bot === q.get("bot")) && (!q.get("context") || r.context === q.get("context"))));
    if (path === "/api/rules") return reply(200, []);
    if (path === "/api/goals/faster-checkout/events") return reply(200, [{ id: 9, at: at(60), actor: "bot:harbor", kind: "observation", body: "Checkout now takes 0.3 seconds." }]);
    if (path === "/api/asks") return reply(200, this.asks.filter((a) => q.get("since") !== "24h" || a.at >= at(1440)));
    if (path === "/api/goals") return reply(200, this.goals.filter((g) => !q.get("bot") || g.bots.includes(q.get("bot")!)));
    if (path === "/api/inbox" && init.method === "GET") {
      if (!this.inbox) return none();
      const archived = q.get("archived") === "1" || q.get("archived") === "true";
      const source = archived ? this.archivedInbox : this.inbox;
      const groups = source.map((g) => ({
        ...g,
        events: g.events.slice(0, 5),
        more: g.more || g.events.length > 5,
      }));
      const count = this.inbox.filter((g) => g.new > 0 || g.waiting).length;
      return reply(200, { count, groups, next: null });
    }
    if (path === "/api/inbox/events" && init.method === "GET") {
      if (!this.inbox) return none();
      const key = q.get("group") ?? "";
      const before = q.get("before") ? Number(q.get("before")) : null;
      const archived = q.get("archived") === "1" || q.get("archived") === "true";
      const g = (archived ? this.archivedInbox : this.inbox).find((x) => x.group === key);
      if (!g) return reply(200, { group: key, events: [], next: null });
      const filtered = before !== null ? g.events.filter((e) => e.id < before) : g.events;
      const page = filtered.slice(0, 20);
      return reply(200, { group: key, events: page, next: filtered.length > 20 ? page[page.length - 1]!.id : null });
    }
    if (path === "/api/inbox/read" && init.method === "POST") {
      if (!this.inbox) return none();
      const body = JSON.parse(init.body || "{}") as { group?: string; all?: boolean; upto?: number };
      const upto = typeof body.upto === "number" ? body.upto : Number.MAX_SAFE_INTEGER;
      let read = 0;
      for (const g of this.inbox) {
        if (!body.all && g.group !== body.group) continue;
        for (const e of g.events) {
          if (e.id <= upto && !e.read_at) {
            e.read_at = at(0);
            read++;
          }
        }
        g.new = g.events.filter((e) => !e.read_at).length;
      }
      this.touch("inbox");
      return reply(200, { read });
    }
    if (path === "/api/inbox/archive" && init.method === "POST") {
      if (!this.inbox) return none();
      const body = JSON.parse(init.body || "{}") as { group: string; upto?: number };
      const upto = typeof body.upto === "number" ? body.upto : Number.MAX_SAFE_INTEGER;
      const idx = this.inbox.findIndex((g) => g.group === body.group);
      if (idx < 0) return reply(200, { group: body.group, archived: [], read: [] });
      const g = this.inbox[idx]!;
      const archivedIds: number[] = [];
      const readIds: number[] = [];
      const remaining: InboxGroup["events"] = [];
      const moved: InboxGroup["events"] = [];
      for (const e of g.events) {
        if (e.id <= upto) {
          archivedIds.push(e.id);
          if (!e.read_at) {
            readIds.push(e.id);
            e.read_at = at(0);
          }
          e.archived_at = at(0);
          moved.push(e);
        } else {
          remaining.push(e);
        }
      }
      if (remaining.length === 0) {
        this.inbox.splice(idx, 1);
      } else {
        g.events = remaining;
        g.new = remaining.filter((e) => !e.read_at).length;
      }
      if (moved.length > 0) {
        const existingArch = this.archivedInbox.find((x) => x.group === body.group);
        if (existingArch) {
          existingArch.events = [...moved, ...existingArch.events].sort((a, b) => b.id - a.id);
        } else {
          this.archivedInbox.unshift({ ...g, waiting: false, new: 0, events: moved, more: false });
        }
      }
      this.touch("inbox");
      return reply(200, { group: body.group, archived: archivedIds, read: readIds });
    }
    if (path === "/api/inbox/unarchive" && init.method === "POST") {
      if (!this.inbox) return none();
      const body = JSON.parse(init.body || "{}") as { group: string; archived?: number[]; read?: number[] };
      const idx = this.archivedInbox.findIndex((g) => g.group === body.group);
      if (idx < 0) return reply(200, { unarchived: 0, unread: 0 });
      const arch = this.archivedInbox[idx]!;
      const archSet = body.archived ? new Set(body.archived) : null;
      const readSet = body.read ? new Set(body.read) : new Set<number>();
      const restored: InboxGroup["events"] = [];
      const stayed: InboxGroup["events"] = [];
      let unreadCount = 0;
      for (const e of arch.events) {
        if (!archSet || archSet.has(e.id)) {
          e.archived_at = null;
          if (readSet.has(e.id)) {
            e.read_at = null;
            unreadCount++;
          }
          restored.push(e);
        } else {
          stayed.push(e);
        }
      }
      if (stayed.length === 0) this.archivedInbox.splice(idx, 1);
      else arch.events = stayed;
      if (restored.length > 0) {
        const existing = this.inbox.find((x) => x.group === body.group);
        if (existing) {
          existing.events = [...restored, ...existing.events].sort((a, b) => b.id - a.id);
          existing.new = existing.events.filter((e) => !e.read_at).length;
        } else {
          this.inbox.unshift({
            ...arch,
            events: restored,
            new: restored.filter((e) => !e.read_at).length,
          });
        }
      }
      this.touch("inbox");
      return reply(200, { unarchived: restored.length, unread: unreadCount });
    }
    if (path === "/api/inbox/unread" && init.method === "POST") {
      if (!this.inbox) return none();
      const body = JSON.parse(init.body || "{}") as { group: string };
      const g = this.inbox.find((x) => x.group === body.group);
      if (!g || g.events.length === 0) return reply(200, { unread: 0 });
      g.events[0]!.read_at = null;
      g.new = g.events.filter((e) => !e.read_at).length;
      this.touch("inbox");
      return reply(200, { unread: 1 });
    }
    if (path === "/api/routines") return reply(200, this.routines.filter((r) => !q.get("owner") || r.owner === q.get("owner")));
    const routineTasks = /^\/api\/routines\/(\d+)\/tasks$/.exec(path);
    if (routineTasks) return reply(200, this.routineTasks[Number(routineTasks[1])] ?? []);
    if (path === "/api/tunnels") return reply(200, []);
    if (path === "/api/stats/history") return reply(200, { events: [], runs: this.taskRuns });
    if (path === "/api/stats/attention") {
      const buckets = Array.from({ length: 14 }, (_, i) => ({ interactions: q.get("bot") ? i % 3 : i % 5, asks: i % 2 }));
      return reply(200, { series: { buckets } });
    }
    if (path === "/api/stats/cost") {
      const start = Date.parse(q.get("since") ?? "") / 1000;
      if (Number.isFinite(start)) {
        const buckets = Array.from({ length: 14 }, (_, i) => {
          const cost = [2, 3, 1, 5, 4, 2, 1.5][i % 7]!;
          return { start: start + i * 86400, cost, runs: 4, splits: { owner: { harbor: cost / 2, ledger: cost / 2 }, model: { Sonnet: cost } } };
        });
        return reply(200, { total: { cost: 37, runs: 56 }, series: { buckets } });
      }
      const part = { "24h": 0.2, "7d": 1, "30d": 4 }[q.get("since") ?? "7d"] ?? 1;
      const rows = Object.entries(this.costs).map(([key, cost]) => ({ key, cost: cost * part, runs: Math.round(9 * part) }));
      const total = { cost: rows.reduce((n, r) => n + r.cost, 0), runs: rows.reduce((n, r) => n + r.runs, 0) };
      const days = q.get("since") === "30d" ? 30 : 7;
      const buckets = Array.from({ length: days }, (_, i) => {
        const end = T0 / 1000 - (days - 1 - i) * 86400;
        const cost = days === 30 && i >= 28 ? 0 : [1.25, 2, 1.75, 3.5, 2.25, 1, 3.75][i % 7];
        return { start: end - 86400, end, runs: cost ? [2, 2, 2, 2, 3, 3, 4][i % 7] : 0, cost };
      });
      const by = (names: string[]) => rows.map((r, i) => ({ ...r, key: names[i] ?? r.key }));
      return reply(200, {
        total,
        breakdowns: { bot: rows, owner: rows, agent: by(["claude-1", "codex-1"]), model: by(["Sonnet", "Mini"]) },
        ...(q.has("step_days") ? { series: { buckets } } : {}),
      });
    }
    if (path === "/api/nodes") return reply(200, this.nodes);
    if (path === "/api/node/metrics") return reply(200, { current: this.loads[q.get("node")!] ?? null, points: [] });
    if (path === "/api/runtimes") return reply(200, { runtimes: this.nodes.length && q.get("node") !== this.nodes[0].name ? [] : this.runtimes, harnesses: [] });
    if (path === "/api/services") return reply(200, this.services.filter((s) => !q.get("owner") || `bot:${s.bot}` === q.get("owner")));
    const svcLog = /^\/api\/services\/([^/]+)\/logs$/.exec(path);
    if (svcLog) {
      const name = decodeURIComponent(svcLog[1]!);
      return reply(200, { text: this.serviceLogs[name] ?? "" });
    }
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
      this.stopped(stop[1]!, context);
      return reply(200, {});
    }
    if (path === "/api/docs/comments") {
      if (init.method === "GET") return reply(200, { version: q.get("version"), comments: this.comments.filter((c) => c.path === q.get("path")) });
      const c: DocComment = { ...JSON.parse(init.body!), id: 1 + this.comments.length, state: "open", created_at: at(0), updated_at: at(0), author: "owner", replies: [] };
      this.comments.unshift(c);
      return reply(201, c);
    }
    const action = /^\/api\/docs\/comments\/(\d+)(?:\/(reply|resolve|reopen))?$/.exec(path);
    if (action) {
      const c = this.comments.find((c) => c.id === Number(action[1]));
      if (!c) return none();
      const body = JSON.parse(init.body!);
      if (init.method === "DELETE") {
        if (!body.reply) {
          this.comments = this.comments.filter((item) => item !== c);
          return reply(200, { removed: c.id, path: c.path });
        }
        c.replies = c.replies.filter((r) => r.id !== body.reply);
      } else {
        if (action[2] !== "reply") c.state = action[2] === "resolve" ? "resolved" : "open";
        c.replies.push({ id: c.replies.length + 1, kind: action[2]!, author: "owner", body: body.body ?? "", created_at: at(0) });
      }
      return reply(200, c);
    }
    if (path === "/api/docs/file") {
      if (q.get("path") === "ops/slow-checkout.md" && q.get("version") === "v1")
        return reply(200, { path: q.get("path"), kind: "file", version: "v1", content: "Before the index." });
      const doc = this.docs[q.get("path")!];
      return doc ? reply(200, { path: q.get("path"), kind: "file", version: q.get("version") ?? "v2", updated_at: at(11), ...doc }) : reply(404, { error: "no such doc" });
    }
    if (path === "/api/docs") {
      const under = q.get("prefix") ?? "";
      return reply(200, Object.keys(this.docs).filter((d) => !under || d === under || d.startsWith(`${under}/`)).map((d) => ({ path: d, size: 100, version: "v2", updated_at: at(11) })));
    }
    const { author } = this.docs[q.get("path")!] ?? {};
    if (path === "/api/docs/log" && author) return reply(200, [{ version: "v2", at: at(11), author: "owner" }, { version: "v1", at: at(400), author }]);
    if (path === "/api/docs/log") return reply(200, [{ version: "v2", at: at(11), author: "bot:harbor", message: "Record the fix" }, { version: "v1", at: at(400), author: "bot:scout", message: "First timings" }]);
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
