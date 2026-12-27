/**
 * RcHost: Desktop as the rc server for its own UI (shared/rc.ts). The axe
 * server relays each `axe rc` call here as an `rc_req` with the caller it
 * verified; RcHost owns all policy and state and answers it.
 *
 * - Manifest: every `defineRc()` entry; `schema_rev` is its hash.
 * - Validation: Ajv checks every body before the renderer sees it
 *   (`rc_unknown` with nearest names, `rc_invalid`).
 * - Policy (all enforced here in Main, independent of renderer visibility):
 *   - Master Remote control On/Off setting (never in the manifest).
 *   - Owner calls apply directly without a lease (attribution only, no frame),
 *     and pause any active bot driver.
 *   - Task runs and non-run credentials get `rc_denied`.
 *   - Bot runs use explicit consent scopes:
 *     - Allow once: one exact action/request (bound to verb/path/payload),
 *       consumed once without creating a run lease.
 *     - Allow this run: a per-run lease keyed by `actor.run` covering all
 *       supported RC controls (reads, watch, view and settings) until the run
 *       ends.
 *     - The tour (`setTour`): what Allow this run covers, for every run of the
 *       tour's bot, from the owner's press on the tour until it is over. Kept
 *       in memory only.
 *     - Always allow: local revocable per-bot rule (`allowedBots`, matching
 *       Settings) covering all supported RC controls across runs until revoked.
 *   - `private` reads are owner-only; `data` is never bot-writable;
 *     `destructive` (if ever declared) always asks per action.
 *   - One driver at a time (`rc_in_use`); human input or owner CLI pauses the
 *     driver and resumes 2 s after last input (`rc_user_active` with
 *     `retry_after_ms`); takeover, Off, revocation, the owner's `rc end`, or
 *     2 min idle end the lease permanently for that run (`rc_ended`). A bot
 *     that ends its own lease may take control again, with what it was allowed.
 *   - A run of steps (`run`, rc-steps.ts) is the same single commands in a
 *     row: each step passes every check above by itself.
 *   - A question (`ask`, rc-ask.ts) waits here for the owner, one per bot.
 *     Exactly one thing settles it: a press, the ×, its time, or the end of
 *     the bot's control. A pressed button's steps need the same live lease.
 *   - What is always the owner's (`RC_OWNER_ONLY`) is refused by name.
 *   - Optimistic revision checks (`if_rev` -> `rc_conflict`) and bounded
 *     writes (20/s, 4 in flight -> `rc_busy`).
 *   - Inverse patches kept in memory for 10 s after takeover/end for Undo and
 *     Undo all, preserving any path subsequently modified by the human.
 */
import { createHash } from "node:crypto";
import Ajv, { type ValidateFunction } from "ajv";
import { DEFAULT_NOTIFICATIONS, DEFAULT_RC, type NotificationPrefs, type RcSettings, type AppIcon, type Theme } from "../../shared/profiles";
import {
  nearest,
  ownerOnly,
  RC_ASK_GRACE_MS,
  RC_ASK_MAX_OPEN,
  RC_ASK_MS,
  RC_ASK_TYPING_MS,
  RC_CONSENT_TIMEOUT_MAX_MS,
  RC_CONSENT_TIMEOUT_MS,
  RC_ENDED_RUNS_MAX,
  RC_IDLE_TIMEOUT_MS,
  RC_LOOK_MS,
  RC_MAX_IN_FLIGHT_WRITES,
  RC_MAX_PENDING_CONSENT,
  RC_MUTE_AFTER_REFUSALS,
  RC_PAUSE_RESUME_MS,
  RC_RATE_LIMIT_PER_SEC,
  RC_TOUR_MS,
  RC_UNDO_WINDOW_MS,
  RC_WATCH_COALESCE_MS,
  RC_RUN_TIMEOUT_MS,
  RC_ASK_TEXT_MAX,
  RC_WAIT_MS,
  rcEntries,
  rcError,
  type RcActor,
  type RcAnswer,
  type RcAttribution,
  type RcCapability,
  type RcConsentDecision,
  type RcConsentKind,
  type RcConsentPrompt,
  type RcDriveView,
  type RcEntry,
  type RcError,
  type RcLeaseEndReason,
  type RcLeaseState,
  type RcLeaseView,
  type RcQuestionView,
  type RcRequest,
  type RcResult,
  type RcTakenOverNotice,
  type RcUiCall,
  type RcUiReply,
  type RcWatchEvent,
  type RcWatchRequest,
  type RcWindow,
} from "../../shared/rc";
import "../../shared/app-rc";
import "../../shared/companion-rc";
import "../../shared/workspace-rc";
import "../../shared/chat-rc";
import { toldAction, toldPatch } from "../../shared/rc-told";
import type { WindowControl, WindowSize } from "./window-control";
import { parseAsk, type ParsedAsk } from "./rc-ask";
import { fillRefs, parseSteps, stepRefs, stepText, type ParsedStep } from "./rc-steps";
import { prefPatch, PREFS, readPref, RULES } from "../../shared/settings-rc";

/** Who this client is, as `show` names it. */
export type RcClientInfo = { client_id: string; name: string; profile?: string; app_version: string };

export type RcTimers = {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(h: unknown): void;
};

const realTimers: RcTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export type RcPolicyStore = {
  get(): RcSettings;
  set(patch: Partial<RcSettings>): RcSettings;
};

function memoryPolicy(): RcPolicyStore {
  let state: RcSettings = { ...DEFAULT_RC, allowedBots: [], mutedBots: [], screenshotAllowedBots: [] };
  return {
    get: () => ({
      ...state,
      allowedBots: [...state.allowedBots],
      mutedBots: [...state.mutedBots],
      screenshotAllowedBots: [...(state.screenshotAllowedBots ?? [])],
    }),
    set: (patch) => {
      state = {
        ...state,
        ...patch,
        allowedBots: patch.allowedBots ? [...patch.allowedBots] : [...state.allowedBots],
        mutedBots: patch.mutedBots ? [...patch.mutedBots] : [...state.mutedBots],
        screenshotAllowedBots: patch.screenshotAllowedBots
          ? [...patch.screenshotAllowedBots]
          : [...(state.screenshotAllowedBots ?? [])],
      };
      return state;
    },
  };
}

export type RcHostDeps = {
  /** The window's renderer, or null when there is no window to drive. */
  ui: (call: RcUiCall) => Promise<RcUiReply> | null;
  info: () => RcClientInfo;
  policy?: RcPolicyStore;
  theme?: { get(): Theme; set(t: Theme): void };
  /** The Dock icon; absent where there is no Dock. */
  appIcon?: { get(): AppIcon; set(i: AppIcon): void };
  /** How this Mac shows notifications (`settings.notifications.*`). */
  notifications?: { get(): NotificationPrefs; set(patch: Partial<NotificationPrefs>): void };
  window?: WindowControl;
  activeProfile?: () => string | null;
  /** Main-process scoped screenshot capture (`workspace.screenshot`). */
  screenshot?: (args: Record<string, unknown>) => Promise<RcResult>;
  onDriveChange?: (view: RcDriveView) => void;
  /** Every change of a bot's lease, its end too. */
  onLease?: (lease: RcLeaseView) => void;
  onTakeOverChat?: (bot: string) => void;
  /** Tells the server how the owner answered request `rid`; false: it does
   * not count, as the question may be in the chat by now. Absent: all count. */
  claim?: (rid: number, answer: Record<string, unknown>) => Promise<boolean>;
  timers?: RcTimers;
  now?: () => number;
  coalesceMs?: number;
  idleTimeoutMs?: number;
  consentTimeoutMs?: number;
  pauseResumeMs?: number;
  undoWindowMs?: number;
};

type WatchEntry = {
  sid: number;
  actorKind: "owner" | "bot";
  bot: string | null;
  run: number | null;
  oneShot: boolean;
  since: string;
  paths: Set<string>;
  emit: (ev: RcWatchEvent) => void;
  ready: boolean;
  pending: Record<string, unknown>;
  pendingRev: number;
  timer: unknown;
};

type ChangeRecord = {
  id: number;
  run: number | null;
  actor: string;
  isOwner: boolean;
  summary: string;
  paths: string[];
  at: string;
  target: "companion" | "window";
  inverse: Record<string, unknown>;
  applied: Record<string, unknown>;
  undoWorkspace?: unknown;
  paneIds?: string[];
  undone: boolean;
  /** The last change of a run of steps: every change of that run, so one Undo takes them all back. */
  run_changes?: ChangeRecord[];
};

type Actor = { kind: "owner" } | { kind: "bot"; bot: string; run: number; principal: string };

/** A relayed request, or a step of one: `wait` exists only as a step. */
type Call = Omit<RcRequest, "verb"> & { verb: RcRequest["verb"] | "wait" };

/** What a list of steps came to, as the caller reads it. */
type StepsTold = {
  done: number;
  of: number;
  steps: { step: number; what: string; result: unknown }[];
  failed?: { step: number; what: string } & RcError;
};

/** A run of steps in progress. */
type StepRun = {
  rid: number;
  run: number | null;
  of: number;
  n: number;
  changes: ChangeRecord[];
  /** A step sets the chat's form, so no other step changes it. */
  setsChat: boolean;
  /** Ends it now with this error: no later step runs. */
  stop: (error: RcError) => void;
};

/** A question on screen. `settle` counts once: what comes after it is refused. */
type Question = {
  id: string;
  rid: number;
  run: number | null;
  bot: string | null;
  ask: ParsedAsk;
  state: "open" | "running" | "closed";
  pressed: string | null;
  /** When it goes to the chat, and how far typing may move that. */
  deadline: number;
  latest: number;
  timer: unknown;
  settle: (outcome: AskOutcome) => boolean;
};
type AskOutcome = { how: "answered"; answer: { button?: string; text?: string } } | { how: "dismissed" } | { how: "unanswered" } | { how: "ended"; error: RcError };

type LeaseRecord = {
  run: number;
  bot: string;
  principal: string;
  state: RcLeaseState;
  reason: string;
  since: string;
  lastActivityAt: number;
  changes: number;
  idleTimer: unknown;
  writeTimes: number[];
  history: ChangeRecord[];
  grants: Set<RcCapability>;
  /** Given by the tour: ends with it. */
  tour: boolean;
  endReason?: RcLeaseEndReason;
};

type ConsentOutcome =
  | { status: "approved"; decision: "allow_once" | "allow_run" | "always_allow" }
  | { status: "denied" }
  | { status: "timed_out" }
  | { status: "cancelled"; reason: RcLeaseEndReason | "cancelled" };

type PendingPrompt = RcConsentPrompt & {
  principal: string;
  fingerprint: string;
  rid?: number;
  sid?: number;
  timer: unknown;
  resolve?: (outcome: ConsentOutcome) => void;
};

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

/** Whether action `name` puts something new on the canvas. */
function opensPane(name: string, args: unknown): boolean {
  const opens = (op: unknown) => op === "pane.open" || op === "pane.split";
  if (name === "workspace.batch") return ((args as { ops?: { op?: unknown }[] }).ops ?? []).some((o) => opens(o.op));
  return name === "workspace.layouts.open" || opens(name.replace(/^workspace\./, ""));
}

const same = (a: unknown, b: unknown): boolean => Object.is(a, b) || (typeof a === "object" && typeof b === "object" && canonicalJson(a) === canonicalJson(b));

function requestFingerprint(verb: Call["verb"] | "watch", path: string | undefined, body: unknown): string {
  if (verb === "show") {
    const raw = (body as { paths?: unknown } | null)?.paths;
    const paths = Array.isArray(raw) ? [...raw.filter((p): p is string => typeof p === "string")].sort() : null;
    return canonicalJson({ verb, paths });
  }
  if (verb === "watch") {
    const paths = Array.isArray(body) ? [...body.filter((p): p is string => typeof p === "string")].sort() : [];
    return canonicalJson({ verb, paths });
  }
  return canonicalJson({ verb, path: path ?? null, body: body ?? null });
}

function requestDetail(verb: Call["verb"] | "watch", path: string | undefined, body: unknown): string {
  if (verb === "set" && body && typeof body === "object" && !Array.isArray(body)) {
    return Object.entries(body as Record<string, unknown>)
      .map(([k, v]) => `${k} = ${JSON.stringify(v)}`)
      .join(", ");
  }
  if (verb === "do") {
    const args = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
    const keys = Object.keys(args);
    return keys.length ? `${path ?? ""}(${canonicalJson(args)})` : (path ?? "");
  }
  if (verb === "show") {
    const raw = (body as { paths?: unknown } | null)?.paths;
    const paths = Array.isArray(raw) ? raw.filter((p): p is string => typeof p === "string") : [];
    return paths.length ? `Read ${paths.join(", ")}` : "Read window state";
  }
  if (verb === "ask") return `Ask you: ${String((body as { question?: unknown } | null)?.question ?? "")}`;
  if (verb === "wait") return `Wait until pane ${path ?? ""} is ready`;
  const paths = Array.isArray(body) ? body.filter((p): p is string => typeof p === "string") : [];
  return paths.length ? `Watch ${paths.join(", ")}` : "Watch window state";
}

