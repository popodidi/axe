/**
 * Remote control (`axe rc`): Desktop is the rc server for its own UI. Each
 * feature declares what it exposes with `defineRc()`, next to the state it
 * exposes; `RcHost` (main/rc/rc-host.ts) builds the manifest from them,
 * validates every request against their JSON Schemas (Ajv) and has the
 * renderer apply it through the same store actions as a click.
 *
 * The axe server only relays (capability `rc`; wire frames `rc_hello`,
 * `rc_req`, `rc_res` on the chat WebSocket with `?rc=1`): it never reads a
 * manifest or a body. A path or action is never repurposed: a breaking
 * change gets a new name.
 */

/** A JSON Schema (2020-12), the subset Ajv validates here. */
export type JsonSchema = Record<string, unknown>;

export type RcKind = "read" | "write" | "destructive";
/** `view`: what the window shows; `settings`: a saved preference;
 * `data`: the server's data (never in this version). */
export type RcScope = "view" | "settings" | "data";

export type RcCapability = "screenshot";

export type RcEntry = {
  /** `companion.form`; an action's is its verb (`search.open`). */
  name: string;
  /** An action (`axe rc do`) rather than a state path. */
  action?: boolean;
  kind: RcKind;
  scope: RcScope;
  /** Separate opt-in capability grant required beyond layout-only `view` leases. */
  capability?: RcCapability;
  /** Owner-only to read. */
  private?: boolean;
  summary: string;
  /** A path's value, or an action's arguments (an object). */
  schema: JsonSchema;
};

/** The caller the server verified, as `rc_req` carries it. */
export type RcActor = { principal: string; kind: "owner" | "bot" | "task" | "other"; run?: number | null };

/** `run`: a list of steps (`RcStep`); `ask`: a question with buttons
 * (`RcAsk`); `brief`: the window's summary for a bot's prompt, answered only
 * for a bot that is always allowed or gives the tour. */
export type RcVerb = "show" | "set" | "do" | "end" | "run" | "ask" | "brief";

/** One step of `axe rc run`: a single command, or a wait until a pane is
 * ready. Any string value may be `@N.field`, a field of step N's result. */
export type RcStep =
  | { set: Record<string, unknown> }
  | { do: string; args?: Record<string, unknown> }
  | { show: string[] }
  | { wait: string; timeout_ms?: number };

/** `axe rc ask`: a question shown in the window, with buttons, a text field or
 * both. `at` names what it is about (`RC_TARGETS`, `pane:<id>`); none: a
 * corner. A button's `steps` are run by the app when it is pressed. */
export type RcAsk = {
  question: string;
  buttons?: { id: string; label: string; steps?: RcStep[] }[];
  text?: { placeholder?: string };
  at?: string;
};

/** A question on screen. `running`: answered, and its button's steps are being carried out. */
export type RcQuestionView = {
  id: string;
  /** null: asked by the owner's own `axe rc ask`. */
  bot: string | null;
  question: string;
  buttons: { id: string; label: string }[];
  text: { placeholder: string } | null;
  at: string | null;
  state: "open" | "running";
  pressed: string | null;
  /** Unanswered, it goes on in the chat. */
  toChat: boolean;
};

/** What the owner did with a question; null: dismissed it. */
export type RcAnswer = { button?: string; text?: string } | null;

/** What the window shows, in short: part of every answer to a caller that
 * may read the window. No page or tab titles (they can be anyone's text). */
export type RcWindow = {
  chat: { form: string; side: string; width: number; open: number | null; thread: number | null };
  canvas: {
    tab: string;
    tabs: number;
    /** In reading order. */
    panes: { id: string; widget: string; shows?: string; state: string }[];
    focus: string | null;
    zoom: string | null;
  } | null;
  /** What covers the window: `preview`, `search` or `settings:<section>`. */
  over: string | null;
};
export type RcRequest = {
  rid: number;
  actor: RcActor;
  verb: RcVerb;
  path?: string;
  body: unknown;
  if_rev?: number;
  reason?: string;
  /** Bounded consent wait in ms (`0` or omitted = no wait / immediate `rc_consent_pending`). */
  consent_timeout_ms?: number;
  /** Execution timeout in ms after consent is granted or not needed. */
  timeout_ms?: number;
};
export type RcWatchRequest = {
  sid: number;
  actor: RcActor;
  paths: string[];
  reason?: string;
  consent_timeout_ms?: number;
  timeout_ms?: number;
};
export type RcUnwatch = { sid: number };
export type RcCancel = { rid: number };
export type RcRunEnded = { run: number };
/** Whether the owner's answer to `rid` counts (`rc_claim`): not once the server gave the request up. */
export type RcClaimed = { rid: number; ok: boolean };

export type RcLeaseState = "pending" | "watching" | "driving" | "paused" | "ended";
export type RcLeaseEndReason = "ended" | "taken_over" | "idle" | "disabled" | "revoked" | "denied" | "disconnected" | "run_ended";

