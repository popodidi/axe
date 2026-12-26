/**
 * What the user was told and said about telemetry: `<dir>/choices.json`,
 * shared with the command line, whose `telemetry/choices.rs` in axe-core has
 * the same rules.
 */
import { randomInt } from "node:crypto";
import { appendFile, mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Switch } from "../../shared/privacy";

const WEEK = 7 * 86_400;
/** The questions that are not in a Basic upload yet; whoever makes the next one takes the file. */
export const QUESTIONS = "questions.jsonl";

export type Choices = {
  /** When the notice was shown (Unix seconds). Nothing is sent before it. */
  notice_at?: number | null;
  /** The notice only went to the log of a service: it is still to be shown. */
  notice_logged?: boolean;
  basic?: boolean | null;
  basic_at?: number | null;
  usage?: boolean | null;
  usage_at?: number | null;
  auto_reports?: boolean;
  wording?: number | null;
  /** When the question was shown: at most twice. */
  asked?: number[];
};

/** The file; null: it is there and cannot be read. */
async function load(dir: string): Promise<Choices | null> {
  try {
    const v: unknown = JSON.parse(await readFile(join(dir, "choices.json"), "utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Choices) : null;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? {} : null;
  }
}

/** What cannot be read may have been a no: then nothing is sent, said or asked. */
export const readChoices = async (dir: string): Promise<Choices> => (await load(dir)) ?? { basic: false };

/** Runs `change` while no other axe process changes the file (`Choices::change` takes the same lock). */
async function locked<T>(dir: string, change: () => Promise<T>): Promise<T> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const lock = join(dir, "choices.lock");
  for (let tries = 0; ; tries++) {
    try {
      await (await open(lock, "wx", 0o600)).close();
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST" || tries > 150) throw e;
      // Whoever made it is gone.
      const made = await stat(lock).catch(() => null);
      if (made && Date.now() - made.mtimeMs > 10_000) await rm(lock, { force: true });
      else await new Promise((r) => setTimeout(r, 20));
    }
  }
  try {
    return await change();
  } finally {
    await rm(lock, { force: true });
  }
}

/** Writes `text` as `path`: whole, or not at all. */
export async function writeWhole(path: string, text: string) {
  const part = `${path}.${process.pid}-${randomInt(2 ** 40).toString(36)}.new`;
  // On the very first start the server can answer before the log has made the folder.
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  try {
    const f = await open(part, "wx", 0o600);
    try {
      await f.writeFile(text);
      await f.sync();
    } finally {
      await f.close();
    }
    await rename(part, path);
  } catch (e) {
    await rm(part, { force: true }).catch(() => {});
    throw e;
  }
}

let last: Promise<unknown> = Promise.resolve();
/** Reads, changes and replaces the file, one change at a time. What a newer axe wrote stays. */
export function changeChoices(dir: string, change: (c: Choices) => Choices): Promise<Choices> {
  const next = last.then(() =>
    locked(dir, async () => {
      const before = await load(dir);
      if (!before) throw new Error(`${join(dir, "choices.json")} cannot be read. Delete it to choose again`);
      const after = change(before);
      if (JSON.stringify(after) !== JSON.stringify(before)) await writeWhole(join(dir, "choices.json"), JSON.stringify(after));
      return after;
    }),
  );
  last = next.catch(() => {});
  return next;
}

/** The user has seen the notice. */
export const noticed = ({ notice_logged: _logged, ...c }: Choices, now: number): Choices => ({ ...c, notice_at: c.notice_at ?? now });

/** Who changes a switch has seen what it is about, so that counts as the notice. */
export function withSwitch(before: Choices, which: Switch, on: boolean, now: number): Choices {
  const c = noticed(before, now);
  if (which === "reports") return { ...c, auto_reports: on };
  if (which === "usage") return c.usage === on ? c : { ...c, usage: on, usage_at: now };
  const basic = (c.basic ?? true) === on ? c : { ...c, basic: on, basic_at: now };
  if (on) return basic;
  // Turning Basic off is a no to everything Axe sends by itself.
  return { ...basic, auto_reports: false, ...(basic.usage === true && { usage: false, usage_at: now }) };
}

/** Whether to ask about Usage now, and if so whether for the second time. Never after a yes or a no, and not a third time. */
export function question(c: Choices, now: number): { again: boolean } | null {
  if (typeof c.usage === "boolean" || c.basic === false) return null;
  const asked = c.asked ?? [];
  if (asked.length === 0) return { again: false };
  return asked.length === 1 && now >= asked[0] + WEEK ? { again: true } : null;
}

/** This install's wording, picked when there is none yet. */
export const wordingOf = (c: Choices): 1 | 2 => (c.wording === 1 || c.wording === 2 ? c.wording : randomInt(2) === 0 ? 1 : 2);

/** Counts how the question went, a no too. */
export async function countQuestion(dir: string, change: "shown" | "yes" | "no" | "closed", wording: number, again: boolean, now: number) {
  const line = JSON.stringify({ at: now, event: "usage_question", change, place: "dialog", wording, again });
  // Not counted is no reason to fail.
  await appendFile(join(dir, QUESTIONS), `${line}\n`, { mode: 0o600 }).catch(() => {});
}