const err = (
  status: number,
  code: string,
  message: string,
  hint?: string,
  extra?: Pick<RcError, "retry_after_ms" | "rev" | "reason" | "driver">,
): RcResult => ({ ok: false, error: rcError(status, code, message, hint, extra) });

const runOf = (actor: Actor): number | null => (actor.kind === "bot" ? actor.run : null);

function parseActor(actor: RcActor | undefined): Actor | null {
  if (!actor || typeof actor !== "object") return null;
  if (actor.kind === "owner" && actor.principal === "owner") return { kind: "owner" };
  if (
    actor.kind === "bot" &&
    typeof actor.principal === "string" &&
    actor.principal.startsWith("bot:") &&
    actor.principal.length > 4 &&
    typeof actor.run === "number" &&
    Number.isSafeInteger(actor.run) &&
    actor.run > 0
  ) {
    return { kind: "bot", bot: actor.principal.slice(4), run: actor.run, principal: actor.principal };
  }
  return null;
}

export class RcHost {
  private readonly entries: Map<string, RcEntry>;
  private readonly checks = new Map<string, ValidateFunction>();
  private readonly timers: RcTimers;
  private readonly now: () => number;
  private readonly policy: RcPolicyStore;
  private readonly coalesceMs: number;
  private readonly idleTimeoutMs: number;
  private readonly consentTimeoutMs: number;
  private readonly pauseResumeMs: number;
  private readonly undoWindowMs: number;
  readonly schemaRev: string;
  /** Bumped on every state change (remote `set` or local UI change). */
  private rev = 0;
  /** Last observed values of declared state paths, for diffing and undo checks. */
  private lastState: Record<string, unknown> = {};
  /** Bot runs that look at the window: their calls still being answered, and
   * the timer of RC_LOOK_MS after the last one. An open watch looks too. */
  private looks = new Map<number, { open: number; timer: unknown }>();
  /** Active watch subscriptions keyed by server-assigned `sid`. */
  private watches = new Map<number, WatchEntry>();
  /** Active per-run bot leases keyed by `run`. */
  private leases = new Map<number, LeaseRecord>();
  /** Ended runs (final for that run: cannot reacquire). */
  private endedRuns = new Map<number, RcLeaseEndReason>();
  /** Currently driving/paused run (at most one). */
  private driverRun: number | null = null;
  /** Human-wins pause timer & resume deadline. */
  private pauseTimer: unknown = null;
  private pausedUntil = 0;
  /** Pending consent prompts (at most one per bot). */
  private prompts = new Map<string, PendingPrompt>();
  private nextPromptId = 1;
  /** One-shot grants for `--no-wait` Allow once, bound to (run, exact request fingerprint). */
  private onceGrants = new Map<number, { bot: string; grants: Map<string, "approved" | "denied"> }>();
  /** Snapshot of `policy.allowedBots` to detect per-bot revocations in Settings. */
  private allowedBotsSnapshot = new Set<string>();
  /** Consecutive consent refusals per bot (3 -> muted). */
  private refusals = new Map<string, number>();
  /** Runs whose bot ended control itself, with what the owner had allowed: they may take it again. */
  private resumable = new Map<number, { bot: string; reason: string; grants: Set<RcCapability>; tour: boolean }>();
  /** The bot of the running tour, the profile it runs in and its latest end. */
  private tour: { bot: string; client: string; timer: unknown } | null = null;
  /** Runs of steps in progress. */
  private stepRuns = new Set<StepRun>();
  /** Questions on screen, by id; at most one per bot. */
  private questions = new Map<string, Question>();
  private nextQuestionId = 1;
  /** In-flight bot writes (bounded to RC_MAX_IN_FLIGHT_WRITES). */
  private inFlightWrites = 0;
  /** Change history for attribution and undo. */
  private nextChangeId = 1;
  private changesById = new Map<number, ChangeRecord>();
  private lastChange: RcAttribution | null = null;
  private changeTimer: unknown = null;
  /** Taken-over notice + retained inverse patches for 10 s. */
  private takenOver: RcTakenOverNotice | null = null;
  private takenOverHistory: ChangeRecord[] = [];
  private takenOverTimer: unknown = null;

  constructor(
    private readonly deps: RcHostDeps,
    entries: RcEntry[] = rcEntries(),
  ) {
    this.entries = new Map(entries.map((e) => [e.name, e]));
    this.timers = deps.timers ?? realTimers;
    this.now = deps.now ?? Date.now;
    this.policy = deps.policy ?? memoryPolicy();
    this.coalesceMs = deps.coalesceMs ?? RC_WATCH_COALESCE_MS;
    this.idleTimeoutMs = deps.idleTimeoutMs ?? RC_IDLE_TIMEOUT_MS;
    this.consentTimeoutMs = deps.consentTimeoutMs ?? RC_CONSENT_TIMEOUT_MS;
    this.pauseResumeMs = deps.pauseResumeMs ?? RC_PAUSE_RESUME_MS;
    this.undoWindowMs = deps.undoWindowMs ?? RC_UNDO_WINDOW_MS;
    const ajv = new Ajv({ allErrors: false, strict: true });
    for (const e of entries) this.checks.set(e.name, ajv.compile(e.schema));
    this.schemaRev = createHash("sha256").update(JSON.stringify(entries)).digest("hex").slice(0, 12);
    this.allowedBotsSnapshot = new Set(this.policy.get().allowedBots);
  }

  /** Number of active watch streams (for tests and lifecycle checks). */
  get watchCount(): number {
    return this.watches.size;
  }

  /** Current remote-control enabled setting. */
  get enabled(): boolean {
    return this.policy.get().enabled;
  }

  /** Current drive state snapshot for the renderer. */
  driveView(): RcDriveView {
    const leases: RcLeaseView[] = [];
    let driver: RcLeaseView | null = null;
    let watcher: RcLeaseView | null = null;
    let looking = false;
    for (const l of this.leases.values()) {
      const v = this.leaseView(l);
      leases.push(v);
      if (l.state === "driving" || l.state === "paused") driver = v;
      else if (l.state === "watching" && (!watcher || (!looking && this.looksNow(l.run)))) {
        watcher = v;
        looking = this.looksNow(l.run);
      }
    }
    if (!driver && !watcher) {
      for (const w of this.watches.values()) {
        if (w.actorKind === "bot" && w.oneShot && w.ready && w.run !== null && w.bot) {
          watcher = {
            run: w.run,
            bot: w.bot,
            state: "watching",
            reason: "",
            since: w.since,
            changes: 0,
          };
          looking = true;
          break;
        }
      }
    }
    const firstPrompt = this.prompts.values().next().value ?? null;
    const prompt: RcConsentPrompt | null = firstPrompt
      ? {
          id: firstPrompt.id,
          kind: firstPrompt.kind,
          run: firstPrompt.run,
          bot: firstPrompt.bot,
          reason: firstPrompt.reason,
          ...(firstPrompt.detail ? { detail: firstPrompt.detail } : {}),
        }
      : null;
    return {
      leases,
      driver,
      watcher: driver ? null : watcher,
      looking: !driver && looking,
      prompt,
      lastChange: this.lastChange ? { ...this.lastChange } : null,
      takenOver: this.takenOver ? { ...this.takenOver } : null,
      questions: [...this.questions.values()].map(
        (q): RcQuestionView => ({
          id: q.id,
          bot: q.bot,
          question: q.ask.question,
          buttons: q.ask.buttons.map(({ id, label }) => ({ id, label })),
          text: q.ask.text,
          at: q.ask.at,
          state: q.state === "running" ? "running" : "open",
          pressed: q.pressed,
          toChat: q.bot !== null,
        }),
      ),
      tour: this.tour && this.tour.client === this.deps.info().client_id ? this.tour.bot : null,
    };
  }

  /** The manifest as `show` returns it. */
  manifest(paths?: string[]): RcEntry[] {
    const all = [...this.entries.values()];
    if (!paths?.length) return all;
    return all.filter((e) => paths.some((p) => e.name === p || e.name.startsWith(`${p}.`)));
  }

  /** Why a bot may not read `paths`: it names a private entry, or nothing else
   * is under them. A group with one in it (`companion`) answers without it. */
  private privateRead(paths: string[], entries: RcEntry[]): string | null {
    const hidden = entries.filter((e) => e.private);
    const e = hidden.find((h) => paths.includes(h.name)) ?? (hidden.length === entries.length ? hidden[0] : undefined);
    return e ? `${e.name} is owner-only` : null;
  }

  /** The owner started (or continued) the tour with `bot`, or it is over
   * (null): then every run that had control through it loses it for good. */
  setTour(bot: string | null): void {
    const goesOn = bot !== null && this.tourOf(bot);
    const was = this.dropTour();
    if (was && !goesOn) {
      for (const l of [...this.leases.values()]) if (l.tour) this.endLease(l.run, "ended", false);
      for (const [run, r] of [...this.resumable.entries()]) if (r.tour) this.markEndedRun(run, "ended");
    }
    if (bot !== null && this.enabled) {
      this.tour = { bot, client: this.deps.info().client_id, timer: this.timers.setTimeout(() => this.setTour(null), RC_TOUR_MS) };
    }
    if (was || this.tour) this.emitDriveChange();
  }

  /** No new run gets control through the tour; true: one could until now. */
  private dropTour(): boolean {
    if (!this.tour) return false;
    this.timers.clearTimeout(this.tour.timer);
    this.tour = null;
    return true;
  }

  private tourOf(bot: string): boolean {
    return this.tour?.bot === bot && this.tour.client === this.deps.info().client_id;
  }

  /** Called when Settings updates Remote control policy (Off ends all active
   * control and pending/granted requests; revoking a bot invalidates its active
   * leases, watches, prompts and one-shot grants). */
  onPolicyChanged(): void {
    const p = this.policy.get();
    const prevAllowed = this.allowedBotsSnapshot;
    const nextAllowed = new Set(p.allowedBots);
    this.allowedBotsSnapshot = nextAllowed;

    if (!p.enabled) {
      this.setTour(null);
      this.cancelAllPrompts("disabled");
      this.endAllLeases("disabled", false);
      this.closeAllBotWatches("disabled");
      this.stopStepRuns((r) => r.run !== null, rcError(403, "rc_ended", "Remote control was turned off", undefined, { reason: "disabled" }));
      this.onceGrants.clear();
      this.emitDriveChange();
      return;
    }

    // Detect bots revoked from Always-allowed bots and invalidate their active
    // control and any pending/granted requests.
    for (const bot of prevAllowed) {
      if (!nextAllowed.has(bot)) {
        this.invalidateBot(bot, "revoked");
      }
    }

    // If a bot was unmuted in Settings, reset its refusal counter.
    for (const bot of [...this.refusals.keys()]) {
      if (!p.mutedBots.includes(bot)) this.refusals.delete(bot);
    }
    this.emitDriveChange();
  }

  /** Cancels a pending consent request whose caller disconnected or timed out (`rc_cancel`). */
  cancelRequest(rid: number): boolean {
    if (this.stopStepRuns((r) => r.rid === rid, rcError(408, "rc_timeout", "the caller went away"))) this.emitDriveChange();
    for (const [pid, p] of [...this.prompts.entries()]) {
      if (p.rid === rid) {
        this.resolvePrompt(pid, { status: "cancelled", reason: "cancelled" });
        this.emitDriveChange();
        return true;
      }
    }
    return false;
  }

  /** Called when the server signals a bot run finished (`rc_run_ended`, R7 = B).
   * Immediately dismisses open prompts and clears Watching/Driving indicators
   * without showing a "You took over" banner, and permanently marks the run ended. */
  onRunEnded(run: number): void {
    if (!Number.isSafeInteger(run) || run <= 0) return;
    this.markEndedRun(run, "run_ended");
    this.stopStepRuns((r) => r.run === run, rcError(403, "rc_ended", "the bot run ended", undefined, { reason: "run_ended" }));
    this.onceGrants.delete(run);
    let changed = false;
    for (const [pid, p] of [...this.prompts.entries()]) {
      if (p.run === run) {
        this.resolvePrompt(pid, { status: "cancelled", reason: "run_ended" });
        changed = true;
      }
    }
    const closedWatch = this.closeRunWatches(run, "run_ended");
    if (this.leases.has(run)) {
      this.endLease(run, "run_ended", false);
    } else if (changed || closedWatch) {
      this.emitDriveChange();
    }
  }

  /** Called when the server WebSocket drops or switches profile: cancels all
   * pending prompts, closes watches, ends all active leases, and clears endedRuns. */
  onDisconnect(): void {
    this.cancelAllPrompts("disconnected");
    this.unwatchAll();
    this.endAllLeases("disconnected", false);
    this.onceGrants.clear();
    this.stopStepRuns(() => true, rcError(409, "rc_offline", "the server connection dropped"));
    this.endedRuns.clear();
    if (this.changeTimer !== null) {
      this.timers.clearTimeout(this.changeTimer);
      this.changeTimer = null;
    }
    this.emitDriveChange();
  }