/** One per-run bot lease, exposed read-only as `rc.leases` and in `lease` watch events. */
export type RcLeaseView = {
  run: number;
  bot: string;
  state: RcLeaseState;
  reason: string;
  since: string;
  changes: number;
  capabilities?: RcCapability[];
  end_reason?: RcLeaseEndReason;
};

export type RcConsentKind = "request" | "destructive" | "screenshot";

export type RcConsentPrompt = {
  id: string;
  kind: RcConsentKind;
  run: number;
  bot: string;
  reason: string;
  /** Exact action/request that Allow once will execute. */
  detail?: string;
};

export type RcConsentDecision = "allow_once" | "allow_run" | "always_allow" | "deny";

export type RcAttribution = {
  id: number;
  actor: string;
  isOwner: boolean;
  summary: string;
  paths: string[];
  at: string;
  canUndo: boolean;
  /** True when the change came from a one-shot Allow once grant (no active run lease). */
  oneShot?: boolean;
  target: "companion" | "window";
  /** Canvas paneIds touched by this RC change (for per-pane 900ms highlight flash). */
  paneIds?: string[];
  /** Where a run of steps is, while it runs. */
  step?: { n: number; of: number };
};

export type RcTakenOverNotice = {
  bot: string;
  run: number;
  changes: number;
  canUndoAll: boolean;
  until: number;
};

/** Snapshot of Main's remote-control drive state pushed to the renderer. */
export type RcDriveView = {
  leases: RcLeaseView[];
  driver: RcLeaseView | null;
  watcher: RcLeaseView | null;
  /** The watcher looks now or did moments ago (RC_LOOK_MS): the ring shows. */
  looking: boolean;
  prompt: RcConsentPrompt | null;
  lastChange: RcAttribution | null;
  takenOver: RcTakenOverNotice | null;
  /** Open questions, oldest first; at most one per bot. */
  questions: RcQuestionView[];
  /** The bot that may control the window while the tour runs (renderer/tour.ts). */
  tour: string | null;
};

export const EMPTY_RC_DRIVE: RcDriveView = {
  leases: [],
  driver: null,
  watcher: null,
  looking: false,
  prompt: null,
  lastChange: null,
  takenOver: null,
  questions: [],
  tour: null,
};

export type RcWatchEvent =
  | { type: "snapshot"; rev: number; state: Record<string, unknown> }
  | { type: "patch"; rev: number; patch: Record<string, unknown> }
  | { type: "lease"; lease: RcLeaseView }
  | { type: "error"; error: RcError };

/** A refusal: `status` 4xx, `code` an `rc_` name, a `hint` to act on, plus
 * optional machine-readable fields (`retry_after_ms`, `rev`, `reason`, `driver`). */
export type RcError = {
  status: number;
  code: string;
  message: string;
  hint?: string;
  retry_after_ms?: number;
  rev?: number;
  reason?: string;
  driver?: { run: number; bot: string };
};
export type RcResult = { ok: true; body: unknown } | { ok: false; error: RcError };

/** What the renderer is asked to do: read paths, apply a validated patch,
 * run a validated action, restore a workspace undo snapshot, or measure a screenshot target. */
export type RcUiCall =
  | { op: "read"; paths: string[] }
  | { op: "apply"; patch: Record<string, unknown> }
  | { op: "act"; name: string; args: Record<string, unknown> }
  | { op: "restore_workspace"; snapshot: unknown }
  | { op: "window" }
  /** Whether a question or a highlight can be placed at `at` now. */
  | { op: "point"; at: string }
  | { op: "wait_pane"; paneId: string; timeoutMs: number }
  | { op: "screenshot_measure"; target: string; waitReady: boolean; timeoutMs: number };
export type RcUiReply =
  | { ok: true; value: unknown; undoWorkspace?: unknown; touchedPaneIds?: string[] }
  | { ok: false; error: RcError };

/** The rc envelope level Desktop speaks (`rc_hello`'s `rc`). */
export const RC_LEVEL = 1;
/** Verbs beyond level 1's that this app answers (`rc_hello`'s `features`):
 * the server refuses the others at once, as an older app drops them. */
