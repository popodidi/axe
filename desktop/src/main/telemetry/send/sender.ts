/**
 * When what is sent: `telemetry/send.rs` in axe-core says how and why, and
 * this does the same for Axe Desktop. A look every minute at most, nothing of
 * it waited for by the app; what cannot be sent stays on disk.
 */
import { randomBytes } from "node:crypto";
import { LIMITS } from "../../../shared/telemetry";
import { write, type LogLine, type Sender as From } from "./batch";
import { DAY, HOUR, basic, basicLine, usage, week, type Ids, type Lost } from "./batches";
import type { Answer } from "./carrier";
import { MAX_BYTES, Outbox, type Kind, type Waiting } from "./outbox";

const MINUTE = 60;
/** The longest wait between two tries, unless the other side asks for more: a day at most. */
const BACKOFF = HOUR;

/** From when on each level may be sent; null: not at all. */
export type Allowed = { basicSince: number | null; usageSince: number | null };
type Making = { basic: boolean; from: number; to: number; due: boolean };
type State = Ids & {
  week: number;
  basic_until: number;
  usage_until: number;
  /** Written before the batches are: a killed app makes the same ones again. */
  making: Making | null;
  /** Given up and not told yet. */
  lost: Lost;
  failing: Record<Kind, boolean>;
  sent_at: number | null;
  latest: [number, number, number] | null;
};
const NEW: State = {
  week: 0, install_id: "", secret: "", first_check: null, checked_at: null, basic_until: 0, usage_until: 0,
  making: null, lost: { batches: 0, events: 0 }, failing: { basic: false, usage: false }, sent_at: null, latest: null,
};

export type SenderDeps = {
  dir: string;
  from: From;
  /** The log's lines of `from..until` whose event is wanted. */
  lines: (from: number, until: number, wants: (event: string) => boolean) => Promise<LogLine[]>;
  /** Writes what the recorder still holds. */
  settle: () => Promise<void>;
  carry: (kind: Kind, batch: Uint8Array) => Promise<Answer>;
  log: (msg: string) => void;
  random?: () => number;
  maxBytes?: number;
};

export class Sender {
  readonly outbox: Outbox;
  private state!: State;
  private saved = "";
  private readonly random: () => number;
  /** The second of the hour Usage is made at: not in the first minutes, while the hour before is still being written. */
  private readonly offset: number;
  private checkAt: { day: number; at: number } | null = null;
  private fresh = true;
  private readonly paces: Record<Kind, { tries: number; until: number }> = { basic: { tries: 0, until: 0 }, usage: { tries: 0, until: 0 } };

  constructor(private readonly d: SenderDeps, private readonly started: number) {
    this.outbox = new Outbox(d.dir);
    this.random = d.random ?? Math.random;
    this.offset = 2 * MINUTE + Math.floor(this.random() * (HOUR - 4 * MINUTE));
  }

  private async load() {
    await this.outbox.sweep();
    const text = (await this.outbox.read("state.json"))?.toString() ?? "";
    try {
      this.state = { ...NEW, ...(JSON.parse(text) as Partial<State>) };
    } catch {
      this.state = structuredClone(NEW);
    }
    this.saved = JSON.stringify(this.state);
  }

  private async save(state: State) {
    const text = JSON.stringify(state);
    if (text !== this.saved) await this.outbox.write("state.json", text);
    this.saved = text;
    this.state = state;
  }

  /** One look at what is due: at most one level's batches are made and one is sent. The seconds until the next. */
  async step(now: number, allowed: Allowed): Promise<number> {
    if (!this.state) await this.load();
    // First what is off: it must not be there when it comes back on.
    const off: Kind[] = [...(allowed.basicSince === null ? ["basic" as const] : []), ...(allowed.usageSince === null ? ["usage" as const] : [])];
    if (off.length) await this.outbox.clear(off);
    // No id before the first answer.
    if (off.length === 2) return MINUTE;
    this.lose(await this.outbox.trim(now, this.d.maxBytes ?? MAX_BYTES));
    try {
      await this.make(now, allowed);
    } catch {
      // A full disk, most likely. The log is still there: once there is room the same batches are made.
      if (this.state.making) return MINUTE;
    }
    const wait = await this.send(now);
    // If it cannot be written, sending goes on as before.
    await this.save(this.state).catch(() => {});
    return wait;
  }

  private lose(l: Lost) {
    const { lost } = this.state;
    if (l.batches) this.state = { ...this.state, lost: { batches: lost.batches + l.batches, events: lost.events + l.events } };
  }

