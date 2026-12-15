import { test, expect, type Page } from "@playwright/test";
import {
  Coverage,
  EventStreamMock,
  HTTP_FAULTS,
  HTTP_STATUS,
  HttpMock,
  Reply,
  STREAM_FAULTS,
  Scheduler,
  fc,
  httpCommits,
  httpFaultArb,
  mbtCommands,
  mbtConfig,
  runMbt,
  type HttpFault,
  type StreamFault,
} from "@axe-os/ui/testing";
import { timeLeft } from "../lib/channels";
import { mockBots } from "./bots-fixture";
import { taskListAnswer, tasks as fixtureTasks } from "./fixtures";

// The full-layer reference slice of the portal's model-based tests
// (axe-mbt.md; task 3538): the bot pane's Telegram card, a Control Plane
// workflow with an optimistic write (the option toggles, useOptimisticAction)
// and async server updates (the owner pairs, another client changes an
// option, all told over the change stream). Real components, hooks, API
// client and timers run in the built portal; only HTTP and SSE are mocked,
// with the shared transport mocks (@axe-os/ui/testing: HttpMock,
// EventStreamMock), and the page's clock is Playwright's, paused: time moves
// only when a step advances the Scheduler, which fires the page's timers
// (the 250 ms pending delay, the 15 s write timeout, the 3 s pairing poll,
// the 5 s poll while the stream is down, its 3 s reopen, the 1 s clock) and
// the held replies in one order. An independent model predicts the card
// after every step: its state chip, the toggles' values, busy and spinner,
// the note, the pairing link's time left and the stream status; once the
// card has read since the last server change it shows the server's state.
//
// AXE_MBT_CASES (default 40), AXE_MBT_SEED (replay), AXE_MBT_PATH +
// AXE_MBT_REPLAY (one shrunk case), AXE_MBT_REPORT (coverage report).

type ChState = "pairing" | "active" | "disabled";
type Ch = { state: ChState; ops: boolean; activity: boolean; paired: boolean };
type Key = "ops" | "activity";
type Write = {
  key: Key;
  value: boolean;
  fault: HttpFault;
  /** Virtual time sent; its reply is due at `due` (Infinity: it hangs). */
  at: number;
  due: number;
  timedOut: boolean;
};
type Model = {
  /** Virtual ms since the page loaded (the Scheduler's clock). */
  now: number;
  /** The server's channel (null: not connected). */
  server: Ch | null;
  /** What the card last read: what it shows. */
  seen: Ch | null;
  /** A server change the card has not read yet. */
  stale: StreamFault | null;
  /** The option toggle in flight (the card is busy until its reply). */
  write: Write | null;
  /** The card's note: text (or pattern) and whether it is an error. */
  note: { text: string | RegExp; error: boolean } | null;
  /** The pairing link's expiry (virtual ms), when the card holds one. */
  link: number | null;
  /** When the card started polling a pairing channel. */
  pairingSince: number | null;
  /** The change stream is down (the endpoint answers 503). */
  down: boolean;
};
type Real = { page: Page; srv: Srv; http: HttpMock; sse: EventStreamMock; sched: Scheduler; cov: Coverage };

const COMMAND = "cd web && npx playwright test tests/telegram.mbt.spec.ts";
// Pinned for pull requests: this seed and these cases reach the whole model.
const config = mbtConfig({ cases: 40, seed: 5 });
/** The page's clock while paused at load (the Scheduler's 0). */
const T0 = Date.parse("2026-12-15T09:00:00Z");
const PENDING_MS = 250;
const TIMEOUT_MS = 15000;
const PAIRING_POLL_MS = 3000;
const DOWN_POLL_MS = 5000;
const REOPEN_MS = 3000;
const LINK_MS = 600000;
const BOT = "ops-bot";
const TOKEN = "123456:SECRET-mbt-token";
const PAIR = "https://t.me/mbt_axe_bot?start=AbCdEf";
const CHANNELS = `/api/bots/${BOT}/channels`;
const TELEGRAM = `${CHANNELS}/telegram`;

