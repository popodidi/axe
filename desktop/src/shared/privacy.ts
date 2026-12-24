/**
 * Telemetry as the user sees it: the notice, the question about Usage, the
 * switches of the Privacy page and problem reports. The rules are those of
 * the command line (`crates/axe-core/src/telemetry/choices.rs`), and both
 * share the files.
 */

import type { Result } from "./ipc";

/** Said before Basic sends anything. */
export const NOTICE = "Axe checks for new versions and sends anonymous crash reports.";

/** The question in its two wordings (1 and 2). Each install picks one at random, and keeps it. */
export const WORDINGS: readonly [title: string, text: string][] = [
  ["Help make Axe better?", "Share which features you use and how fast they run."],
  ["Share how you use Axe?", "It shows us which features matter and which are slow."],
];

export type Level = "off" | "basic" | "usage";
export type Switch = "basic" | "usage" | "reports";

export type PrivacyState = {
  basic: boolean;
  usage: boolean;
  /** Agents may send reports without text on their own. */
  reports: boolean;
  /** The most the connected server's admin allows, if that is less than Usage. */
  serverMax: Level;
  /** Why nothing is sent whatever the switches say. */
  blocked: null | "do_not_track" | "disabled" | "config" | "no_address";
  /** `[telemetry] send` of this Mac. */
  macMax: Level;
  /** The notice was not shown yet, and is due. */
  notice: boolean;
  /** The question is due: which wording, and whether for the second time. */
  question: null | { wording: 1 | 2; again: boolean };
  /** Whether reports can be sent at all: this version has an address. */
  canSend: boolean;
  /** The last run of the app did not end by itself. */
  crashed: boolean;
  lastSent: number | null;
  /** The public list, as it was in this build. */
  specUrl: string;
};

/** Lines of the local log for a person: `text` is what `axe telemetry inspect` prints. */
export type Recorded = { lines: string[]; total: number; dir: string };
export type SampleRow = { label: string; value: string };

/** What an agent filled in. A person starts from nothing. */
export type ReportDraft = { text: string; problem?: string; area?: string; by?: string };
/** Nothing (a person), an agent's draft in a chat, or one that is kept here. */
export type ReportFrom = { blob: string; by: string } | { code: string } | null;
/** Everything the dialog shows before anything is sent. A part that is null or empty is not in it. */
export type ReportParts = {
  id: string;
  code: string;
  text: string;
  /** Who prepared it: a bot's name. */
  by: string | null;
  agent: boolean;
  /** `Axe 0.18.0 · macOS 26.2 · Apple silicon`. */
  system: string | null;
  activity: string[];
  /** With `[path hidden]` where one was. */
  errors: string[];
  /** The window as it was before the dialog opened, as a data URL. */
  screenshot: string | null;
  /** Why the last try did not send it. */
  failed: string | null;
  /** What is ticked at first: the safe parts, or what a draft had. */
  ticked: ReportPart[];
  /** False when the names of bots, chats and repositories could not all be looked up, so some may still be in the text. */
  namesHidden: boolean;
};
export type ReportPart = "system" | "activity" | "errors" | "screenshot";
export type ReportSend = { id: string; text: string; parts: ReportPart[] };
export type ReportView = {
  code: string;
  title: string;
  at: number;
  sent: "person" | "agent" | "automatic";
  by: string | null;
  sentAt: number | null;
  failed: string | null;
};
export type ReportFull = ReportView & { report: Record<string, unknown> };

/** `window.axe.privacy`. */
export type PrivacyApi = {
  state(): Promise<PrivacyState>;
  set(which: Switch, on: boolean): Promise<Result<PrivacyState>>;
  /** The notice or the question is on the screen, or how the question went. */
  told(what: "notice" | "shown" | "yes" | "no" | "closed", question?: PrivacyState["question"]): Promise<Result<PrivacyState>>;
  /** Up to three real things of the last hour that Usage would tell. */
  sample(): Promise<SampleRow[]>;
  recorded(): Promise<Result<Recorded>>;
  /** Collects a report for the user to look at: empty, an agent's draft, or a kept one. */
  open(from: ReportFrom): Promise<Result<ReportParts>>;
  /** Sends it, or keeps it as a draft. One that could not be sent is kept, with `failed`. */
  finish(report: ReportSend, send: boolean): Promise<Result<ReportView>>;
  retry(code: string): Promise<Result<ReportView>>;
  reports(): Promise<Result<ReportView[]>>;
  report(code: string): Promise<Result<ReportFull>>;
  remove(code: string): Promise<Result<null>>;
  /** An error the user saw, for a report of the next hour. It stays in Main's memory. */
  error(message: string): void;
  /** The menu's "Report a Problem…". */
  onReport(cb: () => void): () => void;
};

/** What an agent's draft is in a chat (`axe report draft`). */
export const DRAFT_TYPE = "application/vnd.axe.problem-report+json";

/** An agent's draft from a chat, or null when it is not one. It is text from outside: only its shape is trusted. */
export function readDraft(v: unknown): ReportDraft | null {
  if (!v || typeof v !== "object") return null;
  const d = v as Record<string, unknown>;
  if (d.v !== 1 || typeof d.text !== "string" || !d.text.trim()) return null;
  const name = (x: unknown) => (typeof x === "string" && /^[a-z_]{1,40}$/.test(x) ? x : undefined);
  return { text: d.text.slice(0, 10_000), problem: name(d.problem), area: name(d.area) };
}