  /** Answers one relayed request. Never throws. */
  async handle(req: RcRequest): Promise<RcResult> {
    try {
      const off = this.whenOff();
      if (off) return off;
      const actor = parseActor(req.actor);
      if (!actor) {
        return err(403, "rc_denied", `${req.actor?.principal ?? "this caller"} may not control this window`, "only the owner or a bot run may call axe rc");
      }
      if (req.verb === "end") return this.endVerb(actor);
      if (req.verb === "brief") return await this.brief(actor);
      // The minute a question waits is no look at the window.
      if (req.verb === "ask") return await this.ask(req, actor);
      return await this.look(runOf(actor), () => this.answer(req, actor));
    } catch (e) {
      return err(400, "rc_error", e instanceof Error ? e.message : "failed");
    }
  }

  private async answer(req: RcRequest, actor: Actor): Promise<RcResult> {
    if (req.verb === "run") return this.runSteps(req, actor);
    const pass = await this.admit(req, actor);
    if (!pass.ok) return pass.result;
    const res = await this.perform(req, actor, pass.lease);
    if (!res.ok || !pass.sees) return res;
    return { ok: true, body: { ...(res.body as object), ...(await this.windowPart()) } };
  }

  /** Does `work` as a look of this bot run, which ends RC_LOOK_MS after it. */
  private async look<T>(run: number | null, work: () => Promise<T>): Promise<T> {
    if (run === null) return work();
    const was = this.looksNow(run);
    const l = this.looks.get(run) ?? { open: 0, timer: null };
    this.looks.set(run, l);
    if (l.timer !== null) this.timers.clearTimeout(l.timer);
    l.timer = null;
    l.open += 1;
    if (!was) this.emitLookChange(run);
    try {
      return await work();
    } finally {
      l.open -= 1;
      if (l.open === 0) {
        l.timer = this.timers.setTimeout(() => {
          this.looks.delete(run);
          if (!this.looksNow(run)) this.emitLookChange(run);
        }, RC_LOOK_MS);
      }
    }
  }

  private looksNow(run: number): boolean {
    return this.looks.has(run) || [...this.watches.values()].some((w) => w.actorKind === "bot" && w.run === run);
  }

  /** Only a watching bot's ring comes and goes with its looks. */
  private emitLookChange(run: number): void {
    if (this.leases.get(run)?.state === "watching") this.emitDriveChange();
  }

  private whenOff(): RcResult | null {
    if (this.policy.get().enabled) return null;
    return err(403, "rc_denied", "Remote control is turned off in Settings", "enable Remote control in Settings > Remote control");
  }

  /** Every check before one request (or one step) is carried out: that it is
   * valid, then a bot's permission, which may wait for the owner. `sees`: the
   * caller may read the window too, which Allow once does not cover. */
  private async admit(
    req: Call,
    actor: Actor,
    step?: StepRun,
  ): Promise<{ ok: true; lease: LeaseRecord | null; sees: boolean } | { ok: false; result: RcResult & { ok: false } }> {
    const no = (result: RcResult) => ({ ok: false as const, result: result as RcResult & { ok: false } });
    // Unknown paths/actions, invalid values, read-only and private paths and
    // data writes are refused BEFORE opening any prompt.
    const bad = this.validateBeforeConsent(req, actor);
    if (bad) return no(bad);
    if (actor.kind === "owner") return { ok: true, lease: null, sees: true };
    const detail = requestDetail(req.verb, req.path, req.body);
    const gate = await this.authorizeBotRequest(actor, {
      reason: req.reason,
      detail: step ? `Step ${step.n} of ${step.of}: ${detail}` : detail,
      fingerprint: requestFingerprint(req.verb, req.path, req.body),
      isDestructive: this.requestIsDestructive(req),
      requiredCapability: this.requestCapability(req),
      consentTimeoutMs: req.consent_timeout_ms,
      rid: req.rid,
    });
    if (!gate.ok) return no(gate.result);
    // The owner may have changed their mind while the prompt was open.
    const off = this.whenOff();
    if (off) return no(off);
    const live = this.leases.has(actor.run);
    if (this.endedRuns.has(actor.run) || (gate.mode === "run" && !live)) {
      const endR = this.endedRuns.get(actor.run) ?? "ended";
      return no(err(403, "rc_ended", `lease ended (${endR})`, undefined, { reason: endR }));
    }
    return { ok: true, lease: gate.lease, sees: live };
  }

  /** Carries out one admitted request or step. */
  private async perform(req: Call, actor: Actor, lease: LeaseRecord | null, step?: StepRun): Promise<RcResult> {
    switch (req.verb) {
      case "show":
        return this.show(req.body, actor);
      case "set":
        return this.set(req.body, actor, lease, req.if_rev, step);
      case "do":
        return this.act(req.path ?? "", req.body, actor, lease, req.if_rev, step);
      case "wait":
        return this.waitForPane(req.path ?? "", req.timeout_ms ?? RC_WAIT_MS);
      default:
        return err(400, "rc_unknown", `unknown verb ${String(req.verb)}`, "show, set, do, run, ask or end");
    }
  }

  /** The `rev` and `window` of an answer; nothing when the window does not say. */
  private async windowPart(): Promise<{ rev: number; window?: RcWindow }> {
    const r = await this.ui({ op: "window" });
    return { rev: this.rev, ...(r.ok ? { window: r.value as RcWindow } : {}) };
  }

  /** The window's summary for the prompt of a bot's new run. Only a bot the
   * owner always allows, or the tour's, gets it; nobody is asked, and no lease starts. */
  private async brief(actor: Actor): Promise<RcResult> {
    if (actor.kind !== "bot" || !(this.policy.get().allowedBots.includes(actor.bot) || this.tourOf(actor.bot)) || this.endedRuns.has(actor.run)) {
      return err(403, "rc_denied", "only a bot the owner allows is told what the window shows");
    }
    return { ok: true, body: await this.windowPart() };
  }

  private async waitForPane(paneId: string, timeoutMs: number): Promise<RcResult> {
    const r = await this.ui({ op: "wait_pane", paneId, timeoutMs });
    if (!r.ok) return { ok: false, error: r.error };
    const v = r.value as { state: string; detail?: string };
    if (v.state === "loading") return err(409, "rc_not_ready", `pane ${paneId} was still loading after ${Math.round(timeoutMs / 100) / 10} s`, "wait longer with timeout=SECONDS");
    if (v.state === "error") return err(409, "rc_not_ready", `pane ${paneId} failed to load${v.detail ? `: ${v.detail}` : ""}`);
    return { ok: true, body: r.value };
  }

  /** Carries out a list of steps, each as a single command of its own: same
   * checks, permission, limits and attribution. The whole list is checked
   * before the first step; the first step that fails ends it, and what the
   * steps before it changed stays. */
  private async runSteps(req: RcRequest, actor: Actor): Promise<RcResult> {
    const parsed = parseSteps(req.body);
    if (!parsed.ok) return { ok: false, error: parsed.error };
    const steps = parsed.steps;
    for (const [i, s] of steps.entries()) {
      const bad = this.checkStep(s, actor);
      if (bad && !bad.ok) return { ok: false, error: { ...bad.error, message: `step ${i + 1} (${stepText(s)}): ${bad.error.message}; nothing was changed` } };
    }
    const { sees, ...told } = await this.carryOut(steps, req, actor, req.timeout_ms ?? RC_RUN_TIMEOUT_MS);
    return { ok: true, body: { ...told, ...(sees ? await this.windowPart() : { rev: this.rev }) } };
  }

  /** The steps of a run or of a pressed button, in `allowed` ms. `sees`: the caller may read the window. */
  private async carryOut(steps: ParsedStep[], req: RcRequest, actor: Actor, allowed: number): Promise<StepsTold & { sees: boolean }> {
    let stop!: (error: RcError) => void;
    const stopped = new Promise<RcResult & { ok: false }>((resolve) => (stop = (error) => resolve({ ok: false, error })));
    const run: StepRun = { rid: req.rid, run: actor.kind === "bot" ? actor.run : null, of: steps.length, n: 0, changes: [], setsChat: steps.some((s) => s.verb === "set" && "companion.form" in (s.body as object)), stop };
    this.stepRuns.add(run);
    // Answers before the server gives up on it, so the caller learns where it stopped.
    let left = allowed - Math.min(250, allowed / 10);
    let consent = this.normalizeConsentTimeout(req.consent_timeout_ms);
    const results: unknown[] = [];
    const answered: StepsTold["steps"] = [];
    let failed: StepsTold["failed"];
    let sees = actor.kind === "owner";
    try {
      for (const [i, s] of steps.entries()) {
        run.n = i + 1;
        const one = async (): Promise<RcResult> => {
          const asked = this.now();
          const pass = await this.admitStep(s, req, actor, run, results, consent);
          consent = Math.max(0, consent - (this.now() - asked));
          if (!pass.ok) return pass.result;
          sees = pass.sees;
          const { call, lease } = pass;
          if (call.verb === "wait") call.timeout_ms = Math.max(100, Math.min(call.timeout_ms ?? RC_WAIT_MS, left));
          const began = this.now();
          const res = await this.within(left, this.perform(call, actor, lease, run), allowed);
          left -= this.now() - began;
          return res;
        };
        const r = await Promise.race([stopped, one()]);
        const what = stepText(s);
        if (!r.ok) {
          failed = { step: run.n, what, ...r.error };
          break;
        }
        // The manifest of a `show` is the 10 KB a run is there to save.
        const result = s.verb === "show" ? { state: (r.body as { state: unknown }).state } : r.body;
        results.push(result);
        answered.push({ step: run.n, what, result });
      }
    } finally {
      this.stepRuns.delete(run);
      this.closeStepRun(run);
    }
    if (actor.kind === "bot") sees = sees && this.leases.has(actor.run);
    return { done: answered.length, of: steps.length, steps: answered, ...(failed ? { failed } : {}), sees };
  }

  /** Shows a question and waits for the owner. Its buttons' steps are checked
   * now, before anyone is asked anything, and run when one is pressed. */
  private async ask(req: RcRequest, actor: Actor): Promise<RcResult> {
    const parsed = parseAsk(req.body);
    if (!parsed.ok) return { ok: false, error: parsed.error };
    const ask = parsed.ask;
    for (const b of ask.buttons) {
      for (const [i, s] of (b.steps ?? []).entries()) {
        const call = this.stepCall(s, req);
        const bad = this.requestIsDestructive(call)
          ? err(403, "rc_denied", "it asks the owner each time, so no button can carry it")
          : this.checkStep(s, actor);
        if (bad && !bad.ok) return { ok: false, error: { ...bad.error, message: `button ${b.label}: step ${i + 1} (${stepText(s)}): ${bad.error.message}; nothing was asked` } };
      }
    }
    const bot = actor.kind === "bot" ? actor.bot : null;
    const busy = (): RcResult | null => {
      const open = [...this.questions.values()];
      if (open.some((q) => q.bot === bot)) return err(409, "rc_question_open", `${bot ?? "the owner"} already has a question open`, "wait for its answer, then ask");
      if (open.length >= RC_ASK_MAX_OPEN) return err(429, "rc_busy", `${RC_ASK_MAX_OPEN} questions are open already`, "retry after one is answered");
      return null;
    };
    const full = busy();
    if (full) return full;
    const pass = await this.admitAsk(req, actor);
    if (!pass.ok) return pass.result;
    if (actor.kind === "bot" && pass.lease) {
      const missing = this.stepsNotGranted(ask, pass.lease);
      if (missing) return missing;
    }
    const seen = await this.ui(ask.at ? { op: "point", at: ask.at } : { op: "window" });
    if (!seen.ok) return { ok: false, error: seen.error };
    // Things may have changed while the owner or the window was asked.
    const gone = this.whenOff() ?? busy();
    if (gone) return gone;
    if (actor.kind === "bot" && (this.endedRuns.has(actor.run) || (pass.lease && this.leases.get(actor.run) !== pass.lease))) {
      const reason = this.endedRuns.get(actor.run) ?? "ended";
      return err(403, "rc_ended", `lease ended (${reason})`, undefined, { reason });
    }

    const wait = Math.max(1000, Math.min(req.timeout_ms ?? RC_ASK_MS, RC_ASK_MS));
    let resolve!: (o: AskOutcome) => void;
    const settled = new Promise<AskOutcome>((r) => (resolve = r));
    const q: Question = {
      id: `rcq-${this.nextQuestionId++}`,
      rid: req.rid,
      run: runOf(actor),
      bot,
      ask,
      state: "open",
      pressed: null,
      deadline: this.now() + wait,
      latest: this.now() + wait + RC_ASK_GRACE_MS,
      timer: null,
      settle: (o) => {
        if (q.state !== "open") return false;
        if (q.timer !== null) this.timers.clearTimeout(q.timer);
        q.timer = null;
        q.pressed = o.how === "answered" ? (o.answer.button ?? null) : null;
        q.state = q.pressed !== null && ask.buttons.find((b) => b.id === q.pressed)?.steps ? "running" : "closed";
        if (q.state === "closed") this.questions.delete(q.id);
        resolve(o);
        return true;
      },
    };
    this.questions.set(q.id, q);
    this.armQuestion(q);
    this.emitDriveChange();
    const outcome = await settled;
    try {
      if (outcome.how === "ended") return { ok: false, error: outcome.error };
      if (outcome.how === "unanswered") return { ok: true, body: { answer: null, unanswered: true } };
      const lease = q.run === null ? null : (this.leases.get(q.run) ?? null);
      if (lease) {
        lease.lastActivityAt = this.now();
        this.armIdle(lease);
      }
      const part = async () => (actor.kind === "owner" || lease ? await this.windowPart() : { rev: this.rev });
      if (outcome.how === "dismissed") return { ok: true, body: { answer: null, dismissed: true, ...(await part()) } };
      const { button: id, text } = outcome.answer;
      const button = ask.buttons.find((b) => b.id === id);
      const answer = { ...(button ? { button: button.id, label: button.label } : {}), ...(text !== undefined ? { text } : {}) };
      if (!button?.steps) return { ok: true, body: { answer, ...(await part()) } };
      // Nothing is done for an answer the server did not count: the question goes on in the chat.
      if (this.deps.claim && !(await this.deps.claim(req.rid, answer))) {
        void this.ui({ op: "act", name: "ui.toast", args: { text: `${button.label}: nothing was changed, because the connection was lost. If the question is in the chat, answer it there.` } });
        return err(409, "rc_offline", "the connection dropped before the answer counted");
      }
      const steps = await this.pressedSteps(button.steps, ask, req, actor, pass.lease);
      if (steps.failed) {
        void this.ui({ op: "act", name: "ui.toast", args: { text: `${button.label}: ${steps.done ? `stopped after ${steps.done} of ${steps.of}` : "nothing was changed"}. ${bot ?? "Axe"} was told why.` } });
      }
      return { ok: true, body: { answer, steps, ...(await part()) } };
    } finally {
      this.questions.delete(q.id);
      q.state = "closed";
      this.emitDriveChange();
    }
  }