const cov = new Coverage("portal telegram card (reference slice)", {
  states: ["none", "pairing", "active", "disabled", "active:writing", "active:timed_out", "stream:down", "stale"],
  transitions: [
    "connect",
    "owner_pairs",
    "other_client",
    "toggle",
    "advance",
    "abort_hung",
    "disable",
    "enable",
    "disconnect",
    "stream_drop",
    "stream_down",
    "stream_up",
  ],
  guards: ["toggle:idle", "connect:not_connected", "disable:active", "enable:disabled", "disconnect:connected"],
  invariants: [
    "chip_matches_model",
    "toggles_match_model",
    "busy_while_writing",
    "spinner_after_delay",
    "note_matches_model",
    "link_time_left",
    "stream_status_honest",
    "converges_to_server",
    "optimistic_shown_at_once",
  ],
  faults: [...HTTP_FAULTS, ...STREAM_FAULTS.map((f) => `sse_${f}`)],
});

const chipText = (s: Ch | null) =>
  !s ? "Not connected" : s.state === "pairing" ? "Pairing" : s.state === "active" ? "Active" : "Disabled";
const stateOf = (m: Model) => {
  const base = m.seen ? m.seen.state : "none";
  if (m.write && base === "active") return m.write.timedOut ? "active:timed_out" : "active:writing";
  return base;
};
const doneText = (key: Key, v: boolean) =>
  key === "ops" ? (v ? "Now the ops bot." : "No longer the ops bot.") : `Activity line ${v ? "on" : "off"}.`;
/** What a failed write's note says, by fault (web/lib/portal-write.ts `failure`). */
const errorNote = (f: HttpFault): RegExp =>
  f === "malformed"
    ? /^The server's reply could not be read\. Reload/
    : f === "network" || f === "timeout"
      ? /^Could not reach the server\. Check the connection/
      : new RegExp(`HTTP ${HTTP_STATUS[f]}`);

/** The card read the server: it shows it. */
function read(m: Model) {
  const was = m.seen?.state;
  m.seen = m.server && { ...m.server };
  if (m.seen?.state === "pairing" && was !== "pairing") m.pairingSince = m.now;
  if (m.seen?.state !== "pairing") {
    m.pairingSince = null;
    m.link = null;
  }
}
/** A read that catches the card up recovers the last unread change. */
function catchUp(m: Model, cov: Coverage) {
  read(m);
  if (m.stale) cov.fault(`sse_${m.stale}`, true);
  m.stale = null;
}
/** The toggle's reply arrived: the card notes it, reloads, and the hook reconciles. */
function settle(m: Model, cov: Coverage) {
  const w = m.write!;
  m.write = null;
  if (!w.timedOut) m.note = w.fault === "ok" ? { text: doneText(w.key, w.value), error: false } : { text: errorNote(w.fault), error: true };
  else m.note = { text: errorNote("timeout"), error: true };
  catchUp(m, cov);
  cov.fault(w.fault, true);
}
const ticks = (from: number, to: number, every: number, since = 0) =>
  Math.floor((to - since) / every) > Math.floor((from - since) / every);

/** What `ms` of virtual time does to the model (the same in every step). */
function elapse(m: Model, ms: number, cov: Coverage) {
  const end = m.now + ms;
  const w = m.write;
  if (w && !w.timedOut) {
    if (w.due <= end && w.due < w.at + TIMEOUT_MS) {
      m.now = w.due;
      settle(m, cov);
    } else if (w.at + TIMEOUT_MS <= end) {
      // The hook gives up: rolls back and says so; the card stays busy
      // until the hung request fails.
      w.timedOut = true;
      m.note = { text: "The request timed out.", error: true };
    }
  }
  if (m.stale) {
    const pairingPoll = m.seen?.state === "pairing" && m.pairingSince !== null && ticks(m.now, end, PAIRING_POLL_MS, m.pairingSince);
    const downPoll = m.down && ticks(m.now, end, DOWN_POLL_MS);
    if (pairingPoll || downPoll) {
      m.now = end;
      catchUp(m, cov);
    }
  } else if (m.seen?.state === "pairing" && m.pairingSince !== null && ticks(m.now, end, PAIRING_POLL_MS, m.pairingSince)) {
    read(m);
  }
  m.now = end;
}

const card = (page: Page) => page.locator("#bot-detail").getByRole("region", { name: "Telegram" });
const toggle = (page: Page, key: Key) => card(page).getByLabel(key === "ops" ? /Ops bot/ : /Activity line/);
const liveDot = (page: Page) => page.locator("#app-nav span[data-live]");

