/**
 * The tour (`/onboard`, **Show me around**): four steps around one result of
 * the owner's own work, then a menu. This is its script and its state; the
 * card that shows it is components/tour.tsx.
 *
 * The app ships every fixed text and button, so going on, declining and the
 * menu need no model. The bot gets a message (as the owner, on their press)
 * only for their own work: the page, the task, the routine. Each step also
 * has words for an owner who has not named any work.
 *
 * The tour's thread is made by its first message; until then its pane is a
 * draft (`threadDraft: "tour"`). While it runs, Main lets the chat's bot
 * control the window (`rcTour`), up to the end of the four steps.
 */
import type { Chat } from "../shared/api-types";

export const TOUR_TITLE = "Getting started";

/** The four steps, then a new name for the bot and the closing menu. */
export const TOUR_STEPS = ["work", "result", "task", "routine", "name", "menu"] as const;
export type TourStep = (typeof TOUR_STEPS)[number];
/** The steps that count: the bot may control the window during these. */
export const COUNTED = 4;

export type WorkKind = "code" | "research" | "other";

export type Tour = {
  chat: number;
  /** null: nothing was asked yet. */
  thread: number | null;
  step: TourStep;
  /** false: stopped, by the owner or by a restart. */
  on: boolean;
  /** What the owner works on, and the doc the bot writes about it. */
  work: { kind: WorkKind; about: string; doc: string } | null;
  /** The message this step waits for an answer to: its id, when the server got it, and this Mac's time. */
  asked: { message: number; at: string; sent: number } | null;
  /** The pane this step opened beside the chat. */
  pane: string | null;
};

export const newTour = (chat: number): Tour => ({ chat, thread: null, step: "work", on: true, work: null, asked: null, pane: null });

/** The step after `t`'s, with nothing asked in it yet. */
export function nextStep(t: Tour): Tour {
  const step = TOUR_STEPS[Math.min(TOUR_STEPS.indexOf(t.step) + 1, TOUR_STEPS.length - 1)];
  return { ...t, step, asked: null, pane: null };
}

export const stepNumber = (t: Pick<Tour, "step">) => TOUR_STEPS.indexOf(t.step) + 1;
/** The bot may control the window now, as the owner's press allowed. */
export const tourControls = (t: Tour | null) => !!t?.on && stepNumber(t) <= COUNTED;

const id = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const str = (v: unknown, max: number): v is string => typeof v === "string" && v.length <= max;

/** The saved tour, stopped; null when there is none or it is not one. */
export function parseTour(raw: unknown): Tour | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (!id(r.chat) || !TOUR_STEPS.includes(r.step as TourStep)) return null;
  const w = r.work as Tour["work"];
  const a = r.asked as Tour["asked"];
  return {
    chat: r.chat,
    thread: id(r.thread) ? r.thread : null,
    step: r.step as TourStep,
    on: false,
    work: w && ["code", "research", "other"].includes(w.kind) && str(w.about, 1000) && str(w.doc, 200) ? { kind: w.kind, about: w.about, doc: w.doc } : null,
    asked: a && id(a.message) && str(a.at, 64) && typeof a.sent === "number" ? { message: a.message, at: a.at, sent: a.sent } : null,
    pane: str(r.pane, 64) ? r.pane : null,
  };
}

/** Whether `/onboard` in `chat` goes on with `t` rather than starting again. */
export const canResume = (t: Tour | null, chat: number, chats: Chat[]): t is Tour =>
  t?.chat === chat && (t.thread === null || chats.some((c) => c.id === t.thread && !c.archived_at));

export const DOCS = "getting-started/";

/** A doc path for `about` that none of `taken` has: `getting-started/my-app.md`. */
export function docFor(about: string, taken: readonly string[]): string {
  const last = about.split(/[\\/]/).filter(Boolean).at(-1) ?? "";
  const slug = last
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 40)
    .replace(/^-+|-+$/g, "");
  const base = `${DOCS}${slug || "overview"}`;
  for (let n = 1; ; n++) {
    const path = `${base}${n > 1 ? `-${n}` : ""}.md`;
    if (!taken.includes(path)) return path;
  }
}

/** The short name of the work: a folder's own name, else the owner's words. */
export function workName(w: NonNullable<Tour["work"]>): string {
  const name = w.kind === "code" ? (w.about.split(/[\\/]/).filter(Boolean).at(-1) ?? w.about) : w.about;
  return name.length > 48 ? `${name.slice(0, 47).trimEnd()}…` : name;
}

/** What the steps send, in the owner's words. */
export function askWork(w: NonNullable<Tour["work"]>): string {
  const save = `Save it as the doc ${w.doc}, then tell me here in two or three lines what you found.`;
  if (w.kind === "code")
    return `I'm working on a code project: ${w.about}\n\nRead it without changing anything, and write me one page: what it does, how it is put together, and the most useful next step. ${save}`;
  if (w.kind === "research")
    return `I'm researching this: ${w.about}\n\nWrite me one page to start from: the main points, what is still open, and where to look next, with sources. ${save}`;
  return `I'm working on this: ${w.about}\n\nWrite me one page that gets it moving: what matters, a short plan, and the first thing to do. ${save}`;
}

export const askTask = (w: NonNullable<Tour["work"]>) =>
  `Please go further on this in the background: start a task for the most useful next step and show it beside our chat. ${w.kind === "code" ? "It must not change my files; it writes" : "It writes"} what it finds in a doc. Tell me here when it is done.`;

export const askRoutine = (zone: string) =>
  `Please look at this again every morning at 9:00${zone ? ` (${zone})` : ""} and tell me here what is new. Set it up as a routine, with only that one.`;

export const ASK_AGAIN = "Please try that again.";

/** An answer that takes longer than this is said to. */
export const SLOW_MS = 60_000;
/** The bot is neither working nor due this long, without a word: it stopped. */
export const QUIET_MS = 8_000;

/** How an asked step stands. `done`: the bot wrote back and is not working. */
export type Answer = "waiting" | "slow" | "stopped" | "signed_out" | "offline" | "done";

export function answerOf(s: {
  connected: boolean;
  /** The thread's status (`working`, `queued`, `idle`). */
  status: string | null | undefined;
  replied: boolean;
  /** The bot is paused (after failed runs). */
  paused: boolean;
  /** No AI account the bot could run on works; null: not known. */
  signedIn: boolean | null;
  /** Longer than SLOW_MS since the message went out. */
  slow: boolean;
  /** QUIET_MS and more since the bot was last working or due. */
  quiet: boolean;
}): Answer {
  const busy = s.status === "working" || s.status === "queued";
  if (s.replied && !busy) return "done";
  if (!s.connected) return "offline";
  if (s.status === "working") return s.slow ? "slow" : "waiting";
  if (s.signedIn === false) return "signed_out";
  if (s.paused || (!busy && s.quiet)) return "stopped";
  return s.slow ? "slow" : "waiting";
}