  private async make(now: number, { basicSince, usageSince }: Allowed): Promise<void> {
    const pending = this.state.making;
    if (pending) {
      if ((pending.basic ? basicSince : usageSince) !== null) return this.finish(pending, usageSince !== null, now);
      this.state = { ...this.state, making: null };
    }
    const thisWeek = week(Math.floor(now / DAY));
    if (this.state.week !== thisWeek) this.state = { ...this.state, week: thisWeek, install_id: randomBytes(16).toString("hex"), secret: randomBytes(32).toString("hex") };
    if (basicSince !== null) {
      const from = Math.min(Math.max(this.state.basic_until, basicSince), now);
      const due = this.checkDue(now);
      if (due || (this.fresh && now >= from + HOUR)) {
        await this.d.settle();
        this.fresh = false;
        return this.finish({ basic: true, from, to: now, due }, usageSince !== null, now);
      }
    }
    if (usageSince !== null) {
      const hour = Math.floor(now / HOUR);
      // Only whole hours after the yes, and of those the log still has.
      const from = Math.min(Math.max(this.state.usage_until, Math.ceil(usageSince / HOUR), hour - LIMITS.keep_seconds / HOUR), hour);
      if (hour > from && now % HOUR >= this.offset) {
        await this.d.settle();
        return this.finish({ basic: false, from, to: hour, due: false }, true, now);
      }
    }
  }

  /** The first check ever goes within a minute; later ones soon after a start, or some time in the first hours of the day. */
  private checkDue(now: number): boolean {
    const day = Math.floor(now / DAY);
    const last = this.state.checked_at;
    if (last !== null && Math.floor(last / DAY) >= day) return false;
    if (this.checkAt?.day !== day) {
      const spread = last === null ? MINUTE : now < this.started + HOUR ? 10 * MINUTE : 6 * HOUR;
      this.checkAt = { day, at: now + Math.floor(this.random() * spread) };
    }
    return now >= this.checkAt.at;
  }

  private async finish(m: Making, usageOn: boolean, now: number) {
    const before = this.state;
    try {
      await this.save({ ...before, making: m });
    } catch (e) {
      this.state = { ...before, making: null };
      throw e;
    }
    const s = this.state;
    const next: State = { ...s, making: null };
    let made;
    if (m.basic) {
      const lines = await this.d.lines(Math.min(s.checked_at ?? m.from, m.from), m.to, basicLine);
      const b = basic(s, this.d.from, m.from, m.to, m.due, usageOn, s.lost, lines);
      made = b ? [b] : [];
      next.basic_until = m.to;
      if (m.due) [next.first_check, next.checked_at] = [s.first_check ?? m.to, m.to];
    } else {
      made = usage(s, this.d.from, m.from, m.to, s.lost, await this.d.lines(m.from * HOUR, m.to * HOUR, () => true));
      next.usage_until = m.to;
    }
    if (made.length) next.lost = { batches: 0, events: 0 };
    for (const b of made) {
      const bytes = await write(b);
      if (bytes) await this.outbox.put(now, m.basic ? "basic" : "usage", b.events.length, b.id.toString("hex"), bytes);
      else next.lost = { batches: next.lost.batches + 1, events: next.lost.events + b.events.length };
    }
    await this.save(next);
  }

  private async send(now: number): Promise<number> {
    // Often enough to see a changed answer or a new hour.
    const next = (all: Waiting[]) => Math.min(MINUTE, Math.max(1, Math.min(...all.map((w) => this.paces[w.kind].until - now))));
    const waiting = await this.outbox.waiting();
    const w = waiting.find((x) => this.paces[x.kind].until <= now);
    if (!w) return next(waiting);
    const bytes = await this.outbox.read(w.name);
    if (!bytes) {
      // Gone or unreadable: it can only be given up.
      if (await this.outbox.remove(w)) this.lose({ batches: 1, events: w.events });
      return 1;
    }
    let a = await this.d.carry(w.kind, bytes);
    if (a.is === "stored" && a.id !== w.id) a = { is: "later", why: "the answer is about another batch" };
    const pace = this.paces[w.kind];
    const to = w.kind === "basic" ? "to its destination" : "to the axe server";
    const failing = (yes: boolean) => (this.state = { ...this.state, failing: { ...this.state.failing, [w.kind]: yes } });
    if (a.is === "stored") {
      await this.outbox.remove(w);
      if (this.state.failing[w.kind]) this.d.log(`telemetry is sent ${to} again`);
      failing(false);
      this.state = { ...this.state, sent_at: now, latest: a.latest ?? this.state.latest };
      // What piled up goes out bit by bit.
      this.paces[w.kind] = { tries: 0, until: now + 5 + Math.floor(this.random() * 10) };
    } else if (a.is === "refused") {
      await this.outbox.remove(w);
      this.lose({ batches: 1, events: w.events });
      pace.until = now + MINUTE;
    } else if (a.is === "not_yet") pace.until = now + MINUTE;
    else {
      // Between half of it and all of it, so that installs that failed together do not come back together.
      const own = Math.min((MINUTE / 2) * 2 ** Math.min(pace.tries++, 10), BACKOFF) * (0.5 + 0.5 * this.random());
      const asked = a.after === undefined ? 0 : Math.min(a.after, DAY) + this.random() * MINUTE;
      pace.until = now + Math.max(1, Math.floor(own), Math.floor(asked));
      if (!this.state.failing[w.kind]) this.d.log(`telemetry cannot be sent ${to} (${a.why}); it is kept and tried again later`);
      failing(true);
    }
    return next(await this.outbox.waiting());
  }
}