/** The card matches the model (after every step). */
async function check(m: Model, r: Real) {
  const { page, cov } = r;
  const c = card(page);
  const s = m.seen;
  if (!s) {
    await expect(c.getByLabel("Bot token")).toBeVisible();
    await expect(c.locator("h3 + div")).toHaveText("Not connected");
    // The Connect form shows the last error only.
    if (m.note?.error) await expect(c.getByRole("alert")).toHaveText(m.note.text);
    else await expect(c.getByRole("alert")).toHaveCount(0);
  } else {
    await expect(c.locator("h3 + div")).toHaveText(chipText(s));
  }
  cov.invariant("chip_matches_model");

  if (s?.state === "active") {
    for (const key of ["ops", "activity"] as Key[]) {
      const box = toggle(page, key);
      const w = m.write;
      const shown = w && w.key === key && !w.timedOut ? w.value : s[key];
      if (shown) await expect(box).toBeChecked();
      else await expect(box).not.toBeChecked();
      // The card is busy (every control disabled) until the reply.
      if (w) await expect(box).toBeDisabled();
      else await expect(box).toBeEnabled();
      const spinning = !!w && w.key === key && !w.timedOut && m.now - w.at >= PENDING_MS;
      if (spinning) await expect(box).toHaveAttribute("aria-busy", "true");
      else await expect(box).not.toHaveAttribute("aria-busy", "true");
      if (spinning) cov.invariant("spinner_after_delay");
    }
    cov.invariant("toggles_match_model");
    if (m.write) cov.invariant("busy_while_writing");
  } else {
    await expect(c.getByLabel(/Ops bot/)).toHaveCount(0);
  }

  // The note: shown under the card unless it is not connected (the Connect
  // form shows only its errors).
  if (s) {
    const status = c.locator(':scope > [role="status"], :scope > [role="alert"]');
    if (m.note) {
      const el = c.getByRole(m.note.error ? "alert" : "status").last();
      await expect(el).toHaveText(m.note.text);
    } else {
      await expect(status).toHaveCount(0);
    }
    cov.invariant("note_matches_model");
  }

  if (s?.state === "pairing") {
    const pairing = c.getByLabel("Pairing");
    // The page's clock ticks once a second.
    const left = m.link !== null ? timeLeft(new Date(T0 + m.link).toISOString(), T0 + Math.floor(m.now / 1000) * 1000) : null;
    if (left && left !== "expired") await expect(pairing).toContainText(`valid for ${left}`);
    else if (left === "expired") await expect(pairing).toContainText("The pairing link expired.");
    else await expect(pairing).toContainText("Waiting for the owner to pair");
    cov.invariant("link_time_left");
  }

  await expect(liveDot(page)).toHaveAttribute("title", m.down ? "Reconnecting · polling 5s" : "Live · SSE");
  cov.invariant("stream_status_honest");

  // The model's server is the mock's (writes commit exactly when predicted).
  expect(m.server).toEqual(r.srv.ch);
  if (!m.stale && !m.write) {
    expect(m.seen).toEqual(m.server);
    cov.invariant("converges_to_server");
  }
}

abstract class Step implements fc.AsyncCommand<Model, Real> {
  abstract name: string;
  abstract check: (m: Readonly<Model>) => boolean;
  abstract act(m: Model, r: Real): Promise<void>;
  async run(m: Model, r: Real) {
    const from = stateOf(m);
    try {
      await this.act(m, r);
      r.cov.transition(from, this.name, stateOf(m));
      if (m.down) r.cov.state("stream:down");
      if (m.stale) r.cov.state("stale");
      await check(m, r);
    } catch (e) {
      // The mock's last requests explain most failures.
      if (e instanceof Error) e.message += `\nLast requests: ${r.http.log.slice(-8).join(" | ")}`;
      throw e;
    }
  }
  toString() {
    return this.name;
  }
}

/** Advances the page and the mocks by `ms` of virtual time. */
class Advance extends Step {
  name = "advance";
  constructor(readonly ms: number) {
    super();
  }
  check = () => true;
  async act(m: Model, { sched, cov }: Real) {
    elapse(m, this.ms, cov);
    await sched.advance(this.ms);
  }
  toString() {
    return `advance(${this.ms})`;
  }
}

/** Fails the hung request once it has reached the mock. */
async function abortWhenHung(http: HttpMock) {
  await expect.poll(() => http.pending().length).toBe(1);
  await http.abortHung();
}