export const RC_FEATURES = ["run", "ask", "brief"] as const;
/** Steps in one `axe rc run`. */
export const RC_RUN_MAX_STEPS = 20;
/** How long a run may take after consent when the request does not say. */
export const RC_RUN_TIMEOUT_MS = 15_000;
/** How long a question waits in the window for an answer, by default and at most. */
export const RC_ASK_MS = 60_000;
/** Typing in a question's text field keeps it open this long after the last key, and this much longer in all. */
export const RC_ASK_TYPING_MS = 20_000;
export const RC_ASK_GRACE_MS = 30_000;
export const RC_ASK_MAX_BUTTONS = 4;
export const RC_ASK_TEXT_MAX = 2000;
/** Questions on screen at once, over all bots. */
export const RC_ASK_MAX_OPEN = 3;
/** How long a step waits for a pane, by default and at most. */
export const RC_WAIT_MS = 5_000;
export const RC_WAIT_MAX_MS = 20_000;
/** How long the renderer has to apply a request (the server waits 5 s). */
export const RC_UI_TIMEOUT_MS = 4000;
/** Watch patch coalescing window in ms. */
export const RC_WATCH_COALESCE_MS = 50;
/** Lease idle expiry: 2 minutes without an rc call (fallback beside R7 = B `rc_run_ended`). */
export const RC_IDLE_TIMEOUT_MS = 120_000;
/** How long the ring stays after a watching bot's last look; its pill stays until the lease ends. */
export const RC_LOOK_MS = 4000;
/** The tour's permission ends after this long, however far the tour is. */
export const RC_TOUR_MS = 3_600_000;
/** Default and max bounded consent wait in ms (C1 Option A). */
export const RC_CONSENT_TIMEOUT_MS = 60_000;
export const RC_CONSENT_TIMEOUT_MAX_MS = 120_000;
/** Max concurrent pending consent prompts across distinct bots (`rc_busy` beyond). */
export const RC_MAX_PENDING_CONSENT = 4;
/** Bounded LRU capacity of `endedRuns` remembered per connection. */
export const RC_ENDED_RUNS_MAX = 1_000;
/** Human-wins pause: bot driver resumes 2 s after last owner input. */
export const RC_PAUSE_RESUME_MS = 2_000;
/** Undo all window after takeover/lease end: 10 seconds. */
export const RC_UNDO_WINDOW_MS = 10_000;
/** Bounded writes: 20 writes per second per run, at most 4 in flight. */
export const RC_RATE_LIMIT_PER_SEC = 20;
export const RC_MAX_IN_FLIGHT_WRITES = 4;
/** Three consecutive consent refusals mute that bot until re-enabled in Settings. */
export const RC_MUTE_AFTER_REFUSALS = 3;

/**
 * What stays the owner's alone: no path or action may ever do it, for any
 * caller. `defineRc` refuses a name that matches, RcHost answers a call to
 * one with the reason (and `hint`: what to do instead), and the renderer's rc
 * code only has the API methods of `RcApi` (renderer/rc-chat.ts), which has
 * none of these.
 */
export const RC_OWNER_ONLY: readonly { what: string; name: RegExp; hint?: string }[] = [
  { what: "sending a message as the owner", name: /(^|\.)(send|submit|press|reply)([A-Z]|\.|$)/ },
  { what: "passwords and sealed forms", name: /(^|\.)(password|secret|seal|sealed|token|credential)s?([A-Z]|\.|$)/ },
  { what: "remote control's own permissions", name: /^(rc\.(?!leases$)|settings\.(rc|remote))/ },
  { what: "privacy choices", name: /(^|\.)(privacy|telemetry)([A-Z]|\.|$)/ },
  { what: "deleting", name: /(^|\.)(delete|remove|archive|clear)([A-Z]|\.|$)/ },
  { what: "installing updates", name: /(^|\.)(install|updates?\.(download|install|restart|apply|now))([A-Z]|\.|$)/ },
  { what: "switching the profile", name: /^profiles?\.(?!active$)/ },
  { what: "closing the window", name: /^window\.close$/ },
  { what: "renaming in the window", name: /^chat\.rename$/, hint: "a bot renames with its own axe commands, such as axe bot rename" },
];

const ownersEntry = (name: string) => RC_OWNER_ONLY.find((o) => o.name.test(name));

/** Which of the owner's own things `name` would be; null: none. */
export const ownerOnly = (name: string): string | null => ownersEntry(name)?.what ?? null;

/** What a caller refused for `name` can do instead. */
export const ownerOnlyHint = (name: string): string => ownersEntry(name)?.hint ?? "ask the owner to do it in the window";

const registry = new Map<string, RcEntry>();

/** Declares one path or action. A name is declared once. */
export function defineRc(entry: RcEntry): RcEntry {
  if (registry.has(entry.name)) throw new Error(`rc: ${entry.name} is declared twice`);
  if (!/^[a-z][a-z0-9]*(\.[a-z][a-zA-Z0-9]*)+$/.test(entry.name)) throw new Error(`rc: bad name ${entry.name}`);
  const owners = ownerOnly(entry.name) ?? (entry.name === "profile.active" && entry.kind !== "read" ? "switching the profile" : null);
  if (owners) throw new Error(`rc: ${entry.name}: ${owners} is always the owner's`);
  registry.set(entry.name, entry);
  return entry;
}

/** Every declared entry, by name. */
export function rcEntries(): RcEntry[] {
  return [...registry.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export const rcError = (
  status: number,
  code: string,
  message: string,
  hint?: string,
  extra?: Pick<RcError, "retry_after_ms" | "rev" | "reason" | "driver">,
): RcError => ({
  status,
  code,
  message,
  ...(hint ? { hint } : {}),
  ...extra,
});

/** The declared names closest to `name`, for an `rc_unknown` hint. */
export function nearest(name: string, names: string[], n = 3): string[] {
  const d = (a: string, b: string) => {
    const row = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      let prev = row[0];
      row[0] = i;
      for (let j = 1; j <= b.length; j++) {
        const cur = row[j];
        row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
        prev = cur;
      }
    }
    return row[b.length];
  };
  return [...names].sort((a, b) => d(name, a) - d(name, b) || a.localeCompare(b)).slice(0, n);
}
