/**
 * When what is sent: `telemetry/send.rs` in axe-core says how and why, and
 * this does the same for Axe Desktop. A look every minute at most, nothing of
 * it waited for by the app; what cannot be sent stays on disk.
 */
import { randomBytes } from "node:crypto";
import { LIMITS } from "../../../shared/telemetry";
import { write, type Batch, type LogLine, type Sender as From } from "./batch";
import { DAY, HOUR, basic, basicLine, usage, week, type Ids, type Lost } from "./batches";
import type { Answer } from "./carrier";
import { MAX_BYTES, Outbox, type Kind, type Waiting } from "./outbox";

const MINUTE = 60;
/** The longest wait between two tries, unless the other side asks for more: a day at most. */
const BACKOFF = HOUR;

/** From when on each level may be sent; null: not at all. */
export type Allowed = { basicSince: number | null; usageSince: number | null; autoReports?: boolean };
type Making = { basic: boolean; from: number; to: number; due: boolean };
type State = Ids & {
  week: number;
  /** From when on Basic and Usage are allowed, as last seen. A change starts anew: nothing from the time in between is sent. */
  since: [number | null, number | null];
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
  week: 0, install_id: "", secret: "", first_check: null, checked_at: null, basic_from: 0, since: [null, null], basic_until: 0, usage_until: 0,
  making: null, lost: { batches: 0, events: 0 }, failing: { basic: false, usage: false }, sent_at: null, latest: null,
};

/** Notes what is allowed now; whether that changed for Basic and Usage. */
function allow(s: State, now: number, allowed: Allowed): { state: State; changed: [boolean, boolean] } {
  const since: State["since"] = [allowed.basicSince, allowed.usageSince];
  const changed: [boolean, boolean] = [s.since[0] !== since[0], s.since[1] !== since[1]];
  const state = { ...s, since };
  // Without any id yet it is the first answer, which says from when on.
  const again = s.week !== 0;
  if (changed[0] && again && since[0] !== null) state.basic_from = state.basic_until = now;
  if (changed[1] && again && since[1] !== null) state.usage_until = Math.ceil(now / HOUR);
  if (s.making && changed[s.making.basic ? 0 : 1]) state.making = null;
  return { state, changed };
}

/** What was there. A file that is damaged is no state: all until now may have been sent, so it goes on from now. Throws when it is there but cannot be read now. */
async function load(outbox: Outbox, now: number): Promise<State> {
  const text = await outbox.state();
  if (text === null) return structuredClone(NEW);
  try {
    return { ...structuredClone(NEW), ...(JSON.parse(text) as Partial<State>) };
  } catch {
    return { ...structuredClone(NEW), first_check: now, checked_at: now, basic_from: now, basic_until: now, usage_until: Math.ceil(now / HOUR) };
  }
}