/** Not connected: paste a token and Connect (the reply carries the pairing link). */
class Connect extends Step {
  name = "connect";
  constructor(readonly fault: HttpFault) {
    super();
  }
  check = (m: Readonly<Model>) => !m.write;
  async act(m: Model, { page, http, cov }: Real) {
    cov.guard("connect:not_connected", !m.seen);
    if (m.seen) {
      await expect(card(page).getByLabel("Bot token")).toHaveCount(0);
      return;
    }
    http.plan({ method: "PUT", path: TELEGRAM }, { fault: this.fault });
    const c = card(page);
    await c.getByLabel("Bot token").fill(TOKEN);
    await c.getByRole("button", { name: "Connect" }).click();
    if (this.fault === "timeout") await abortWhenHung(http);
    if (httpCommits(this.fault)) m.server = { state: "pairing", ops: false, activity: false, paired: false };
    // A pairing reply names nothing: the link is the note (malformed: none).
    if (this.fault === "ok") {
      m.note = null;
      catchUp(m, cov);
      m.link = m.now + LINK_MS;
    } else {
      // The error shows in the Connect form, or under a committed connect's pairing card.
      m.note = { text: errorNote(this.fault), error: true };
      catchUp(m, cov);
    }
    cov.fault(this.fault, true);
  }
  toString() {
    return `connect(${this.fault})`;
  }
}

/** The owner taps Start: the server pairs the channel, told over the stream. */
class OwnerPairs extends Step {
  name = "owner_pairs";
  constructor(readonly fault: StreamFault) {
    super();
  }
  check = (m: Readonly<Model>) => m.server?.state === "pairing";
  act = (m: Model, r: Real) =>
    push(m, r, this.fault, (c) => ({ ...c, state: "active", paired: true }));
  toString() {
    return `owner_pairs(${this.fault})`;
  }
}

/** Another client (the CLI, another tab) flips an option on the server. */
class OtherClient extends Step {
  name = "other_client";
  constructor(
    readonly key: Key,
    readonly fault: StreamFault,
  ) {
    super();
  }
  check = (m: Readonly<Model>) => m.server?.state === "active";
  act = (m: Model, r: Real) =>
    push(m, r, this.fault, (c) => ({ ...c, [this.key]: !c[this.key] }));
  toString() {
    return `other_client(${this.key}, ${this.fault})`;
  }
}

/** A server change, then its change event with a stream fault. */
async function push(m: Model, { page, sse, srv, cov }: Real, fault: StreamFault, change: (c: Ch) => Ch) {
  m.server = change(m.server!);
  srv.ch = change(srv.ch!);
  const opened = sse.opened;
  const told = sse.deliver(fault, [
    { event: "change", data: `{"seq":${sse.opened * 1000 + 1}}` },
    { event: "change", data: `{"seq":${sse.opened * 1000 + 2}}` },
  ]);
  if (fault === "disconnect" && !m.down) {
    // EventSource reconnects by itself; the stream reopening reloads.
    await expect.poll(() => sse.opened).toBeGreaterThan(opened);
    await expect(liveDot(page)).toHaveAttribute("title", "Live · SSE");
    catchUp(m, cov);
    cov.fault("sse_disconnect", true);
    return;
  }
  if (fault === "unavailable" && !m.down) {
    await goneDown(m, page);
    m.stale = m.stale ?? "unavailable";
    return;
  }
  if (told) {
    catchUp(m, cov);
    cov.fault(`sse_${fault}`, true);
  } else {
    m.stale = m.stale ?? fault;
  }
}

async function goneDown(m: Model, page: Page) {
  await expect(liveDot(page)).toHaveAttribute("title", "Reconnecting · polling 5s");
  m.down = true;
}

