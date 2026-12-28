/**
 * Synthetic runs for the browser lab: a live bot run (`run:bot/9601`) a spec
 * can add steps to, one run per state without a log, and a long log
 * (`run:bot/9700`) served in pages as a node does. Nothing here is real.
 */
import type { BotRun, RunLogLine, RunLogQuery, RunLogReply, RunMeta } from "@axe-os/api-types";
import type { MockApi } from "../../src/test/mock-api";

const PAGE_LINES = 1000;
const PAGE_BYTES = 256 * 1024;

export class FakeLog {
  lines: RunLogLine[] = [];
  private end = 0;
  /** Step and message ids, unique across logs: one run may be written from several. */
  private static n = 0;
  constructor(public run: BotRun) {}

  add(rec: unknown, at: number): this {
    const text = JSON.stringify(rec);
    this.lines.push({ start: this.end, end: (this.end += text.length + 1), text, fragment: false, at });
    return this;
  }
  say(text: string, at: number): this {
    return this.add({ type: "assistant", message: { id: `m${FakeLog.n++}`, content: [{ type: "text", text }] } }, at);
  }
  think(thinking: string, at: number): this {
    return this.add({ type: "assistant", message: { id: `m${FakeLog.n++}`, content: [{ type: "thinking", thinking }] } }, at);
  }
  /** A step; without `output` it is still running. */
  step(name: string, input: unknown, at: number, output?: string, ms = 400, failed = false): this {
    const id = `t${FakeLog.n++}`;
    this.add({ type: "assistant", message: { id: `m${FakeLog.n}`, content: [{ type: "tool_use", id, name, input }] } }, at);
    return output === undefined ? this : this.result(id, output, at + ms, failed);
  }
  result(id: string, content: string, at: number, is_error = false): this {
    return this.add({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error }] } }, at);
  }

  reply(q?: RunLogQuery): RunLogReply {
    const all = this.lines;
    let from: number;
    let to: number;
    if (q?.after !== undefined) {
      from = all.findIndex((l) => l.start >= q.after!);
      if (from < 0) from = all.length;
      for (to = from; to < all.length && to - from < PAGE_LINES && all[to]!.end - (all[from]!.start ?? 0) <= PAGE_BYTES; ) to++;
    } else {
      to = q?.before === undefined ? all.length : all.findLastIndex((l) => l.end <= q.before!) + 1;
      for (from = to; from > 0 && to - from < PAGE_LINES && all[to - 1]!.end - all[from - 1]!.start <= PAGE_BYTES; ) from--;
    }
    const page = all.slice(from, to);
    const at = q?.after ?? q?.before ?? this.end;
    return {
      run: this.run,
      page: { generation: "g", start: page[0]?.start ?? at, end: page.at(-1)?.end ?? at, size: this.end, lines: page },
      log_complete: !!this.run.ended_at,
    };
  }
}

const botRun = (id: number, over: Partial<BotRun> = {}): BotRun => ({
  id,
  bot: "cos",
  agent: "claude-1",
  mode: "fresh",
  session_id: null,
  claim: "bot:x",
  started_at: new Date(Date.now() - 134_000).toISOString(),
  ended_at: null,
  exit_code: null,
  stop_reason: null,
  log_path: "/tmp/synthetic/run.log",
  current_activity: null,
  last_activity_at: null,
  live: true,
  dispatcher: "node:studio",
  context: "axe_chat:12",
  ...over,
});

const meta = (said: string, over: Partial<RunMeta> = {}): RunMeta => ({
  start: { runtime: "claude-1", harness: "claude-code", use: "claude-code:model-a:high" },
  wakes: { message: 1 },
  files: {
    times: true,
    prompt: { text: `Run 9601 (fresh). Wakes:\n- [message #41 10:00] ${said}\nFresh session. Your notes`, bytes: 14_336 },
    system_prompt: { text: "# Synthetic instructions\n\nKeep replies short.\n\n- Read the notes first.\n- Say what you will do.", bytes: 65_536 },
  },
  ...over,
});

