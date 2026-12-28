// Runtimes over `GET /api/runtimes` (the node's last report,
// `runtime::Registry::heartbeat`, plus `spend_7d` and `logins` from the
// server): the Node view's read-only lines (state and the one meter, as
// Telegram's /runtimes list shows them, `runtime_views.rs`, drawn as a bar) and the Runtimes
// view's actions, the same ones /runtimes offers (`runtime_screen` in
// `telegram.rs`), sent as portal writes (task 2993).
import type { ModelLimit } from "./api";
import type { Meter } from "./goals";
import { localDateTime } from "./local-time";

/** One runtime as the node reports it (the fields this view reads). */
export type RuntimeReport = {
  display_name?: string;
  name: string;
  harness: string;
  state: string;
  healthy?: boolean;
  never_logged_in?: boolean;
  pending?: boolean;
  until?: number | null;
  in_use?: number;
  /** `window`, `spend` or `none`; absent from nodes older than the meter. */
  meter?: string;
  out_of_credit?: boolean;
  spend_7d?: number;
  model_limits?: ModelLimit[];
  quota?: {
    window?: string | null;
    utilization?: number | null;
    resets_at?: number | null;
    /** `allowed`, `allowed_warning` or `rejected` (held until `resets_at`). */
    status?: string | null;
    /** The model group whose window it is (Antigravity: `Gemini Models`). */
    group?: string | null;
  } | null;
  providers?: { id: string; state: string }[];
  /** Why its CLI is not installed (`not_installed`). */
  install?: string | null;
  last_failure?: { class?: string; message?: string; at?: number } | null;
  /** The login methods `POST /api/runtimes/<name>/login` takes for it. */
  logins?: RuntimeLogin[];
  /** The providers whose API key it takes (`"method": "api_key", "provider": id`). */
  login_providers?: LoginProvider[];
};

export type RuntimeLogin = { method: string; label: string; provider?: string };

/** A provider row (`provider.rs`): `custom` is `Other…`, which takes a base URL too. */
export type LoginProvider = { id: string; label: string; custom?: boolean; console?: string };

/** A harness `POST /api/runtimes` adds (`harness.rs` rows, as `axe runtimes add` takes them). */
export type Harness = { harness: string; display: string };

export type RuntimesView = {
  can_set_display_name?: boolean;
  managed?: boolean | null;
  stale?: boolean;
  report_age_seconds?: number | null;
  runtimes?: RuntimeReport[];
  /** Harnesses whose CLI the node lacks (Add installs it first). */
  not_installed?: string[];
  /** Every harness the view adds, from the server's harness table. */
  harnesses?: Harness[];
  /** The node's form key: sealed forms are encrypted to it. */
  key?: { fingerprint?: string } | null;
};

export type RuntimeRow = {
  id: string;
  name: string;
  tool: string;
  state: string;
  /** Its quota as a bar (task 3153); null where it shows `–`. */
  bar: QuotaBar | null;
  models?: QuotaBar[];
  running: number;
  /** Down or out of credit: the owner's attention. */
  attention: boolean;
};

/** A harness's display name from the view's harness rows; else as reported. */
const tool = (v: RuntimesView, harness: string) =>
  v.harnesses?.find((h) => h.harness === harness)?.display ?? harness;
/** A harness's meter when the node does not report one (`Harness::meter`). */
const DEFAULT_METER: Record<string, string> = { "claude-code": "window", codex: "window", antigravity: "window" };

/** `claude-1` as people read it: `Claude 1` (`routing::display`). */
export function display(name: string): string {
  const m = /^([a-z]+)-(\d+)$/.exec(name);
  return m ? `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}` : name;
}

/** Dollars for people: `$1.84`, `$0` (`runtime_views::money`). */
export const money = (usd: number) => (usd < 0.005 ? "$0" : `$${usd.toFixed(2)}`);

/** A runtime's state in a few words, as on Telegram. */
export function stateText(r: RuntimeReport, at: (unixSeconds: number) => string): string {
  const until = (w: string) => (r.until ? `${w} until ${at(r.until)}` : w);
  const providers = r.providers ?? [];
  switch (r.state) {
    case "needs_login":
      return r.never_logged_in ? "not logged in" : "needs login";
    case "limited":
      return r.out_of_credit ? "out of credit" : until("out");
    case "degraded":
      return until("failing");
    case "disabled":
      return "turned off";
    case "not_installed":
      return "CLI not installed";
    case "installing":
      return "installing CLI";
  }
  if (providers.length > 0 && providers.every((p) => p.state === "out_of_credit")) return "out of credit";
  const out = providers.filter((p) => p.state === "out_of_credit").map((p) => p.id);
  if (out.length > 0) return `working · ${out.join(", ")} out of credit`;
  return "working";
}

/** A quota window as people read it: `seven_day` is `Week`, `five_hour` is `5-hour`. */
export function windowName(w: string): string {
  if (w === "five_hour") return "5-hour";
  const m = /^seven_day(?:_(\w+))?$/.exec(w);
  if (m) return m[1] ? `Week (${m[1][0].toUpperCase()}${m[1].slice(1)})` : "Week";
  return w.replace(/_/g, " ");
}