/** An option toggle: shown at once, written optimistically, answered with `fault` after `latency`. */
class Toggle extends Step {
  name = "toggle";
  constructor(
    readonly key: Key,
    readonly fault: HttpFault,
    readonly latency: number,
  ) {
    super();
  }
  check = (m: Readonly<Model>) => m.seen?.state === "active";
  async act(m: Model, { page, http, cov }: Real) {
    const box = toggle(page, this.key);
    cov.guard("toggle:idle", !m.write);
    if (m.write) {
      await expect(box).toBeDisabled();
      return;
    }
    const value = !m.seen![this.key];
    http.plan({ method: "PATCH", path: TELEGRAM }, { fault: this.fault, latency: this.latency });
    await box.click();
    if (httpCommits(this.fault)) m.server = { ...m.server!, [this.key]: value };
    m.write = {
      key: this.key,
      value,
      fault: this.fault,
      at: m.now,
      due: this.fault === "timeout" ? Infinity : m.now + this.latency,
      timedOut: false,
    };
    m.note = null;
    if (this.latency === 0 && this.fault !== "timeout") settle(m, cov);
    else {
      await expect.poll(() => http.pending().length).toBe(1);
      // Before any reply: the press shows at once.
      if (value) await expect(box).toBeChecked();
      else await expect(box).not.toBeChecked();
      cov.invariant("optimistic_shown_at_once");
    }
  }
  toString() {
    return `toggle(${this.key}, ${this.fault}, ${this.latency}ms)`;
  }
}

/** The hung write's connection finally fails (after the hook gave up, or before). */
class AbortHung extends Step {
  name = "abort_hung";
  check = (m: Readonly<Model>) => m.write?.fault === "timeout";
  async act(m: Model, { http, cov }: Real) {
    await http.abortHung();
    m.write!.timedOut = true;
    settle(m, cov);
  }
}

/** Disable or Enable (a plain write: busy, then the server's answer). */
class SetEnabled extends Step {
  constructor(
    readonly enabled: boolean,
    readonly fault: HttpFault,
  ) {
    super();
  }
  name = this.enabled ? "enable" : "disable";
  check = (m: Readonly<Model>) => !m.write && !!m.seen;
  async act(m: Model, { page, http, cov }: Real) {
    const ok = this.enabled ? m.seen!.state === "disabled" : m.seen!.state !== "disabled";
    cov.guard(this.enabled ? "enable:disabled" : "disable:active", ok);
    const button = card(page).getByRole("button", { name: this.enabled ? "Enable" : "Disable", exact: true });
    if (!ok) {
      await expect(button).toHaveCount(0);
      return;
    }
    http.plan({ method: "PATCH", path: TELEGRAM }, { fault: this.fault });
    await button.click();
    if (this.fault === "timeout") await abortWhenHung(http);
    if (httpCommits(this.fault))
      m.server = { ...m.server!, state: this.enabled ? (m.server!.paired ? "active" : "pairing") : "disabled" };
    m.note =
      this.fault === "ok"
        ? { text: this.enabled ? "Enabled." : "Disabled; its poller stopped.", error: false }
        : { text: errorNote(this.fault), error: true };
    catchUp(m, cov);
    cov.fault(this.fault, true);
  }
  toString() {
    return `${this.name}(${this.fault})`;
  }
}

/** Disconnect…, confirmed. */
class Disconnect extends Step {
  name = "disconnect";
  constructor(readonly fault: HttpFault) {
    super();
  }
  check = (m: Readonly<Model>) => !m.write;
  async act(m: Model, { page, http, cov }: Real) {
    cov.guard("disconnect:connected", !!m.seen);
    const c = card(page);
    if (!m.seen) {
      await expect(c.getByRole("button", { name: "Disconnect…" })).toHaveCount(0);
      return;
    }
    http.plan({ method: "DELETE", path: TELEGRAM }, { fault: this.fault });
    await c.getByRole("button", { name: "Disconnect…" }).click();
    await c.getByRole("button", { name: /^Disconnect @/ }).click();
    if (this.fault === "timeout") await abortWhenHung(http);
    if (httpCommits(this.fault)) m.server = null;
    m.note = this.fault === "ok" ? { text: "Disconnected.", error: false } : { text: errorNote(this.fault), error: true };
    catchUp(m, cov);
    cov.fault(this.fault, true);
  }
  toString() {
    return `disconnect(${this.fault})`;
  }
}

/** The stream's connection drops: EventSource reconnects and the page reloads. */
class StreamDrop extends Step {
  name = "stream_drop";
  check = (m: Readonly<Model>) => !m.down;
  async act(m: Model, { page, sse, cov }: Real) {
    const opened = sse.opened;
    sse.disconnect();
    await expect.poll(() => sse.opened).toBeGreaterThan(opened);
    await expect(liveDot(page)).toHaveAttribute("title", "Live · SSE");
    catchUp(m, cov);
  }
}