  private async admitAsk(req: RcRequest, actor: Actor): Promise<{ ok: true; lease: LeaseRecord | null } | { ok: false; result: RcResult }> {
    if (actor.kind === "owner") return { ok: true, lease: null };
    const gate = await this.authorizeBotRequest(actor, {
      reason: req.reason,
      detail: requestDetail("ask", undefined, req.body),
      fingerprint: requestFingerprint("ask", undefined, req.body),
      isDestructive: false,
      consentTimeoutMs: req.consent_timeout_ms,
      rid: req.rid,
    });
    return gate.ok ? { ok: true, lease: gate.lease } : { ok: false, result: gate.result };
  }

  /** A button's step that needs a permission of its own, which this bot does not have. */
  private stepsNotGranted(ask: ParsedAsk, lease: LeaseRecord): RcResult | null {
    for (const b of ask.buttons) {
      for (const s of b.steps ?? []) {
        const cap = this.requestCapability({ ...s, rid: 0 } as unknown as Call);
        if (cap && !lease.grants.has(cap)) return err(403, "rc_denied", `button ${b.label}: ${stepText(s)} needs the ${cap} permission first; nothing was asked`);
      }
    }
    return null;
  }

  /** Runs the pressed button's steps: only under the lease the question was
   * asked with, and with nobody to answer a prompt. */
  private async pressedSteps(steps: ParsedStep[], ask: ParsedAsk, req: RcRequest, actor: Actor, asked: LeaseRecord | null): Promise<StepsTold> {
    const refused = (r: RcResult): StepsTold => ({ done: 0, of: steps.length, steps: [], failed: { step: 1, what: stepText(steps[0]), ...(r as { error: RcError }).error } });
    if (actor.kind === "bot") {
      if (!asked) return refused(err(403, "rc_denied", "the owner allowed the question once, not what its buttons do", "do it with axe rc run, which asks the owner"));
      if (this.leases.get(actor.run) !== asked) return refused(err(403, "rc_ended", "the bot's control had ended", undefined, { reason: this.endedRuns.get(actor.run) ?? "ended" }));
      const missing = this.stepsNotGranted(ask, asked);
      if (missing) return refused(missing);
      // The press is the owner's word to go on now.
      if (this.driverRun === actor.run) this.resumeDriver();
    }
    const { sees: _sees, ...told } = await this.carryOut(steps, { ...req, consent_timeout_ms: 0 }, actor, RC_RUN_TIMEOUT_MS);
    return told;
  }

  private armQuestion(q: Question): void {
    if (q.timer !== null) this.timers.clearTimeout(q.timer);
    q.timer = this.timers.setTimeout(() => {
      q.settle({ how: "unanswered" });
      this.emitDriveChange();
    }, Math.max(0, q.deadline - this.now()));
  }

  /** The owner pressed a button, sent the text or closed the question (null).
   * false: it was settled before, so this does not count. */
  answerQuestion(id: string, answer: RcAnswer): boolean {
    const q = this.questions.get(id);
    if (!q) return false;
    if (!answer) {
      // While its steps run the × only takes the card away.
      if (q.state === "running") this.questions.delete(id);
      else q.settle({ how: "dismissed" });
      this.emitDriveChange();
      return true;
    }
    const text = q.ask.text && typeof answer.text === "string" && answer.text.trim() ? answer.text.trim().slice(0, RC_ASK_TEXT_MAX) : undefined;
    if (answer.button !== undefined ? !q.ask.buttons.some((b) => b.id === answer.button) : text === undefined) return false;
    const counted = q.settle({ how: "answered", answer: { ...(answer.button !== undefined ? { button: answer.button } : {}), ...(text !== undefined ? { text } : {}) } });
    this.emitDriveChange();
    return counted;
  }

  /** The owner is typing an answer: the question stays a little longer. */
  questionTyping(id: string): void {
    const q = this.questions.get(id);
    if (!q || q.state !== "open") return;
    const until = Math.min(q.latest, this.now() + RC_ASK_TYPING_MS);
    if (until <= q.deadline) return;
    q.deadline = until;
    this.armQuestion(q);
  }

  /** What can be told of a step before the run: with references to earlier
   * results, its name; the values once they are known. */
  private checkStep(s: ParsedStep, actor: Actor): RcResult | null {
    const call = this.stepCall(s, { rid: 0, body: null } as RcRequest);
    if (!stepRefs(s).length) return this.validateBeforeConsent(call, actor);
    if (call.verb === "do") {
      return this.entries.get(call.path ?? "")?.action ? null : this.unknown(call.path ?? "", true);
    }
    if (call.verb !== "set") return null;
    const known = Object.fromEntries(Object.entries(call.body as Record<string, unknown>).filter(([, v]) => !stepRefs({ verb: "set", body: { v } }).length));
    const unknown = Object.keys(call.body as object).find((k) => !this.entries.has(k) || this.entries.get(k)!.action);
    if (unknown) return this.unknown(unknown, false);
    return Object.keys(known).length ? this.validateBeforeConsent({ ...call, body: known }, actor) : null;
  }

  private stepCall(s: ParsedStep, req: RcRequest): Call {
    return { rid: req.rid, actor: req.actor, verb: s.verb, path: s.path, body: s.body, reason: req.reason, ...(s.timeoutMs !== undefined ? { timeout_ms: s.timeoutMs } : {}) };
  }

  private async admitStep(
    s: ParsedStep,
    req: RcRequest,
    actor: Actor,
    run: StepRun,
    results: unknown[],
    consent: number,
  ): Promise<{ ok: true; call: Call; lease: LeaseRecord | null; sees: boolean } | { ok: false; result: RcResult & { ok: false } }> {
    const off = this.whenOff();
    if (off && !off.ok) return { ok: false, result: off };
    const filled = fillRefs(s, results);
    if (!filled.ok) return { ok: false, result: filled };
    const call: Call = { ...this.stepCall(filled.step, req), consent_timeout_ms: consent };
    const pass = await this.admit(call, actor, run);
    return pass.ok ? { ...pass, call } : pass;
  }

  /** `work`, or a refusal once the run's time is up. */
  private within(ms: number, work: Promise<RcResult>, allowed: number): Promise<RcResult> {
    return new Promise<RcResult>((resolve, reject) => {
      const timer = this.timers.setTimeout(
        () => resolve(err(408, "rc_timeout", `the run's ${allowed / 1000} s were up`, "give a longer --timeout, or fewer steps")),
        Math.max(0, ms),
      );
      work.then(resolve, reject).finally(() => this.timers.clearTimeout(timer));
    });
  }

  /** Ends the runs of steps and the questions of `which`; true when a question closed. */
  private stopStepRuns(which: (r: { rid: number; run: number | null }) => boolean, error: RcError): boolean {
    for (const r of this.stepRuns) if (which(r)) r.stop(error);
    let closed = false;
    for (const q of [...this.questions.values()]) if (which(q)) closed = q.settle({ how: "ended", error }) || closed;
    return closed;
  }

  /** The attribution line of a finished run: all its changes, with one Undo. */
  private closeStepRun(run: StepRun): void {
    const last = run.changes.at(-1);
    if (!last || this.lastChange?.id !== last.id) return;
    const { step: _step, ...line } = this.lastChange;
    if (run.changes.length > 1) {
      last.run_changes = run.changes;
      line.summary = `made ${run.changes.length} changes`;
      line.canUndo = run.changes.some((c) => c.undoWorkspace !== undefined || Object.keys(c.inverse).length > 0);
    }
    this.lastChange = line;
    this.emitDriveChange();
  }

  /** Starts a watch stream (`rc_watch`): enforces access, pre-consent validation,
   * leases (awaiting consent when consent_timeout_ms > 0), private paths, sends an
   * initial `snapshot` (or `error`), then emits revisioned `patch` events (50 ms
   * coalesced) and real `lease` events. */
  async watch(req: RcWatchRequest, emit: (ev: RcWatchEvent) => void): Promise<void> {
    const actor = parseActor(req.actor);
    await this.look(actor && runOf(actor), () => this.openWatch(req, actor, emit));
  }

  private async openWatch(req: RcWatchRequest, actor: Actor | null, emit: (ev: RcWatchEvent) => void): Promise<void> {
    try {
      if (!this.policy.get().enabled) {
        emit({
          type: "error",
          error: rcError(403, "rc_denied", "Remote control is turned off in Settings", "enable Remote control in Settings > Remote control"),
        });
        return;
      }
      if (!actor) {
        emit({
          type: "error",
          error: rcError(403, "rc_denied", `${req.actor?.principal ?? "this caller"} may not watch this window`, "only the owner or a bot run may watch"),
        });
        return;
      }
      const requested = req.paths.length ? req.paths : undefined;
      const entries = this.manifest(requested).filter((e) => !e.action);
      if (requested && !entries.length) {
        emit({ type: "error", error: this.unknownError(requested[0], false) });
        return;
      }
      if (actor.kind === "bot" && requested) {
        // Explicit request for a private path -> rc_denied before prompting.
        const refused = this.privateRead(requested, entries);
        if (refused) {
          emit({ type: "error", error: rcError(403, "rc_denied", refused) });
          return;
        }
      }
      let watchOneShot = false;
      if (actor.kind === "bot") {
        const fp = requestFingerprint("watch", undefined, req.paths);
        const detail = requestDetail("watch", undefined, req.paths);
        const gate = await this.authorizeBotRequest(actor, {
          reason: req.reason,
          detail,
          fingerprint: fp,
          isDestructive: false,
          consentTimeoutMs: req.consent_timeout_ms,
          sid: req.sid,
        });
        if (!gate.ok) {
          emit({ type: "error", error: gate.result.error });
          return;
        }
        watchOneShot = gate.mode === "once";
        if (!this.policy.get().enabled) {
          emit({
            type: "error",
            error: rcError(403, "rc_denied", "Remote control is turned off in Settings", "enable Remote control in Settings > Remote control"),
          });
          return;
        }
        if (this.endedRuns.has(actor.run) || (!watchOneShot && !this.leases.has(actor.run))) {
          emit({ type: "error", error: rcError(403, "rc_ended", "lease ended", undefined, { reason: this.endedRuns.get(actor.run) ?? "ended" }) });
          return;
        }
      }
      const visible = actor.kind === "owner" ? entries : entries.filter((e) => !e.private);
      const watchPaths = visible.map((e) => e.name);
      // Replace any stale watcher on the same sid before awaiting UI.
      this.unwatch(req.sid);
      const entry: WatchEntry = {
        sid: req.sid,
        actorKind: actor.kind,
        bot: actor.kind === "bot" ? actor.bot : null,
        run: actor.kind === "bot" ? actor.run : null,
        oneShot: watchOneShot,
        since: new Date(this.now()).toISOString(),
        paths: new Set(watchPaths),
        emit,
        ready: false,
        pending: {},
        pendingRev: this.rev,
        timer: null,
      };
      this.watches.set(req.sid, entry);
      const state = await this.readPaths(watchPaths);
      // If unwatched, reset, or lease ended while waiting for the window, drop cleanly.
      if (this.watches.get(req.sid) !== entry) return;
      if (actor.kind === "bot" && (this.endedRuns.has(actor.run) || (!watchOneShot && !this.leases.has(actor.run)))) {
        this.watches.delete(req.sid);
        emit({ type: "error", error: rcError(403, "rc_ended", "lease ended", undefined, { reason: this.endedRuns.get(actor.run) ?? "ended" }) });
        return;
      }
      if (!state.ok) {
        this.watches.delete(req.sid);
        emit({ type: "error", error: state.error });
        return;
      }
      const snapshot = (state.value && typeof state.value === "object" ? state.value : {}) as Record<string, unknown>;
      Object.assign(this.lastState, snapshot);
      entry.ready = true;
      if (watchOneShot) this.emitDriveChange();
      emit({ type: "snapshot", rev: this.rev, state: snapshot });
    } catch (e) {
      this.unwatch(req.sid);
      emit({ type: "error", error: rcError(400, "rc_error", e instanceof Error ? e.message : "failed") });
    }
  }