/** What an earlier run was allowed to send is not any more: it is deleted, and what is recorded from now on is not sent later either. */
export async function turnedOff(dir: string, now: number) {
  const outbox = new Outbox(dir);
  await outbox.clear(["basic", "usage"]);
  const { state, changed } = allow(await load(outbox, now), now, { basicSince: null, usageSince: null });
  if (changed[0] || changed[1]) await outbox.write("state.json", JSON.stringify(state));
}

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
  /** Done with, but the file could not be deleted yet: not sent again. */
  private readonly done = new Set<string>();
  private readonly paces: Record<Kind, { tries: number; until: number }> = { basic: { tries: 0, until: 0 }, usage: { tries: 0, until: 0 } };

  constructor(private readonly d: SenderDeps, private readonly started: number) {
    this.outbox = new Outbox(d.dir);
    this.random = d.random ?? Math.random;
    this.offset = 2 * MINUTE + Math.floor(this.random() * (HOUR - 4 * MINUTE));
  }

  private async load(now: number) {
    await this.outbox.sweep();
    this.state = await load(this.outbox, now);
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
    if (!this.state) await this.load(now);
    this.notAfter(now);
    // First what is off, or was: it must not be there any more.
    const { state, changed } = allow(this.state, now, allowed);
    this.state = state;
    const off: Kind[] = [];
    if (changed[0] || allowed.basicSince === null) off.push("basic");
    if (changed[1] || allowed.usageSince === null) off.push("usage");
    if (off.length) await this.outbox.clear(off);
    if (this.done.size) for (const w of await this.outbox.waiting()) if (this.done.has(w.id) && (await this.outbox.remove(w))) this.done.delete(w.id);
    this.lose(await this.outbox.trim(now, this.d.maxBytes ?? MAX_BYTES));
    try {
      await this.make(now, allowed);
    } catch {
      // A full disk, most likely. The log is still there: once there is room the same batches are made, and sending makes room.
    }
    const wait = await this.send(now, allowed);
    // If it cannot be written, sending goes on as before.
    await this.save(this.state).catch(() => {});
    return wait;
  }

  /** Takes back what was noted while the clock was ahead: it would stand still until that time comes. */
  private notAfter(now: number) {
    const s = this.state;
    const past = (t: number | null) => (t === null ? null : Math.min(t, now));
    this.state = {
      ...s, first_check: past(s.first_check), checked_at: past(s.checked_at), basic_from: Math.min(s.basic_from, now),
      basic_until: Math.min(s.basic_until, now), usage_until: Math.min(s.usage_until, Math.ceil(now / HOUR)),
    };
    for (const p of Object.values(this.paces)) p.until = Math.min(p.until, now + DAY + MINUTE);
  }

  private lose(l: Lost) {
    const { lost } = this.state;
    if (l.batches) this.state = { ...this.state, lost: { batches: lost.batches + l.batches, events: lost.events + l.events } };
  }

  private async make(now: number, allowed: Allowed): Promise<void> {
    const { basicSince, usageSince } = allowed;
    const pending = this.state.making;
    if (pending) return this.finish(pending, allowed, now);
    // No id before the first answer.
    if (basicSince === null && usageSince === null) return;
    const thisWeek = week(Math.floor(now / DAY));
    if (this.state.week !== thisWeek) this.state = { ...this.state, week: thisWeek, install_id: randomBytes(16).toString("hex"), secret: randomBytes(32).toString("hex") };
    if (basicSince !== null) {
      this.state = { ...this.state, basic_from: Math.max(this.state.basic_from, basicSince) };
      const from = Math.min(Math.max(this.state.basic_until, basicSince), now);
      const due = this.checkDue(now);
      if (due || (this.fresh && now >= from + HOUR)) {
        await this.d.settle();
        this.fresh = false;
        // Whichever process does this first tells of them.
        await this.outbox.takeQuestions();
        return this.finish({ basic: true, from, to: now, due }, allowed, now);
      }
    }
    if (usageSince !== null) {
      const hour = Math.floor(now / HOUR);
      // Only whole hours after the yes, and of those the log still has.
      const from = Math.min(Math.max(this.state.usage_until, Math.ceil(usageSince / HOUR), hour - LIMITS.keep_seconds / HOUR), hour);
      if (hour > from && now % HOUR >= this.offset) {
        await this.d.settle();
        return this.finish({ basic: false, from, to: hour, due: false }, allowed, now);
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

  private async finish(m: Making, allowed: Allowed, now: number) {
    const before = this.state;
    try {
      await this.save({ ...before, making: m });
    } catch (e) {
      this.state = { ...before, making: null };
      throw e;
    }
    const s = this.state;
    const next: State = { ...s, making: null };
    let made: Batch[];
    if (m.basic) {
      // A run's own line has the start of its hour.
      const since = Math.floor(Math.min(s.checked_at ?? m.from, m.from) / HOUR) * HOUR;
      const lines = [...(await this.d.lines(since, m.to, basicLine)), ...(await this.outbox.questions())];
      const b = basic(s, this.d.from, m.from, m.to, m.due, { usage: allowed.usageSince !== null, reports: allowed.autoReports === true }, s.lost, lines);
      made = b ? [b] : [];
      next.basic_until = m.to;
      if (m.due) [next.first_check, next.checked_at] = [s.first_check ?? m.to, m.to];
    } else {
      made = usage(s, this.d.from, m.from, m.to, s.lost, await this.d.lines(m.from * HOUR, m.to * HOUR, () => true));
      next.usage_until = m.to;
    }
    if (made.length) next.lost = { batches: 0, events: 0 };
    try {
      for (const b of made) {
        const bytes = await write(b);
        if (bytes) await this.outbox.put(now, m.basic ? "basic" : "usage", b.events.length, b.id.toString("hex"), bytes);
        else next.lost = { batches: next.lost.batches + 1, events: next.lost.events + b.events.length };
      }
      await this.save(next);
    } catch (e) {
      // All of them or none: they are made again, and may differ then.
      const ids = new Set(made.map((b) => b.id.toString("hex")));
      for (const w of await this.outbox.waiting()) if (ids.has(w.id)) await this.outbox.remove(w);
      throw e;
    }
  }

  /** What may go out, oldest first. */
  private async waiting({ basicSince, usageSince }: Allowed): Promise<Waiting[]> {
    return (await this.outbox.waiting()).filter((w) => (w.kind === "basic" ? basicSince : usageSince) !== null && !this.done.has(w.id));
  }

  /** `w` is not needed any more. */
  private async finished(w: Waiting) {
    if (!(await this.outbox.remove(w))) this.done.add(w.id);
  }

  private async send(now: number, allowed: Allowed): Promise<number> {
    // Often enough to see a changed answer or a new hour.
    const next = (all: Waiting[]) => Math.min(MINUTE, Math.max(1, Math.min(...all.map((w) => this.paces[w.kind].until - now))));
    const waiting = await this.waiting(allowed);
    const w = waiting.find((x) => this.paces[x.kind].until <= now);
    if (!w) return next(waiting);
    const bytes = await this.outbox.read(w.name);
    if (!bytes) {
      // Gone or unreadable: it can only be given up.
      await this.finished(w);
      this.lose({ batches: 1, events: w.events });
      return 1;
    }
    let a = await this.d.carry(w.kind, bytes);
    if (a.is === "stored" && a.id !== w.id) a = { is: "later", why: "the answer is about another batch" };
    const pace = this.paces[w.kind];
    const to = w.kind === "basic" ? "to its destination" : "to the axe server";
    const failing = (yes: boolean) => (this.state = { ...this.state, failing: { ...this.state.failing, [w.kind]: yes } });
    if (a.is === "stored") {
      await this.finished(w);
      if (this.state.failing[w.kind]) this.d.log(`telemetry is sent ${to} again`);
      failing(false);
      this.state = { ...this.state, sent_at: now, latest: a.latest ?? this.state.latest };
      // What piled up goes out bit by bit.
      this.paces[w.kind] = { tries: 0, until: now + 5 + Math.floor(this.random() * 10) };
    } else if (a.is === "refused") {
      await this.finished(w);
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
    return next(await this.waiting(allowed));
  }
}