/** `steps` steps with output like a day of work: mostly short, some long. */
export function longLog(run: BotRun, steps: number): FakeLog {
  const log = new FakeLog(run);
  const t0 = Date.parse(run.started_at);
  const out = (n: number) => Array.from({ length: n }, (_, i) => `src/module_${i % 40}/part_${i}.ts:${i * 3 + 1}: export const value_${i} = compute(${i});`).join("\n");
  for (let i = 0; i < steps; i++) {
    const at = t0 + i * 2000;
    if (i % 9 === 0) log.say(`Part ${i}: checking the **next group** of files.\n\n- \`module_${i % 40}\` is done\n- two are left`, at);
    if (i % 14 === 3) log.think(`Comparing group ${i} with the one before.`, at + 100);
    if (i % 3 === 0) log.step("Read", { file_path: `/work/src/module_${i % 40}/part_${i}.ts` }, at + 200, out(i % 10 === 0 ? 60 : 8), 90);
    else log.step("Bash", { command: `rg -n "value_${i}" src`, description: `Look for value ${i}` }, at + 200, out(i % 25 === 0 ? 120 : 5), 650, i % 40 === 7);
  }
  return log;
}

export function seedRuns(api: MockApi) {
  const live = new FakeLog(botRun(9601));
  const t = Date.now();
  live
    .step("Bash", { command: "axe chat send 'On it.'" }, t - 130_000, "sent", 400)
    .say("I will check how the list is built first, then look at what each row records.", t - 127_000)
    .step("Read", { file_path: "/work/src/runs-list.ts" }, t - 125_000, "export function runsList() {}\n", 100)
    .step("Bash", { command: 'rg -n "runs" src', description: "Search for the list's routes" }, t - 119_000, 'src/routes.ts:14: path: "/runs"\nsrc/routes.ts:50: path: "/runs/{id}/log"', 600)
    .think("The routes are there. Only the view is missing.", t - 98_000)
    .say("The server already has these logs. Only the view cannot open them yet.", t - 79_000)
    .step("Bash", { command: "npm test", description: "Run the list's tests" }, t - 2000);
  const long = longLog(botRun(9700, { started_at: new Date(t - 3 * 3600_000).toISOString() }), 6000);
  const done = longLog(botRun(9602, { live: false, exit_code: 0, stop_reason: "exit", started_at: "2026-12-18T08:00:00Z", ended_at: "2026-12-18T08:04:02Z" }), 40);
  const logs: Record<string, FakeLog> = { live, long, done };
  const usage: RunMeta["usage"] = { status: "ok", turns: 12, models: [{ model: "model-a", input: 2400, output: 8100, cache_read: 412_000, cache_write: 31_000, cost: 0.62 }] };
  for (const log of [live, long, done]) {
    api.runLogs.set(`bot:${log.run.id}`, (q) => ({ ok: true, value: log.reply(q) }));
    api.runMetas.set(`bot:${log.run.id}`, meta("Show me what the agent is doing while it works.", log.run.ended_at ? { usage } : {}));
  }
  const ended = { live: false, exit_code: 0, stop_reason: "exit", ended_at: new Date(t).toISOString() };
  api.runLogs.set("bot:9611", { run: botRun(9611, ended), pruned: true, unavailable: "Log pruned by the node's log retention" });
  api.runLogs.set("bot:9612", { run: botRun(9612, ended), unavailable: "Node unavailable", retryable: true });
  api.runLogs.set("bot:9613", { run: botRun(9613, { started_at: new Date(t).toISOString() }), unavailable: "Log not registered on this node" });
  for (const id of [9611, 9612, 9613]) api.runMetas.set(`bot:${id}`, meta("Tidy the list.", id === 9613 ? {} : { usage }));
  api.failing.set("run.log:bot:9614", { status: 403, error: "refused" });
  api.refs.set("chat:12", { ref: "chat:12", kind: "chat", id: "12", found: true, title: "Runs list", chat_kind: "group" });
  return logs;
}