  /** Stops one watch stream (`rc_unwatch`), clears its coalesce timer, and
   * cancels any pending consent prompt waiting for that `sid`. */
  unwatch(sid: number): void {
    let promptCancelled = false;
    for (const [pid, p] of [...this.prompts.entries()]) {
      if (p.sid === sid) {
        this.resolvePrompt(pid, { status: "cancelled", reason: "cancelled" });
        promptCancelled = true;
      }
    }
    const w = this.watches.get(sid);
    if (!w) {
      if (promptCancelled) this.emitDriveChange();
      return;
    }
    if (w.timer !== null) this.timers.clearTimeout(w.timer);
    this.watches.delete(sid);
    // A bot's watch was a look until now: its ring goes a moment later.
    void this.look(w.run, async () => {});
    if (promptCancelled || w.oneShot) this.emitDriveChange();
  }

  /** Stops every watch stream (disconnect, reconnect, or profile switch). */
  unwatchAll(): void {
    for (const w of this.watches.values()) {
      if (w.timer !== null) this.timers.clearTimeout(w.timer);
    }
    this.watches.clear();
  }

  /** Owner answered a consent prompt in the app modal. */
  respondConsent(promptId: string, decision: RcConsentDecision): boolean {
    const prompt = this.prompts.get(promptId);
    if (!prompt) return false;
    this.prompts.delete(promptId);
    if (prompt.timer !== null) this.timers.clearTimeout(prompt.timer);

    if (this.endedRuns.has(prompt.run) || !this.policy.get().enabled) {
      const reason: RcLeaseEndReason = !this.policy.get().enabled ? "disabled" : (this.endedRuns.get(prompt.run) ?? "ended");
      prompt.resolve?.({ status: "cancelled", reason });
      this.emitDriveChange();
      return false;
    }

    // Destructive actions may only be allowed once or denied, never promoted to run/always.
    const effectiveDecision: RcConsentDecision =
      prompt.kind === "destructive" && (decision === "allow_run" || decision === "always_allow")
        ? "allow_once"
        : decision;

    if (effectiveDecision === "deny") {
      const count = (this.refusals.get(prompt.bot) ?? 0) + 1;
      this.refusals.set(prompt.bot, count);
      if (count >= RC_MUTE_AFTER_REFUSALS) {
        const cur = this.policy.get();
        if (!cur.mutedBots.includes(prompt.bot)) {
          this.policy.set({ mutedBots: [...cur.mutedBots, prompt.bot].sort() });
        }
      }
      if (prompt.kind === "request") {
        // Refusing a request ends that run's ability to re-prompt (no prompt spam).
        this.markEndedRun(prompt.run, "denied");
        this.onceGrants.delete(prompt.run);
        this.closeRunWatches(prompt.run, "denied");
        if (this.leases.has(prompt.run)) {
          this.endLease(prompt.run, "denied", false);
        }
      } else if (!prompt.resolve) {
        const entry = this.onceGrants.get(prompt.run) ?? { bot: prompt.bot, grants: new Map() };
        entry.grants.set(prompt.fingerprint, "denied");
        this.onceGrants.set(prompt.run, entry);
      }
      this.emitDriveChange();
      prompt.resolve?.({ status: "denied" });
      return true;
    }

    this.refusals.delete(prompt.bot);

    if (effectiveDecision === "allow_once") {
      // Single exact request: if a call is awaiting consent, resolve it directly
      // without storing a reusable grant or creating a run lease.
      // If `--no-wait` was used, store one exact-match grant consumed once on retry.
      if (!prompt.resolve) {
        const entry = this.onceGrants.get(prompt.run) ?? { bot: prompt.bot, grants: new Map() };
        entry.grants.set(prompt.fingerprint, "approved");
        this.onceGrants.set(prompt.run, entry);
      }
      // If approving a destructive prompt while this run is paused, resume so it executes.
      if (prompt.kind === "destructive" && this.driverRun === prompt.run) {
        const lease = this.leases.get(prompt.run);
        if (lease && lease.state === "paused") {
          if (this.pauseTimer !== null) {
            this.timers.clearTimeout(this.pauseTimer);
            this.pauseTimer = null;
          }
          this.pausedUntil = 0;
          lease.state = "driving";
          this.emitLeaseEvent(this.leaseView(lease));
        }
      }
      this.emitDriveChange();
      prompt.resolve?.({ status: "approved", decision: "allow_once" });
      return true;
    }

    // `allow_run` or `always_allow`: grant a per-run lease (or upgrade an existing
    // lease with an explicit capability such as `screenshot`).
    if (prompt.kind === "screenshot") {
      if (effectiveDecision === "always_allow") {
        const cur = this.policy.get();
        const prevShots = cur.screenshotAllowedBots ?? [];
        const screenshotAllowedBots = prevShots.includes(prompt.bot) ? prevShots : [...prevShots, prompt.bot].sort();
        const mutedBots = cur.mutedBots.filter((b) => b !== prompt.bot);
        this.policy.set({ screenshotAllowedBots, mutedBots });
      }
      const lease = this.createRunLease({ bot: prompt.bot, run: prompt.run, principal: prompt.principal }, prompt.reason);
      lease.grants.add("screenshot");
      this.emitLeaseEvent(this.leaseView(lease));
      this.emitDriveChange();
      prompt.resolve?.({ status: "approved", decision: effectiveDecision });
      return true;
    }

    if (effectiveDecision === "always_allow") {
      const cur = this.policy.get();
      const allowedBots = cur.allowedBots.includes(prompt.bot) ? cur.allowedBots : [...cur.allowedBots, prompt.bot].sort();
      const mutedBots = cur.mutedBots.filter((b) => b !== prompt.bot);
      this.allowedBotsSnapshot = new Set(allowedBots);
      this.policy.set({ allowedBots, mutedBots });
    }
    this.createRunLease({ bot: prompt.bot, run: prompt.run, principal: prompt.principal }, prompt.reason);
    this.emitDriveChange();
    prompt.resolve?.({ status: "approved", decision: effectiveDecision });
    return true;
  }

  /** Owner pressed ⌘., clicked Take over / Stop, or chose Take over in ⌘K. */
  takeOver(): boolean {
    // Taking control back is the end of the tour's permission too.
    if (this.dropTour()) this.emitDriveChange();
    const active = [...this.leases.values()].filter((l) => l.state !== "pending");
    const oneShotWatch = [...this.watches.values()].find((w) => w.actorKind === "bot" && w.oneShot && w.ready);
    if (!active.length && !oneShotWatch) return false;
    // Prefer the driver for the taken-over notice, else the first watcher.
    const primary = (this.driverRun !== null ? this.leases.get(this.driverRun) : undefined) ?? active[0];
    this.endAllLeases("taken_over", true, primary);
    const closedOneShot = this.closeAllBotWatches("taken_over");
    const targetBot = primary?.bot ?? oneShotWatch?.bot ?? null;
    if (!primary && closedOneShot && oneShotWatch?.run && oneShotWatch.bot) {
      this.markEndedRun(oneShotWatch.run, "taken_over");
      this.emitDriveChange();
    }
    if (targetBot) {
      try {
        this.deps.onTakeOverChat?.(targetBot);
      } catch {
        // Best-effort chat notice; never blocks takeover.
      }
    }
    return true;
  }

  /** Owner clicked Resume in the paused chrome pill. */
  resumeDriver(): boolean {
    if (this.driverRun === null) return false;
    const lease = this.leases.get(this.driverRun);
    if (!lease || lease.state !== "paused") return false;
    if (this.pauseTimer !== null) {
      this.timers.clearTimeout(this.pauseTimer);
      this.pauseTimer = null;
    }
    this.pausedUntil = 0;
    lease.state = "driving";
    this.emitLeaseEvent(this.leaseView(lease));
    this.emitDriveChange();
    return true;
  }

  /** Owner pointer/keyboard input in the window pauses any active bot driver
   * until 2 s after the last input. */
  noteHumanInput(): void {
    this.pauseDriver();
  }

  /** Reverts either one change (`changeId`) or all changes of the taken-over
   * lease (`changeId === undefined`), newest first, preserving any path that
   * was subsequently changed by the human. */
  async undo(changeId?: number): Promise<{ ok: boolean; reverted: number }> {
    const list: ChangeRecord[] = [];
    if (changeId !== undefined) {
      const rec = this.changesById.get(changeId);
      if (rec) list.push(...(rec.run_changes ?? [rec]).filter((r) => !r.undone).reverse());
    } else {
      const src =
        this.takenOverHistory.length > 0
          ? this.takenOverHistory
          : this.driverRun !== null
            ? (this.leases.get(this.driverRun)?.history ?? [])
            : [];
      for (let i = src.length - 1; i >= 0; i--) {
        if (!src[i].undone) list.push(src[i]);
      }
    }
    if (!list.length) return { ok: true, reverted: 0 };

    // Read live state for all candidate paths before computing safe reverts.
    const candidatePaths = new Set<string>();
    for (const rec of list) {
      for (const k of Object.keys(rec.inverse)) candidatePaths.add(k);
    }
    const current = await this.readPaths([...candidatePaths]);
    const live: Record<string, unknown> =
      current.ok && current.value && typeof current.value === "object"
        ? { ...this.lastState, ...(current.value as Record<string, unknown>) }
        : { ...this.lastState };

    const toApply: Record<string, unknown> = {};
    let workspaceRestore: unknown = undefined;
    let hasWorkspaceRestore = false;
    let reverted = 0;
    for (const rec of list) {
      let any = false;
      for (const [k, prevVal] of Object.entries(rec.inverse)) {
        // Preserve owner state if the human changed this path after the bot's write.
        if (k in live && !same(live[k], rec.applied[k])) continue;
        toApply[k] = prevVal;
        live[k] = prevVal;
        any = true;
      }
      if (rec.undoWorkspace !== undefined) {
        workspaceRestore = rec.undoWorkspace;
        hasWorkspaceRestore = true;
        any = true;
      }
      rec.undone = true;
      if (any) reverted += 1;
    }

    if (Object.keys(toApply).length > 0) {
      const r = await this.applyPatch(toApply);
      if (!r.ok) return { ok: false, reverted: 0 };
      if (r.value && typeof r.value === "object") {
        this.notify(r.value as Record<string, unknown>);
      }
    }
    if (hasWorkspaceRestore) {
      const r = await this.ui({ op: "restore_workspace", snapshot: workspaceRestore });
      if (!r.ok) return { ok: false, reverted: 0 };
      if (r.value && typeof r.value === "object") {
        this.notify(r.value as Record<string, unknown>);
      }
    }
    if (changeId === undefined) {
      this.clearTakenOver();
    } else if (this.lastChange?.id === changeId) {
      this.lastChange = { ...this.lastChange, canUndo: false };
    }
    this.emitDriveChange();
    return { ok: true, reverted };
  }