/** The stream's endpoint answers 503 (a proxy while the server restarts). */
class StreamDown extends Step {
  name = "stream_down";
  check = (m: Readonly<Model>) => !m.down;
  async act(m: Model, { page, sse }: Real) {
    sse.down();
    await goneDown(m, page);
  }
}

/** The endpoint is back: the page reopens the stream (every 3 s of its clock) and reloads. */
class StreamUp extends Step {
  name = "stream_up";
  check = (m: Readonly<Model>) => m.down;
  async act(m: Model, { page, sse, sched, cov }: Real) {
    sse.up();
    const opened = sse.opened;
    for (let i = 0; i < 4 && sse.opened === opened; i++) {
      elapse(m, REOPEN_MS, cov);
      await sched.advance(REOPEN_MS);
      await expect.poll(() => sse.opened, { timeout: 2000 }).toBeGreaterThan(opened).catch(() => {});
    }
    expect(sse.opened).toBeGreaterThan(opened);
    await expect(liveDot(page)).toHaveAttribute("title", "Live · SSE");
    m.down = false;
    const was = m.stale;
    catchUp(m, cov);
    if (was !== "unavailable") cov.fault("sse_unavailable", true);
  }
}

const keys = fc.constantFrom<Key>("ops", "activity");
const streamFault = fc.constantFrom(...STREAM_FAULTS);
const commands = [
  fc.constantFrom(100, 300, 1000, 3000, 5000, 16000, 61000).map((ms) => new Advance(ms)),
  httpFaultArb({ ok: 3 }).map((f) => new Connect(f)),
  streamFault.map((f) => new OwnerPairs(f)),
  fc.tuple(keys, streamFault).map(([k, f]) => new OtherClient(k, f)),
  // The optimistic write is the slice's subject: weighed up, with hangs
  // often enough that the hook's timeout and the late failure both run.
  fc
    .tuple(keys, httpFaultArb({ ok: 3 }), fc.constantFrom(0, 100, 400, 2000))
    .map(([k, f, l]) => new Toggle(k, f, l)),
  fc
    .tuple(keys, httpFaultArb({ ok: 2, timeout: 3 }), fc.constantFrom(0, 400, 2000))
    .map(([k, f, l]) => new Toggle(k, f, l)),
  fc.constant(new AbortHung()),
  fc.constant(new Advance(16000)),
  fc.tuple(fc.boolean(), httpFaultArb({ ok: 3 })).map(([e, f]) => new SetEnabled(e, f)),
  httpFaultArb({ ok: 2 }).map((f) => new Disconnect(f)),
  fc.constant(new StreamDrop()),
  fc.constant(new StreamDown()),
  fc.constant(new StreamUp()),
];

/** The mocked server: the channel, the owner and the reads the bot pane makes. */
/** The mocked server's own state (the model keeps its prediction apart). */
type Srv = { ch: Ch | null };

function serve(http: HttpMock, srv: Srv) {
  const view = (c: Ch) => ({
    id: 7,
    bot: BOT,
    kind: "telegram",
    external_id: "999",
    username: "mbt_axe_bot",
    state: c.state,
    ops: c.ops,
    options: { thinking_activity: c.activity },
    chats: c.paired ? [111] : [],
    owner_paired: c.paired,
    has_token: true,
    last_ok_at: null,
    last_error: null,
    created_at: "2026-12-10T09:00:00Z",
    updated_at: "2026-12-10T09:00:00Z",
    running: c.state !== "disabled",
  });
  const link = () => ({ pair_url: PAIR, expires_at: new Date(T0 + http.now + LINK_MS).toISOString() });
  http
    .on("GET", "/api/tasks", (r) => taskListAnswer(r.url, fixtureTasks))
    .on("GET", "/api/runtimes", () => ({ managed: true, stale: false, runtimes: [], harnesses: [], not_installed: [] }))
    .on("GET", "/api/owner/identities", () => ({
      identities: srv.ch?.paired
        ? [{ kind: "telegram", external_user_id: "111", display: "Owner", verified_at: "2026-12-10T09:00:00Z" }]
        : [],
    }))
    .on("GET", CHANNELS, () => ({ channels: srv.ch ? [view(srv.ch)] : [] }))
    // Writes run only when the planned fault commits (HttpMock).
    .on("PUT", TELEGRAM, () => {
      srv.ch = { state: "pairing", ops: false, activity: false, paired: false };
      return { ...view(srv.ch), ...link() };
    })
    .on("PATCH", TELEGRAM, (r) => {
      const c = srv.ch;
      if (!c) return new Reply(404, { error: "no channel" });
      const b = r.body as { ops?: boolean; options?: { thinking_activity?: boolean }; enabled?: boolean };
      if (typeof b.ops === "boolean") c.ops = b.ops;
      if (typeof b.options?.thinking_activity === "boolean") c.activity = b.options.thinking_activity;
      if (b.enabled === false) c.state = "disabled";
      if (b.enabled === true) c.state = c.paired ? "active" : "pairing";
      return view(c);
    })
    .on("DELETE", TELEGRAM, () => {
      srv.ch = null;
      return { deleted: true, bot: BOT, kind: "telegram" };
    });
}