/** Seconds until a reset as a short span: `in 2d 4h`, `in 3h 12m`, `in 5m`. */
export function resetsIn(secs: number): string {
  const m = Math.max(0, Math.ceil(secs / 60));
  if (m < 60) return `in ${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `in ${h}h${m % 60 ? ` ${m % 60}m` : ""}`;
  return `in ${Math.floor(h / 24)}d${h % 24 ? ` ${h % 24}h` : ""}`;
}

/**
 * A runtime's quota as a bar (the Goals page's budget bar, task 3153): the
 * window the harness last reported, the share used of it, and when it
 * resets; full and in danger while the window holds the runtime (`rejected`,
 * or limited until the reset). A spend-metered runtime shows its spend with
 * no track (it has no limit); null when the harness reports nothing.
 */
export type QuotaBar = {
  window: string;
  meter: Meter;
  reset: number | null;
  /** What the share counts: `used`, `used · limit reached` while held. */
  suffix: string | null;
  /** When it resets, as the bar's note says it: `resets in 2d 4h · <time>`. */
  note: string | null;
  held: boolean;
};

export function quotaBar(
  r: RuntimeReport,
  at: (unixSeconds: number) => string = (t) => localDateTime(t * 1000),
  now = Date.now() / 1000,
): QuotaBar | null {
  const meter = r.meter ?? DEFAULT_METER[r.harness] ?? "none";
  if (meter === "spend")
    return { window: "This week", meter: { text: money(r.spend_7d ?? 0), share: null, over: false },
      suffix: null,
      reset: null,
      note: null,
      held: false,
    };
  const q = r.quota;
  const u = q?.utilization;
  if (meter !== "window" || !q?.window || typeof u !== "number") return null;
  const held = q.status === "rejected" || (r.state === "limited" && !r.out_of_credit);
  const healthy = r.healthy ?? r.state === "ok";
  if (!healthy && !held) return null;
  // Seconds in the stream; accept milliseconds too (`runtime::quota_hold`).
  const t = q.resets_at ?? (held ? r.until : null) ?? null;
  const reset = t && t > 100_000_000_000 ? Math.floor(t / 1000) : t;
  const share = held ? 1 : Math.min(1, Math.max(0, u));
  return {
    window: q.group ? `${windowName(q.window)} · ${q.group}` : windowName(q.window),
    meter: { text: `${Math.round((held ? Math.max(1, u) : u) * 100)}%`, share, over: held || u >= 1 },
    suffix: held ? "used · limit reached" : "used",
    reset,
    note: reset ? `resets ${reset > now ? `${resetsIn(reset - now)} · ` : ""}${at(reset)}` : null,
    held,
  };
}

/** Whether a model is out now: a hold ends at its reset, before the next report says so. */
const modelOut = (l: ModelLimit, now: number) => l.held && l.resets_at != null && l.resets_at > now;

export function modelBars(r: RuntimeReport, at: (t: number) => string, now = Date.now() / 1000): QuotaBar[] | undefined {
  return r.model_limits?.map((l) => {
    const { model, utilization, resets_at: reset } = l;
    const out = modelOut(l, now);
    return {
      window: model,
      meter: {
        text: utilization == null ? "–" : `${Math.round(utilization * 100)}%`,
        share: utilization,
        over: out,
      },
      suffix: utilization == null ? null : "used",
      reset,
      note: reset ? `${out ? "out until" : "resets"} ${at(reset)}` : null,
      held: out,
    };
  });
}

/** The rows of the view: runtimes waiting for their first login are not runtimes yet. */
export function runtimeRows(v: RuntimesView, at = (t: number) => localDateTime(t * 1000)): RuntimeRow[] {
  return (v.runtimes ?? [])
    .filter((r) => !r.pending)
    .map((r) => {
      const state = stateText(r, at);
      return {
        id: r.name,
        name: r.display_name ?? display(r.name),
        tool: tool(v, r.harness),
        state,
        bar: quotaBar(r, at),
        models: modelBars(r, at),
        running: r.in_use ?? 0,
        attention: state !== "working",
      };
    });
}

/** The add control's choices: every harness the server adds, a missing CLI noted. */
export function addChoices(v: RuntimesView): { value: string; label: string; display: string }[] {
  return (v.harnesses ?? []).map((h) => ({
    value: h.harness,
    display: h.display,
    label: v.not_installed?.includes(h.harness) ? `${h.display} (installs the CLI)` : h.display,
  }));
}

/** A provider as its button says it: `Other…` for the custom row (`pick_label`). */
export const providerLabel = (p: LoginProvider) => (p.custom ? `${p.label}…` : p.label);

/** What the owner can do to a runtime, as /runtimes offers it. */
export type RuntimeActions = {
  install: boolean;
  /**
   * `Log in` while it needs one, `Re-login` otherwise (`Add provider` for a
   * working runtime that logs in per provider); null when it has no login.
   */
  login: "Log in" | "Re-login" | "Add provider" | null;
  check: boolean;
  retry: boolean;
  /** Moves its CLI to the newest release in axe's pinned line (`axe runtimes upgrade`, task 3644). */
  upgrade: boolean;
  remove: boolean;
};

/** A runtime's actions; none on a node without a runtime registry. */
export function runtimeActions(r: RuntimeReport, managed: boolean, now = Date.now() / 1000): RuntimeActions {
  const none = { install: false, login: null, check: false, retry: false, upgrade: false, remove: false };
  if (!managed) return none;
  const credit = !!r.out_of_credit || (r.providers ?? []).some((p) => p.state === "out_of_credit");
  const cliMissing = r.state === "not_installed" || r.state === "installing";
  const methods = (r.logins ?? []).length;
  const canLogin = (methods > 0 || (r.login_providers ?? []).length > 0) && !cliMissing;
  const again = methods > 0 ? "Re-login" : "Add provider";
  return {
    install: r.state === "not_installed",
    login: canLogin ? (r.state === "needs_login" ? "Log in" : again) : null,
    check: credit,
    retry: !credit && (r.state === "limited" || r.state === "degraded" || (r.state === "ok" && !!r.model_limits?.some((l) => modelOut(l, now)))),
    // Upgrade a working CLI; a broken one is fixed by its login or install first.
    upgrade: r.state === "ok" && !r.pending,
    remove: true,
  };
}

/** A login method as a button says it (`method_label` in `telegram.rs`). */
export function methodLabel(l: RuntimeLogin): string {
  if (l.method === "device") {
    if (l.label === "web sign-in") return "Sign in on web";
    if (l.label.endsWith(" sign-in")) return l.label[0].toUpperCase() + l.label.slice(1);
    return "Device code";
  }
  if (l.method === "token") return "Paste token";
  if (l.method === "api_key") return "Paste API key";
  return l.label[0].toUpperCase() + l.label.slice(1);
}

/** The last failure in a few words, while the runtime is not ok: `auth_invalid at …`. */
export function lastError(r: RuntimeReport, at: (unixSeconds: number) => string): string | null {
  const f = r.last_failure;
  if (!f?.class || r.state === "ok") return r.install || null;
  const what = f.message ? `${f.class}: ${f.message}` : f.class;
  return f.at ? `${what} (${at(f.at)})` : what;
}

/** The Runtimes view's rows: every runtime, those waiting for their first login too. */
export function managedRows(v: RuntimesView, at = (t: number) => localDateTime(t * 1000)) {
  const managed = !!v.managed;
  return (v.runtimes ?? []).map((r) => ({
    report: r,
    name: r.display_name ?? display(r.name),
    tool: tool(v, r.harness),
    state: r.pending ? "waiting for its first login" : stateText(r, at),
    attention: r.pending || stateText(r, at) !== "working",
    error: lastError(r, at),
    bar: quotaBar(r, at),
    models: modelBars(r, at),
    running: r.in_use ?? 0,
    actions: runtimeActions(r, managed),
  }));
}

/** A login started from the portal (`"via": "web"`). */
export type WebLogin = {
  runtime: string;
  text: string;
  /** The sealed form to open (`link`) and send the reply back to (`form`). */
  form?: { form: string; link: string; purpose: string; fingerprint?: string; expires?: string } | null;
  /** A device login: the sign-in link and one-time code the CLI printed. */
  device?: { url?: string | null; code?: string | null; output: string } | null;
};

/** A sealed reply as the form page makes it: `sealed.v1.<form>.<ciphertext>`. */
export function sealedFor(text: string, form: string): string | null {
  const t = text.trim();
  return t.startsWith(`sealed.v1.${form}.`) && !/\s/.test(t) ? t : null;
}

/** An enrolled node as `GET /api/nodes` lists it (the fields the portal reads). */
export type NodeRow = { name: string; state: string; connected?: boolean; host?: string | null };

/**
 * `path` addressed to node `node` (`?node=`, task 3574): runtimes are a
 * node's own, so with several nodes a read or change names the node. No
 * node: the server's default (the only one).
 */
export function onNode(path: string, node?: string | null): string {
  if (!node) return path;
  return `${path}${path.includes("?") ? "&" : "?"}node=${encodeURIComponent(node)}`;
}

/** The node id of a bot's `node` (`node:<id>`); none for `node:default` or `node:none`. */
export function botNodeId(node?: string | null): string | null {
  const id = node?.startsWith("node:") ? node.slice("node:".length) : null;
  return id && id !== "default" && id !== "none" ? id : null;
}

/** A key fingerprint shortened for a heading: `SHA256:171b 9d5f 2429 … a331` → `171b 9d5f…a331`. */
export function shortFingerprint(fp: string | null | undefined): string | null {
  if (!fp) return null;
  const groups = fp.replace(/^SHA256:/i, "").trim().split(/\s+/).filter(Boolean);
  if (groups.length <= 3) return groups.join(" ");
  return `${groups.slice(0, 2).join(" ")}…${groups[groups.length - 1]}`;
}