  /** Records a state change from the window (local UI or `rc set`),
   * bumping `rev` once per effective change and scheduling coalesced patches
   * for matching watchers. */
  notify(patch: Record<string, unknown>): void {
    const changed: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(patch)) {
      const e = this.entries.get(k);
      if (!e || e.action) continue;
      if (k in this.lastState && same(this.lastState[k], v)) continue;
      this.lastState[k] = v;
      changed[k] = v;
    }
    const keys = Object.keys(changed);
    if (!keys.length) return;
    this.rev += 1;
    for (const w of this.watches.values()) {
      if (!w.ready) continue;
      let matched = false;
      for (const k of keys) {
        if (w.paths.has(k)) {
          w.pending[k] = changed[k];
          matched = true;
        }
      }
      if (!matched) continue;
      w.pendingRev = this.rev;
      if (w.timer === null) {
        w.timer = this.timers.setTimeout(() => this.flush(w), this.coalesceMs);
      }
    }
  }

  /** This Mac's settings (Settings, the menu) or the window itself changed: tells the watchers of
   * the ones read before. */
  onSettingsChanged(): void {
    this.notify(Object.fromEntries(Object.keys(this.lastState).filter((k) => this.isMainPath(k) && k !== "rc.leases").map((k) => [k, this.readMainPath(k)])));
  }

  // ---- internal lease & policy helpers -----------------------------------

  private markEndedRun(run: number, reason: RcLeaseEndReason): void {
    this.resumable.delete(run);
    this.endedRuns.delete(run);
    this.endedRuns.set(run, reason);
    while (this.endedRuns.size > RC_ENDED_RUNS_MAX) {
      const oldest = this.endedRuns.keys().next().value;
      if (oldest === undefined) break;
      this.endedRuns.delete(oldest);
    }
  }

  private resolvePrompt(promptId: string, outcome: ConsentOutcome): void {
    const prompt = this.prompts.get(promptId);
    if (!prompt) return;
    this.prompts.delete(promptId);
    if (prompt.timer !== null) this.timers.clearTimeout(prompt.timer);
    prompt.resolve?.(outcome);
  }

  private cancelAllPrompts(reason: RcLeaseEndReason): void {
    for (const pid of [...this.prompts.keys()]) {
      this.resolvePrompt(pid, { status: "cancelled", reason });
    }
  }

  private invalidateBot(bot: string, reason: RcLeaseEndReason): void {
    if (this.tour?.bot === bot) this.dropTour();
    for (const [pid, p] of [...this.prompts.entries()]) {
      if (p.bot === bot) {
        this.resolvePrompt(pid, { status: "cancelled", reason });
      }
    }
    for (const [run, entry] of [...this.onceGrants.entries()]) {
      if (entry.bot === bot) this.onceGrants.delete(run);
    }
    for (const [run, lease] of [...this.leases.entries()]) {
      if (lease.bot === bot) {
        this.endLease(run, reason, false);
      }
    }
    const asking = [...this.questions.values()].filter((q) => q.bot === bot).map((q) => q.rid);
    this.stopStepRuns((r) => asking.includes(r.rid), rcError(403, "rc_ended", `lease ended (${reason})`, undefined, { reason }));
    for (const [run, r] of [...this.resumable.entries()]) if (r.bot === bot) this.markEndedRun(run, reason);
    for (const [sid, w] of [...this.watches.entries()]) {
      if (w.actorKind === "bot" && w.bot === bot) {
        if (w.timer !== null) this.timers.clearTimeout(w.timer);
        this.watches.delete(sid);
        if (w.run !== null) this.markEndedRun(w.run, reason);
        w.emit({
          type: "error",
          error: rcError(403, "rc_ended", `lease ended (${reason})`, undefined, { reason }),
        });
      }
    }
  }

  private closeRunWatches(run: number, reason: RcLeaseEndReason): boolean {
    let closed = false;
    for (const [sid, w] of [...this.watches.entries()]) {
      if (w.run === run) {
        if (w.timer !== null) this.timers.clearTimeout(w.timer);
        this.watches.delete(sid);
        closed = true;
        w.emit({
          type: "error",
          error: rcError(403, "rc_ended", `lease ended (${reason})`, undefined, { reason }),
        });
      }
    }
    return closed;
  }

  private closeAllBotWatches(reason: RcLeaseEndReason): boolean {
    let closed = false;
    for (const [sid, w] of [...this.watches.entries()]) {
      if (w.actorKind === "bot") {
        if (w.timer !== null) this.timers.clearTimeout(w.timer);
        this.watches.delete(sid);
        closed = true;
        w.emit({
          type: "error",
          error: rcError(403, "rc_ended", `lease ended (${reason})`, undefined, { reason }),
        });
      }
    }
    return closed;
  }

  private requestIsDestructive(req: Call): boolean {
    if (req.verb === "set" && req.body && typeof req.body === "object" && !Array.isArray(req.body)) {
      return Object.keys(req.body as Record<string, unknown>).some((k) => this.entries.get(k)?.kind === "destructive");
    }
    if (req.verb === "do" && req.path) {
      return this.entries.get(req.path)?.kind === "destructive";
    }
    return false;
  }

  private requestCapability(req: Call): RcCapability | undefined {
    if (req.verb === "do" && req.path) {
      return this.entries.get(req.path)?.capability;
    }
    return undefined;
  }

  private createRunLease(actor: { bot: string; run: number; principal: string }, reason: string, tour = false): LeaseRecord {
    const existing = this.leases.get(actor.run);
    if (existing) {
      existing.lastActivityAt = this.now();
      // Allowed by the owner in its own right meanwhile: it outlives the tour.
      if (!tour) existing.tour = false;
      this.armIdle(existing);
      return existing;
    }
    const lease: LeaseRecord = {
      run: actor.run,
      bot: actor.bot,
      principal: actor.principal,
      state: "watching",
      reason,
      since: new Date(this.now()).toISOString(),
      lastActivityAt: this.now(),
      changes: 0,
      idleTimer: null,
      writeTimes: [],
      history: [],
      grants: new Set<RcCapability>(),
      tour,
    };
    this.leases.set(actor.run, lease);
    this.armIdle(lease);
    this.emitLeaseEvent(this.leaseView(lease));
    return lease;
  }

  private validateBeforeConsent(req: Call, actor: Actor): RcResult | null {
    switch (req.verb) {
      case "show": {
        const raw = (req.body as { paths?: unknown } | null)?.paths;
        const paths = Array.isArray(raw) ? raw.filter((p): p is string => typeof p === "string") : undefined;
        const entries = this.manifest(paths);
        if (paths?.length && !entries.length) return this.unknown(paths[0], false);
        if (actor.kind === "bot" && paths?.length) {
          const refused = this.privateRead(paths, entries);
          if (refused) return err(403, "rc_denied", refused);
        }
        return null;
      }
      case "set": {
        const body = req.body;
        if (typeof body !== "object" || body === null || Array.isArray(body) || !Object.keys(body).length) {
          return err(400, "rc_invalid", "set takes an object of path -> value");
        }
        const patch = body as Record<string, unknown>;
        for (const [name, value] of Object.entries(patch)) {
          const e = this.entries.get(name);
          if (!e || e.action) return this.unknown(name, false);
          if (e.kind === "read") return err(403, "rc_denied", `${name} is read-only`);
          const bad = this.invalid(name, value);
          if (bad) return bad;
          if (actor.kind === "bot" && e.scope === "data") {
            return err(403, "rc_denied", `${e.name} is a data entry and never bot-writable`);
          }
        }
        return null;
      }
      case "do": {
        const name = req.path ?? "";
        const e = this.entries.get(name);
        if (!e?.action) return this.unknown(name, true);
        const args = req.body ?? {};
        const bad = this.invalid(name, args);
        if (bad) return bad;
        if (actor.kind === "bot" && e.scope === "data") {
          return err(403, "rc_denied", `${e.name} is a data entry and never bot-writable`);
        }
        return null;
      }
      case "wait":
        return null;
      default:
        return err(400, "rc_unknown", `unknown verb ${String(req.verb)}`, "show, set, do, run or end");
    }
  }

  private normalizeConsentTimeout(raw?: number): number {
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return 0;
    return Math.min(Math.round(raw), RC_CONSENT_TIMEOUT_MAX_MS);
  }

  private leaseView(l: LeaseRecord, stateOverride?: RcLeaseState, endReason?: RcLeaseEndReason): RcLeaseView {
    const state = stateOverride ?? l.state;
    const reason = endReason ?? l.endReason;
    const caps = [...l.grants];
    return {
      run: l.run,
      bot: l.bot,
      state,
      reason: l.reason,
      since: l.since,
      changes: l.changes,
      ...(caps.length > 0 ? { capabilities: caps } : {}),
      ...(reason ? { end_reason: reason } : {}),
    };
  }

  private async authorizeBotRequest(
    actor: { bot: string; run: number; principal: string },
    opts: {
      reason?: string;
      detail: string;
      fingerprint: string;
      isDestructive: boolean;
      requiredCapability?: RcCapability;
      consentTimeoutMs?: number;
      rid?: number;
      sid?: number;
    },
  ): Promise<{ ok: true; mode: "once" | "run"; lease: LeaseRecord | null } | { ok: false; result: { ok: false; error: RcError } }> {
    const ended = this.endedRuns.get(actor.run);
    if (ended) {
      return {
        ok: false,
        result: {
          ok: false,
          error: rcError(403, "rc_ended", `lease for run ${actor.run} has ended (${ended})`, "start a new run to request control again", { reason: ended }),
        },
      };
    }

    const resume = this.resumable.get(actor.run);
    if (resume) {
      // It ended control itself: what the owner allowed for this run still holds.
      this.resumable.delete(actor.run);
      const lease = this.createRunLease(actor, opts.reason?.trim() || resume.reason, resume.tour);
      for (const g of resume.grants) lease.grants.add(g);
      this.emitDriveChange();
    }
    const existing = this.leases.get(actor.run);
    const pol = this.policy.get();
    if (opts.requiredCapability === "screenshot") {
      // Explicit separate screenshot grant: layout-only leases (`allow_run` / `allowedBots`) NEVER grant screenshots.
      if (existing && existing.grants.has("screenshot")) {
        existing.lastActivityAt = this.now();
        this.armIdle(existing);
        return { ok: true, mode: "run", lease: existing };
      }
      if (pol.mutedBots.includes(actor.bot)) {
        return {
          ok: false,
          result: {
            ok: false,
            error: rcError(403, "rc_denied", `prompts for ${actor.bot} are muted`, "re-enable in Settings > Remote control"),
          },
        };
      }
      if ((pol.screenshotAllowedBots ?? []).includes(actor.bot)) {
        this.refusals.delete(actor.bot);
        const lease = this.createRunLease(actor, opts.reason?.trim() || "");
        lease.grants.add("screenshot");
        this.emitLeaseEvent(this.leaseView(lease));
        this.emitDriveChange();
        return { ok: true, mode: "run", lease };
      }
    } else if (!opts.isDestructive) {
      if (existing) {
        existing.lastActivityAt = this.now();
        this.armIdle(existing);
        return { ok: true, mode: "run", lease: existing };
      }
      if (this.tourOf(actor.bot) && !pol.allowedBots.includes(actor.bot)) {
        const lease = this.createRunLease(actor, opts.reason?.trim() || "", true);
        this.emitDriveChange();
        return { ok: true, mode: "run", lease };
      }
      if (pol.mutedBots.includes(actor.bot)) {
        return {
          ok: false,
          result: {
            ok: false,
            error: rcError(403, "rc_denied", `prompts for ${actor.bot} are muted`, "re-enable in Settings > Remote control"),
          },
        };
      }
      if (pol.allowedBots.includes(actor.bot)) {
        // Always allow (local per-bot setting): mint a run lease covering layout/settings controls (NOT screenshot).
        this.refusals.delete(actor.bot);
        const lease = this.createRunLease(actor, opts.reason?.trim() || "");
        this.emitDriveChange();
        return { ok: true, mode: "run", lease };
      }
    } else {
      if (pol.mutedBots.includes(actor.bot)) {
        return {
          ok: false,
          result: {
            ok: false,
            error: rcError(403, "rc_denied", `prompts for ${actor.bot} are muted`, "re-enable in Settings > Remote control"),
          },
        };
      }
    }

    // Consume an exact-match one-shot grant from `--no-wait` Allow once.
    const onceEntry = this.onceGrants.get(actor.run);
    const onceDecision = onceEntry?.grants.get(opts.fingerprint);
    if (onceDecision === "approved") {
      onceEntry!.grants.delete(opts.fingerprint);
      if (onceEntry!.grants.size === 0) this.onceGrants.delete(actor.run);
      return { ok: true, mode: "once", lease: opts.isDestructive ? (existing ?? null) : null };
    }
    if (onceDecision === "denied") {
      onceEntry!.grants.delete(opts.fingerprint);
      if (onceEntry!.grants.size === 0) this.onceGrants.delete(actor.run);
      return {
        ok: false,
        result: { ok: false, error: rcError(403, "rc_denied", `the owner refused ${opts.detail}`) },
      };
    }

    // One open prompt per bot at a time (prompt-spam protection & same-run concurrency).
    for (const p of this.prompts.values()) {
      if (p.bot === actor.bot) {
        return {
          ok: false,
          result: {
            ok: false,
            error: rcError(409, "rc_consent_pending", `consent prompt already open for ${actor.bot}`, "wait for the pending request or retry after the owner answers"),
          },
        };
      }
    }
    // Bounded pending consent prompts across distinct bots.
    if (this.prompts.size >= RC_MAX_PENDING_CONSENT) {
      return {
        ok: false,
        result: {
          ok: false,
          error: rcError(429, "rc_busy", `too many consent prompts pending (max ${RC_MAX_PENDING_CONSENT})`, "retry after an open prompt is answered"),
        },
      };
    }

    const cleanReason = opts.reason?.trim() || "";
    const kind: RcConsentKind = opts.requiredCapability === "screenshot" ? "screenshot" : opts.isDestructive ? "destructive" : "request";
    const id = `rcp-${this.nextPromptId++}`;
    const waitMs = this.normalizeConsentTimeout(opts.consentTimeoutMs);

    if (waitMs <= 0) {
      // --no-wait: open prompt with bounded expiry and return rc_consent_pending now.
      const timer = this.timers.setTimeout(() => {
        this.resolvePrompt(id, { status: "timed_out" });
        this.emitDriveChange();
      }, this.consentTimeoutMs);
      this.prompts.set(id, {
        id,
        kind,
        run: actor.run,
        bot: actor.bot,
        principal: actor.principal,
        reason: cleanReason,
        detail: opts.detail,
        fingerprint: opts.fingerprint,
        timer,
      });
      this.emitDriveChange();
      return {
        ok: false,
        result: {
          ok: false,
          error: rcError(409, "rc_consent_pending", `waiting for the owner's consent for ${actor.bot}`, "retry after the owner answers the prompt"),
        },
      };
    }

    const outcome = await new Promise<ConsentOutcome>((resolve) => {
      const timer = this.timers.setTimeout(() => {
        this.resolvePrompt(id, { status: "timed_out" });
        this.emitDriveChange();
      }, waitMs);
      this.prompts.set(id, {
        id,
        kind,
        run: actor.run,
        bot: actor.bot,
        principal: actor.principal,
        reason: cleanReason,
        detail: opts.detail,
        fingerprint: opts.fingerprint,
        rid: opts.rid,
        sid: opts.sid,
        timer,
        resolve,
      });
      this.emitDriveChange();
    });

    if (outcome.status === "approved") {
      if (outcome.decision === "allow_once") {
        return { ok: true, mode: "once", lease: opts.isDestructive ? (this.leases.get(actor.run) ?? null) : null };
      }
      const active = this.leases.get(actor.run);
      if (!active) {
        const endR = this.endedRuns.get(actor.run) ?? "ended";
        return {
          ok: false,
          result: { ok: false, error: rcError(403, "rc_ended", `lease ended (${endR})`, undefined, { reason: endR }) },
        };
      }
      return { ok: true, mode: "run", lease: active };
    }
    if (outcome.status === "denied") {
      return {
        ok: false,
        result: { ok: false, error: rcError(403, "rc_denied", `the owner refused control for ${actor.bot}`) },
      };
    }
    if (outcome.status === "timed_out") {
      return {
        ok: false,
        result: {
          ok: false,
          error: rcError(
            408,
            "rc_consent_timeout",
            `no consent answer for ${actor.bot} within ${waitMs} ms`,
            "ask again when the owner is ready, or pass a longer --consent-timeout",
          ),
        },
      };
    }
    return {
      ok: false,
      result: {
        ok: false,
        error: rcError(403, "rc_ended", `consent cancelled (${outcome.reason})`, undefined, {
          reason: outcome.reason === "cancelled" ? "ended" : outcome.reason,
        }),
      },
    };
  }

  private armIdle(lease: LeaseRecord): void {
    if (lease.idleTimer !== null) this.timers.clearTimeout(lease.idleTimer);
    lease.idleTimer = this.timers.setTimeout(() => {
      lease.idleTimer = null;
      if (this.leases.get(lease.run) !== lease) return;
      this.endLease(lease.run, "idle", false);
    }, this.idleTimeoutMs);
  }

  private pauseDriver(): void {
    if (this.driverRun === null) return;
    const lease = this.leases.get(this.driverRun);
    if (!lease || (lease.state !== "driving" && lease.state !== "paused")) return;
    const wasDriving = lease.state === "driving";
    lease.state = "paused";
    this.pausedUntil = this.now() + this.pauseResumeMs;
    if (this.pauseTimer !== null) this.timers.clearTimeout(this.pauseTimer);
    const runId = lease.run;
    this.pauseTimer = this.timers.setTimeout(() => {
      this.pauseTimer = null;
      this.pausedUntil = 0;
      const cur = this.leases.get(runId);
      if (!cur || cur.state !== "paused") return;
      cur.state = "driving";
      this.emitLeaseEvent(this.leaseView(cur));
      this.emitDriveChange();
    }, this.pauseResumeMs);
    if (wasDriving) {
      this.emitLeaseEvent(this.leaseView(lease));
      this.emitDriveChange();
    }
  }

  /** Ends run `run`'s lease: for good, unless the bot let go of it itself (`mayReturn`). */
  private endLease(run: number, reason: RcLeaseEndReason, showTakenOver: boolean, mayReturn = false): boolean {
    const lease = this.leases.get(run);
    if (!lease) return false;
    if (lease.idleTimer !== null) {
      this.timers.clearTimeout(lease.idleTimer);
      lease.idleTimer = null;
    }
    this.leases.delete(run);
    if (mayReturn) this.resumable.set(run, { bot: lease.bot, reason: lease.reason, grants: lease.grants, tour: lease.tour });
    else this.markEndedRun(run, reason);
    this.stopStepRuns(
      (r) => r.run === run,
      rcError(403, "rc_ended", reason === "taken_over" ? "the owner took over" : `lease ended (${reason})`, undefined, { reason }),
    );
    this.onceGrants.delete(run);
    for (const [pid, p] of [...this.prompts.entries()]) {
      if (p.run === run) {
        this.resolvePrompt(pid, { status: "cancelled", reason });
      }
    }
    if (this.driverRun === run) {
      this.driverRun = null;
      if (this.pauseTimer !== null) {
        this.timers.clearTimeout(this.pauseTimer);
        this.pauseTimer = null;
      }
      this.pausedUntil = 0;
    }
    const endedView = this.leaseView(lease, "ended", reason);
    this.emitLeaseEvent(endedView);
    // Close all watch streams owned by this run so no post-revocation data leaks.
    for (const [sid, w] of [...this.watches.entries()]) {
      if (w.run === run) {
        if (w.timer !== null) this.timers.clearTimeout(w.timer);
        this.watches.delete(sid);
        w.emit({
          type: "error",
          error: rcError(403, "rc_ended", `lease ended (${reason})`, undefined, { reason }),
        });
      }
    }
    if (showTakenOver) {
      this.setTakenOver(lease);
    }
    this.emitDriveChange();
    return true;
  }

  private endAllLeases(reason: RcLeaseEndReason, showTakenOver: boolean, primary?: LeaseRecord): void {
    // A question allowed once has no lease, and ends with the others.
    this.stopStepRuns((r) => r.run !== null && !this.leases.has(r.run), rcError(403, "rc_ended", `lease ended (${reason})`, undefined, { reason }));
    for (const run of [...this.resumable.keys()]) this.markEndedRun(run, reason);
    const runs = [...this.leases.keys()];
    for (const run of runs) {
      this.endLease(run, reason, showTakenOver && primary?.run === run);
    }
    if (!runs.length) this.emitDriveChange();
  }

  private setTakenOver(lease: LeaseRecord): void {
    this.clearTakenOver();
    const reversible = lease.history.filter((h) => !h.undone && (Object.keys(h.inverse).length > 0 || h.undoWorkspace !== undefined));
    this.takenOverHistory = [...lease.history];
    this.takenOver = {
      bot: lease.bot,
      run: lease.run,
      changes: lease.changes,
      canUndoAll: reversible.length > 0,
      until: this.now() + this.undoWindowMs,
    };
    this.takenOverTimer = this.timers.setTimeout(() => {
      this.clearTakenOver();
      this.emitDriveChange();
    }, this.undoWindowMs);
  }

  private clearTakenOver(): void {
    if (this.takenOverTimer !== null) {
      this.timers.clearTimeout(this.takenOverTimer);
      this.takenOverTimer = null;
    }
    for (const rec of this.takenOverHistory) {
      this.changesById.delete(rec.id);
    }
    this.takenOver = null;
    this.takenOverHistory = [];
  }

  private emitLeaseEvent(lease: RcLeaseView): void {
    this.deps.onLease?.(lease);
    for (const w of this.watches.values()) {
      if (!w.ready) continue;
      if (w.actorKind === "owner" || w.run === lease.run) {
        w.emit({ type: "lease", lease });
      }
    }
  }

  private emitDriveChange(): void {
    this.deps.onDriveChange?.(this.driveView());
  }

  private endVerb(actor: Actor): RcResult {
    if (actor.kind === "bot") {
      // The bot lets go: unless the owner ended it before, it may take control again.
      this.onceGrants.delete(actor.run);
      this.stopStepRuns((r) => r.run === actor.run, rcError(403, "rc_ended", "lease ended (ended)", undefined, { reason: "ended" }));
      for (const [pid, p] of [...this.prompts.entries()]) {
        if (p.run === actor.run) this.resolvePrompt(pid, { status: "cancelled", reason: "ended" });
      }
      const closedWatch = this.closeRunWatches(actor.run, "ended");
      const ended = this.endLease(actor.run, "ended", false, true);
      if (!ended) this.emitDriveChange();
      return { ok: true, body: { ended: ended || closedWatch, reason: "ended" } };
    }
    // Owner `axe rc end`: ends active bot lease(s) and bot watch streams.
    const had = this.leases.size > 0 || [...this.watches.values()].some((w) => w.actorKind === "bot");
    this.onceGrants.clear();
    this.endAllLeases("ended", false);
    if (this.closeAllBotWatches("ended")) this.emitDriveChange();
    return { ok: true, body: { ended: had, reason: "ended" } };
  }

  private checkBotWriteLimits(lease: LeaseRecord | null): RcResult | null {
    if (this.inFlightWrites >= RC_MAX_IN_FLIGHT_WRITES) {
      return err(429, "rc_busy", `too many writes in flight (max ${RC_MAX_IN_FLIGHT_WRITES})`, "wait for in-flight writes to finish");
    }
    if (!lease) return null;
    const t = this.now();
    lease.writeTimes = lease.writeTimes.filter((ts) => t - ts < 1000);
    if (lease.writeTimes.length >= RC_RATE_LIMIT_PER_SEC) {
      return err(429, "rc_busy", `rate limit exceeded (${RC_RATE_LIMIT_PER_SEC} writes/s)`, "slow down and retry");
    }
    return null;
  }

  private checkDriverAndPause(lease: LeaseRecord | null, run: number): RcResult | null {
    if (this.driverRun !== null && this.driverRun !== run) {
      const cur = this.leases.get(this.driverRun);
      return err(
        409,
        "rc_in_use",
        `${cur?.bot ?? "another bot"} is already driving this window`,
        "wait for it to finish, then retry",
        cur ? { driver: { run: cur.run, bot: cur.bot } } : undefined,
      );
    }
    if (lease && lease.state === "paused") {
      const retry = Math.max(100, this.pausedUntil - this.now());
      return err(409, "rc_user_active", "paused while the owner is active", "retry after retry_after_ms", { retry_after_ms: retry });
    }
    return null;
  }

  private armAttributionExpiry(changeId: number): void {
    if (this.changeTimer !== null) {
      this.timers.clearTimeout(this.changeTimer);
      this.changeTimer = null;
    }
    this.changeTimer = this.timers.setTimeout(() => {
      this.changeTimer = null;
      this.changesById.delete(changeId);
      if (this.lastChange?.id === changeId) {
        this.lastChange = null;
        this.emitDriveChange();
      }
    }, this.undoWindowMs);
  }

  private flush(w: WatchEntry): void {
    w.timer = null;
    if (this.watches.get(w.sid) !== w) return;
    const patch = w.pending;
    w.pending = {};
    if (!Object.keys(patch).length) return;
    w.emit({ type: "patch", rev: w.pendingRev, patch });
  }

  private unknownError(name: string, action: boolean): RcError {
    const owners = ownerOnly(name);
    if (owners) return rcError(403, "rc_denied", `${name}: ${owners} is always the owner's`, "ask the owner to do it in the window");
    const names = [...this.entries.values()].filter((e) => !!e.action === action).map((e) => e.name);
    return rcError(404, "rc_unknown", `no ${action ? "action" : "path"} ${name}`, `nearest: ${nearest(name, names).join(", ")}`);
  }

  private unknown(name: string, action: boolean): RcResult {
    return { ok: false, error: this.unknownError(name, action) };
  }

  private invalid(name: string, value: unknown): RcResult | null {
    const check = this.checks.get(name);
    if (!check || check(value)) return null;
    const e = check.errors?.[0];
    const where = `${name}${e?.instancePath ?? ""}`;
    const allowed = e?.keyword === "enum" ? ` (${(e.params as { allowedValues: unknown[] }).allowedValues.join(", ")})` : "";
    return err(400, "rc_invalid", `${where}: ${e?.message ?? "invalid"}${allowed}`);
  }

  private async ui(call: RcUiCall): Promise<RcUiReply> {
    const pending = this.deps.ui(call);
    if (!pending) return { ok: false, error: rcError(409, "rc_unavailable", "Axe has no window open", "open the window, then retry") };
    return pending;
  }

  private isMainPath(name: string): boolean {
    return name.startsWith("window.") || name === "rc.leases" || name === "profile.active" || name === "settings.theme" || name === "settings.appIcon" || name.startsWith(PREFS);
  }

  private readMainPath(name: string): unknown {
    if (name === "rc.leases") return [...this.leases.values()].map((l) => this.leaseView(l));
    if (name === "profile.active") return this.deps.activeProfile ? this.deps.activeProfile() : (this.deps.info().profile ?? null);
    if (name === "settings.theme") return this.deps.theme ? this.deps.theme.get() : "system";
    if (name === "settings.appIcon") return this.deps.appIcon?.get() ?? null;
    if (name === "window.fullScreen") return this.deps.window?.get()?.fullScreen;
    if (name === "window.size") return this.deps.window?.get()?.size;
    if (name.startsWith(PREFS)) return readPref(name, this.deps.notifications?.get() ?? DEFAULT_NOTIFICATIONS, this.now());
    return undefined;
  }

  private async readPaths(paths: string[]): Promise<RcUiReply> {
    const out: Record<string, unknown> = {};
    const uiPaths: string[] = [];
    for (const p of paths) {
      if (this.isMainPath(p)) out[p] = this.readMainPath(p);
      else uiPaths.push(p);
    }
    if (uiPaths.length) {
      const r = await this.ui({ op: "read", paths: uiPaths });
      if (!r.ok) return r;
      if (r.value && typeof r.value === "object") Object.assign(out, r.value as Record<string, unknown>);
    }
    return { ok: true, value: out };
  }

  private async applyPatch(patch: Record<string, unknown>): Promise<RcUiReply> {
    const out: Record<string, unknown> = {};
    const main = Object.keys(patch).filter((k) => this.isMainPath(k));
    if ("settings.appIcon" in patch && !this.deps.appIcon) return { ok: false, error: rcError(409, "rc_unavailable", "the app icon can be changed only on a Mac") };
    if (main.some((k) => k.startsWith("window."))) {
      const now = this.deps.window?.get();
      if (!now) return { ok: false, error: rcError(409, "rc_unavailable", "Axe has no window open", "open the window, then retry") };
      if ("window.size" in patch && (patch["window.fullScreen"] ?? now.fullScreen)) return { ok: false, error: rcError(409, "rc_unavailable", "a full-screen window has no size of its own", "leave full screen first: window.fullScreen=false") };
    }
    const uiPatch = Object.fromEntries(Object.entries(patch).filter(([k]) => !main.includes(k)));
    // The window may refuse its part, so it goes first: then nothing changed.
    if (Object.keys(uiPatch).length) {
      const r = await this.ui({ op: "apply", patch: uiPatch });
      if (!r.ok) return r;
      if (r.value && typeof r.value === "object") Object.assign(out, r.value as Record<string, unknown>);
    }
    if ("window.fullScreen" in patch) await this.deps.window?.setFullScreen(patch["window.fullScreen"] as boolean);
    if ("window.size" in patch) this.deps.window?.setSize(patch["window.size"] as WindowSize);
    const prefs: Partial<NotificationPrefs> = {};
    for (const k of main) {
      if (k.startsWith("window.")) continue;
      if (k === "settings.theme") this.deps.theme?.set(patch[k] as Theme);
      else if (k === "settings.appIcon") this.deps.appIcon?.set(patch[k] as AppIcon);
      else Object.assign(prefs, prefPatch(k, patch[k], this.now()));
    }
    if (Object.keys(prefs).length) this.deps.notifications?.set(prefs);
    for (const k of main) out[k] = k === "settings.theme" && !this.deps.theme ? patch[k] : this.readMainPath(k);
    return { ok: true, value: out };
  }

  private async show(body: unknown, actor: Actor): Promise<RcResult> {
    const raw = (body as { paths?: unknown } | null)?.paths;
    const paths = Array.isArray(raw) ? raw.filter((p): p is string => typeof p === "string") : undefined;
    const entries = this.manifest(paths);
    if (paths?.length && !entries.length) return this.unknown(paths[0], false);
    if (actor.kind === "bot" && paths?.length) {
      const refused = this.privateRead(paths, entries);
      if (refused) return err(403, "rc_denied", refused);
    }
    const readable = entries.filter((e) => !e.action && (actor.kind === "owner" || !e.private)).map((e) => e.name);
    const state = readable.length ? await this.readPaths(readable) : { ok: true as const, value: {} };
    if (!state.ok) return { ok: false, error: state.error };
    if (state.value && typeof state.value === "object") {
      Object.assign(this.lastState, state.value as Record<string, unknown>);
    }
    return { ok: true, body: { client: this.deps.info(), schema_rev: this.schemaRev, rev: this.rev, manifest: entries, state: state.value } };
  }

  /** Attributes one change: the line and flash in the window, and Undo. A
   * screenshot (`shot`) is told but is no change. */
  private record(
    actor: Actor,
    lease: LeaseRecord | null,
    c: Pick<ChangeRecord, "summary" | "target" | "paths" | "undoWorkspace" | "paneIds"> & Partial<Pick<ChangeRecord, "inverse" | "applied">> & { shot?: boolean },
    step?: StepRun,
  ): void {
    const { shot, undoWorkspace, paneIds, ...what } = c;
    const rec: ChangeRecord = {
      inverse: {},
      applied: {},
      ...what,
      id: this.nextChangeId++,
      run: actor.kind === "bot" ? actor.run : null,
      actor: actor.kind === "bot" ? actor.bot : "owner",
      isOwner: actor.kind === "owner",
      at: new Date(this.now()).toISOString(),
      ...(undoWorkspace !== undefined ? { undoWorkspace } : {}),
      ...(paneIds?.length ? { paneIds } : {}),
      undone: false,
    };
    const isOneShot = actor.kind === "bot" && !lease;
    if (!shot) {
      this.changesById.set(rec.id, rec);
      step?.changes.push(rec);
      if (lease && this.leases.has(lease.run)) {
        lease.changes += 1;
        lease.history.push(rec);
      }
    }
    this.lastChange = {
      id: rec.id,
      actor: rec.actor,
      isOwner: rec.isOwner,
      summary: rec.summary,
      paths: rec.paths,
      at: rec.at,
      canUndo: undoWorkspace !== undefined || Object.keys(rec.inverse).length > 0,
      ...(isOneShot ? { oneShot: true } : {}),
      target: rec.target,
      ...(rec.paneIds ? { paneIds: rec.paneIds } : {}),
      ...(step && step.of > 1 ? { step: { n: step.n, of: step.of } } : {}),
    };
    // With no bot in control nothing else would end the line.
    if (isOneShot || rec.isOwner) this.armAttributionExpiry(rec.id);
    // An owner's CLI write also pauses any active bot driver.
    if (actor.kind === "owner" && !shot) this.pauseDriver();
    this.emitDriveChange();
  }

  /** `applied` with a map of bots cut to the bots the change named. */
  private asAsked(patch: Record<string, unknown>, applied: Record<string, unknown>): Record<string, unknown> {
    const key = `${RULES}bots`;
    const all = applied[key] as Record<string, unknown> | undefined;
    if (!all) return applied;
    return { ...applied, [key]: Object.fromEntries(Object.keys((patch[key] ?? {}) as object).map((b) => [b, all[b]])) };
  }

  private async set(
    body: unknown,
    actor: Actor,
    lease: LeaseRecord | null,
    ifRev?: number,
    step?: StepRun,
  ): Promise<RcResult> {
    if (typeof body !== "object" || body === null || Array.isArray(body) || !Object.keys(body).length) {
      return err(400, "rc_invalid", "set takes an object of path -> value");
    }
    const patch = body as Record<string, unknown>;
    for (const [name, value] of Object.entries(patch)) {
      const e = this.entries.get(name);
      if (!e || e.action) return this.unknown(name, false);
      if (e.kind === "read") return err(403, "rc_denied", `${name} is read-only`);
      const bad = this.invalid(name, value);
      if (bad) return bad;
      if (actor.kind === "bot" && e.scope === "data") {
        return err(403, "rc_denied", `${e.name} is a data entry and never bot-writable`);
      }
    }
    if (actor.kind === "bot") {
      const driveErr = this.checkDriverAndPause(lease, actor.run);
      if (driveErr) return driveErr;
      const limitErr = this.checkBotWriteLimits(lease);
      if (limitErr) return limitErr;
    }
    if (ifRev !== undefined && ifRev !== this.rev) {
      return err(409, "rc_conflict", `state changed (expected rev ${ifRev}, current rev ${this.rev})`, "run axe rc show, then retry", { rev: this.rev });
    }
    // Capture pre-values for inverse patch (Undo / Undo all).
    const preRead = await this.readPaths(Object.keys(patch));
    const preValues: Record<string, unknown> =
      preRead.ok && preRead.value && typeof preRead.value === "object"
        ? { ...this.lastState, ...(preRead.value as Record<string, unknown>) }
        : { ...this.lastState };

    if (actor.kind === "bot") {
      // Re-check after async preRead in case policy changed, human took over, or paused meanwhile.
      if (!this.policy.get().enabled) {
        return err(403, "rc_denied", "Remote control is turned off in Settings", "enable Remote control in Settings > Remote control");
      }
      if (this.endedRuns.has(actor.run) || (lease && !this.leases.has(lease.run))) {
        const endR = this.endedRuns.get(actor.run) ?? "ended";
        return err(403, "rc_ended", `lease ended (${endR})`, undefined, { reason: endR });
      }
      const postDriveErr = this.checkDriverAndPause(lease, actor.run);
      if (postDriveErr) return postDriveErr;
      this.inFlightWrites += 1;
      if (lease) {
        lease.writeTimes.push(this.now());
        if (lease.state === "watching") {
          lease.state = "driving";
          this.driverRun = lease.run;
          this.emitLeaseEvent(this.leaseView(lease));
        } else {
          this.driverRun = lease.run;
        }
      }
    }
    try {
      const r = await this.applyPatch(patch);
      let applied = (r.ok && r.value && typeof r.value === "object" ? r.value : patch) as Record<string, unknown>;
      if (!r.ok) {
        // A server that failed halfway: the owner still sees, and can undo, what did change.
        if (!Object.keys(patch).some((k) => k.startsWith(RULES))) return { ok: false, error: r.error };
        const now = await this.readPaths(Object.keys(patch));
        const live = (now.ok && now.value && typeof now.value === "object" ? now.value : {}) as Record<string, unknown>;
        applied = Object.fromEntries(Object.entries(live).filter(([k, v]) => k in preValues && !same(preValues[k], v)));
        if (!Object.keys(applied).length) return { ok: false, error: r.error };
      }
      const inverse: Record<string, unknown> = {};
      for (const k of Object.keys(applied)) {
        if (k in preValues && !same(preValues[k], applied[k])) {
          inverse[k] = preValues[k];
        }
      }
      this.notify(applied);
      const { summary, target } = toldPatch(this.asAsked(patch, applied));
      this.record(actor, lease, { summary, target, paths: Object.keys(applied), inverse, applied: { ...applied } }, step);
      return r.ok ? { ok: true, body: { state: applied, changed: summary, rev: this.rev } } : { ok: false, error: r.error };
    } finally {
      if (actor.kind === "bot") this.inFlightWrites = Math.max(0, this.inFlightWrites - 1);
    }
  }

  /** Makes room for a pane just opened under the full chat, as the owner's own
   * ⌘-click does, unless the command says itself how the chat stands. Returns
   * the change, for Undo. */
  private async makeRoom(name: string, args: unknown, step?: StepRun): Promise<Pick<ChangeRecord, "inverse" | "applied"> | null> {
    const form = "companion.form";
    if (step?.setsChat || !opensPane(name, args)) return null;
    const now = await this.readPaths([form]);
    if (!now.ok || (now.value as Record<string, unknown>)[form] !== "full") return null;
    const applied = { [form]: "side" };
    if (!(await this.applyPatch(applied)).ok) return null;
    this.notify(applied);
    return { inverse: { [form]: "full" }, applied };
  }

  private async act(
    name: string,
    body: unknown,
    actor: Actor,
    lease: LeaseRecord | null,
    ifRev?: number,
    step?: StepRun,
  ): Promise<RcResult> {
    const e = this.entries.get(name);
    if (!e?.action) return this.unknown(name, true);
    const args = body ?? {};
    const bad = this.invalid(name, args);
    if (bad) return bad;
    if (actor.kind === "bot" && e.scope === "data") {
      return err(403, "rc_denied", `${e.name} is a data entry and never bot-writable`);
    }
    const isReadAction = e.kind === "read";
    if (name === "workspace.screenshot") {
      if (!this.deps.screenshot) {
        return err(501, "rc_unavailable", "screenshots are not available in this build");
      }
      const res = await this.deps.screenshot(args as Record<string, unknown>);
      if (!res.ok) return res;
      const { summary, target } = toldAction(name, args as Record<string, unknown>);
      this.record(actor, lease, { summary, target, paths: [name], shot: true }, step);
      return res;
    }
    if (!isReadAction && actor.kind === "bot") {
      const driveErr = this.checkDriverAndPause(lease, actor.run);
      if (driveErr) return driveErr;
      const limitErr = this.checkBotWriteLimits(lease);
      if (limitErr) return limitErr;
    }
    if (ifRev !== undefined && ifRev !== this.rev) {
      return err(409, "rc_conflict", `state changed (expected rev ${ifRev}, current rev ${this.rev})`, "run axe rc show, then retry", { rev: this.rev });
    }
    if (!isReadAction && actor.kind === "bot") {
      this.inFlightWrites += 1;
      if (lease) {
        lease.writeTimes.push(this.now());
        if (lease.state === "watching") {
          lease.state = "driving";
          this.driverRun = lease.run;
          this.emitLeaseEvent(this.leaseView(lease));
        } else {
          this.driverRun = lease.run;
        }
      }
    }
    try {
      const r = await this.ui({ op: "act", name, args: args as Record<string, unknown> });
      if (!r.ok) return { ok: false, error: r.error };
      if (isReadAction) {
        return { ok: true, body: r.value ?? {} };
      }
      const room = await this.makeRoom(name, args, step);
      const { summary, target } = toldAction(name, args as Record<string, unknown>);
      this.record(actor, lease, { summary, target, paths: [name], undoWorkspace: r.undoWorkspace, paneIds: r.touchedPaneIds, ...room }, step);
      return { ok: true, body: { ...(r.value as object | null), changed: summary } };
    } finally {
      if (!isReadAction && actor.kind === "bot") this.inFlightWrites = Math.max(0, this.inFlightWrites - 1);
    }
  }
}