test.describe.configure({ mode: "serial" });
test(`telegram card matches its model over ${config.cases} seeded sequences (seed ${config.seed})`, async ({ browser }) => {
  test.setTimeout(Math.max(10, config.cases) * 60_000);
  const sse = new EventStreamMock();
  await sse.start();
  const fingerprint: string[] = [];
  try {
    await runMbt(
      fc.asyncProperty(
        // Most sequences start connected, where the optimistic write lives.
        fc.oneof(
          { arbitrary: fc.constantFrom<"none" | ChState>("none", "pairing", "disabled"), weight: 1 },
          { arbitrary: fc.constant<"none" | ChState>("active"), weight: 2 },
        ),
        fc.boolean(),
        fc.boolean(),
        mbtCommands(config, commands, { maxCommands: 30, size: "max" }),
        async (start, ops, activity, cmds) => {
          cov.sequence();
          sse.reset();
          const server: Ch | null =
            start === "none" ? null : { state: start, ops, activity, paired: start !== "pairing" };
          const m: Model = {
            now: 0,
            server,
            seen: server && { ...server },
            stale: null,
            write: null,
            note: null,
            link: null,
            pairingSince: server?.state === "pairing" ? 0 : null,
            down: false,
          };
          const context = await browser.newContext({
            viewport: { width: 1440, height: 1000 },
            timezoneId: "UTC",
            baseURL: test.info().project.use.baseURL,
          });
          context.setDefaultTimeout(10_000);
          const http = new HttpMock();
          try {
            const page = await context.newPage();
            await page.clock.install({ time: T0 - 1000 });
            await page.clock.pauseAt(T0);
            await mockBots(page);
            // The model's state is the server's: handlers read it, steps apply writes.
            const srv: Srv = { ch: server && { ...server } };
            serve(http, srv);
            // Writes apply the model's view only when they commit (steps do that).
            await http.install(page, /^http:\/\/axe\.test\/api\/(tasks|runtimes|owner\/identities|bots\/ops-bot\/channels)/);
            await sse.install(page, "http://axe.test/api/stream");
            // Settling the page: a few of its own macrotasks (not its paused timers).
            const settlePage = () =>
              page.evaluate(
                () =>
                  new Promise<void>((done) => {
                    const ch = new MessageChannel();
                    let n = 0;
                    ch.port1.onmessage = () => (++n >= 5 ? done() : ch.port2.postMessage(0));
                    ch.port2.postMessage(0);
                  }),
              );
            const sched = new Scheduler(page.clock, [http], settlePage);
            const real: Real = { page, srv, http, sse, sched, cov };
            await page.goto(`/bots/${BOT}?tab=settings&server=http://axe.test`);
            // The stream's leader election waits 300 ms of page time.
            await sched.advance(400);
            m.now = 400;
            await expect(liveDot(page)).toHaveAttribute("title", "Live · SSE");
            cov.state(stateOf(m));
            await check(m, real);
            await fc.asyncModelRun(() => ({ model: m, real }), cmds);
            fingerprint.push(`${start} ${ops} ${activity} ${String(cmds)}`);
          } finally {
            await http.reset();
            await context.close();
          }
        },
      ),
      config,
      COMMAND,
    );
  } finally {
    await sse.stop();
  }
  cov.write(config, COMMAND);
  console.log(cov.markdown(config, COMMAND));
  const none = { states: [], transitions: [], guards: [], invariants: [], faults: [] };
  if (config.pinned) expect(cov.missing()).toEqual(none);
  else console.log(`MBT telegram: not reached this run: ${JSON.stringify(cov.missing())}`);
});
