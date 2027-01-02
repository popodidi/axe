/**
 * ServerLink: how every Axe client talks to one server, over HTTP and one
 * chat WebSocket. The client passes in `fetch`, the socket and its clock.
 *
 * A connect is a handshake: `GET /healthz` (offline vs alive),
 * `GET /api/version` (protocol overlap and capabilities), then the single
 * user-scoped chat socket `GET /api/chat/ws`, which opens with `hello`.
 * Every request and the WebSocket upgrade carry `x-axe-protocol`. A drop
 * reconnects with backoff and `after=` the newest message id seen, so no
 * message is lost or repeated. A socket can also die without a close (a
 * sleep, a network change: half-open), so the link pings every
 * [`HEARTBEAT_MS`] and drops a socket that has sent nothing (no frame, ping
 * or pong) for [`DEAD_MS`]; `wake()` probes it at once with a [`WAKE_MS`]
 * deadline, or reconnects now when it is waiting out a backoff. A `4000`
 * close (the client fell behind) reconnects at once and tells the client to
 * refetch; `4004` (credential revoked) stops. A new config (another server)
 * bumps the epoch: anything the old socket or old requests still deliver is
 * dropped.
 */
import type { DocCommentWrite, DocCommentResult } from "./doc-comments";
import {
  botsFrom,
  nodesFrom,
  resolvedFrom,
  runtimesFrom,
  webLoginFrom,
  type BotChannel,
  type ChatFound,
  type BotDetail,
  type BotView,
  type FormState,
  type FormSubmitted,
  type Ask,
  type Goal,
  type GoalEvent,
  type InboxArchiveBody,
  type InboxArchived,
  type InboxEvents,
  type InboxList,
  type InboxReadBody,
  type InboxReadResult,
  type InboxUnarchiveResult,
  type InboxUnreadBody,
  type InboxUnreadResult,
  type StatsData,
  type StatsQuery,
  type Tunnel,
  type NewBot,
  type NodeDetail,
  type NodeLogs,
  type Rule,
  type SttView,
  type WebLogin,
  type BlobMeta,
  type DocBody,
  type DocEntry,
  type DocVersion,
  type NodeSeries,
  type NodeSummary,
  type RunLogQuery,
  type RunLogReply,
  type RunMeta,
  type RuntimesView,
  type Service,
  type ServiceLog,
  type Task,
  type TaskEvent,
  type TaskRun,
  type TaskSummary,
  type ThreadStartResult,
  type Attachment,
  type BotRun,
  type BotSummary,
  type Chat,
  type ChatEditBody,
  type ChatMessage,
  type ChatPage,
  type ChatQuery,
  type MessageEditBody,
  type PinAddBody,
  type PinList,
  type PinSetBody,
  type ResolvedRef,
  type Result,
  type ServerVersion,
  type SearchQuery,
  type SearchResponse,
} from "@axe-os/api-types";
import { parseFrame, type BridgeEvent, type Frame } from "./frames";
import {
  canSend,
  manageRequest,
  noRoute,
  TOO_OLD,
  type ManageAction,
  type ManageResult,
  type NodeMetricsQuery,
  type RunKey,
  type RunsQuery,
  type AsksQuery,
  type GoalsQuery,
  type RoutinesQuery,
  type ServicesQuery,
  type TasksListQuery,
} from "@axe-os/data-hub";
import { CAP, CLIENT_PROTOCOL, MIN_SERVER_PROTOCOL, PROTOCOL_HEADER, compat, compatRangeOf, maxBlobBytes, mobileCompatRefusal } from "./protocol";
import { sttFrom } from "./stt";

export type SavedServerFacts = {
  principal?: string;
  capabilities?: string[];
  serverVersion?: string;
  serverProtocol?: number;
  minProtocol?: number;
  maxBlobBytes?: number | null;
  /** Last persisted message id (`meta.message_at`) so cold start sends `?after=`. */
  messageAt?: number;
};

/** Cap on missed messages replayed over the socket before reloading visible views. */
export const MAX_MISSED_MESSAGES = 500;

export type LinkConfig = { serverUrl: string; bearerToken?: string; savedFacts?: SavedServerFacts };

/** `desktop_compat` as the server sends it: the Axe (macOS) versions it works with. */
export type DesktopRange = { min: string; max: string; recommended: string };

export type ConnStatus =
  | "connecting"
  | "connected"
  | "reconnecting"
  | "offline"
  | "unauthorized"
  | "client_too_old"
  | "server_too_old"
  /** Axe Edge and a release server on another protocol: Axe's server. */
  | "use_stable";

/** The connection as a client's screens see it. */
export type ConnState = {
  status: ConnStatus;
  /** The server's host as shown to the user (no credentials). */
  host: string;
  /** The server's canonical origin (`scheme://host[:port]`, no credentials). */
  serverUrl?: string;
  principal: string;
  capabilities: string[];
  serverVersion: string;
  serverProtocol: number;
  /** The oldest node protocol the server serves (`min_node_protocol`, else
   * `min_protocol`; a 426's own when the server refused this client): a bundled local node below it is
   * paused until Desktop updates. 0 when unknown. */
  minProtocol: number;
  maxBlobBytes: number | null;
  /** The Axe versions the server works with (`desktop_compat`); null or
   * absent: unbounded (Desktop's `desktop-compat.ts`). */
  desktopCompat?: DesktopRange | null;
  /** The Axe Mobile versions the server works with (`mobile_compat`); null or absent: unbounded. */
  mobileCompat?: DesktopRange | null;
  /** Plain-language detail for a non-happy state. */
  detail?: string;
  /** Timestamp (ms since epoch) of the next scheduled reconnect attempt, or null. */
  nextTryAt?: number | null;
  /** `unauthorized` with no API key stored for the server (an imported
   * profile signs in again): the client says "Sign in", not "rejected". */
  keyless?: boolean;
};

/** Why a client does not connect to a server. */
export type LinkRefusal = { status: "client_too_old" | "server_too_old" | "use_stable"; detail: string };

/** The part of a WebSocket the link uses. */
export type LinkSocket = {
  on(ev: "open", cb: () => void): void;
  on(ev: "message", cb: (data: unknown, binary?: boolean) => void): void;
  on(ev: "close", cb: (code: number, reason: unknown) => void): void;
  on(ev: "error", cb: (err: unknown) => void): void;
  on(ev: "ping" | "pong", cb: () => void): void;
  close(code?: number): void;
  /** A WebSocket ping (the server answers with a pong). */
  ping?(): void;
  /** Drops the connection at once, with no closing handshake. */
  terminate?(): void;
  /** Sends a text frame. */
  send?(data: string | Uint8Array): void;
};

/** The part of a `fetch` reply the link reads. */
export type LinkReply = { ok: boolean; status: number; headers?: { get(name: string): string | null }; text(): Promise<string> };
export type LinkRequest<B> = { method: string; headers: Record<string, string>; body?: B; signal: AbortSignal };

export type Timers = {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(h: unknown): void;
};

export type LinkDeps<R extends LinkReply = LinkReply, B = string> = {
  fetch: (url: string, init: LinkRequest<B | string>) => Promise<R>;
  openWs: (url: string, headers: Record<string, string>) => LinkSocket;
  /** The client's name, on every message it sends (`axe_desktop_app`). */
  client: string;
  /** This build's version, sent as `client_version` beside `client` so a
   * bot's wake line reads `via axe_desktop_app <version>`. */
  clientVersion?: string;
  timers?: Timers;
  /** Wall clock in ms (defaults to `Date.now`). */
  now?: () => number;
  /** Uniform random in `[0, 1)` for reconnect backoff jitter (defaults to `Math.random`). */
  random?: () => number;
  /** Request timeout. */
  timeoutMs?: number;
  /** How often the link pings the chat socket. */
  heartbeatMs?: number;
  /** A socket silent this long is dead: dropped and reconnected. */
  deadMs?: number;
  /** After `wake()`, a socket silent this long is dead. */
  wakeMs?: number;
};

export const RESYNC = 4000;
export const REVOKED = 4004;
export const BACKOFF_MS = [500, 1000, 2000, 4000, 8000, 15000];
export const SEND_RETRY_MS = [300, 900];
/** The server pings every 30 s too, so a live socket is never silent for
 * [`DEAD_MS`] even when it carries no chat traffic. */
export const HEARTBEAT_MS = 15_000;
export const DEAD_MS = 45_000;
export const WAKE_MS = 5_000;
const realTimers: Timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

const runPath = ({ source, runId }: RunKey) => (source === "bot" ? `/api/bot-runs/${runId}` : `/api/runs/${runId}`);
/** A Desktop connected to the server for remote control. */
export type DesktopClient = { client_id: string; name: string };

/** How long a blob link a ref chip opens stays valid: an hour, enough to
 * open and reload it, short-lived in the browser's history. */
export const BLOB_LINK_TTL = 3600;

const fail = <T>(status: number, error: string): Result<T> => ({ ok: false, status, error });

/** `?a=1&b=2` of the pairs that have a value, else nothing. */
const query = (pairs: [string, string | number | undefined][]) => {
  const set = pairs.filter(([, v]) => v !== undefined).map(([k, v]) => `${k}=${encodeURIComponent(v!).replaceAll("%20", "+")}`);
  return set.length ? `?${set.join("&")}` : "";
};

/** The query that names the node a runtime route is about. */
const onNode = (node: string | undefined) => query([["node", node || undefined]]);

/** The query for `GET /api/runs` and `GET /api/bot-runs` (`bot` and `context`: bot runs only). */
export const runsQuery = (q?: RunsQuery) => query([["bot", q?.bot || undefined], ["context", q?.context || undefined], ["live", q?.live ? 1 : undefined], ["limit", q?.limit]]);

export class ServerLink<R extends LinkReply = LinkReply, B = string> {
  protected cfg: LinkConfig;
  protected readonly deps: Required<LinkDeps<R, B>>;
  protected epoch = 0;
  protected ws: LinkSocket | null = null;
  protected timer: unknown = null;
  /** The live socket's heartbeat and deadline timers. */
  protected beat: unknown = null;
  protected deadline: unknown = null;
  /** `wake()` pinged the socket and the short deadline runs: another wake does not extend it. */
  protected probing = false;
  protected attempt = 0;
  protected dropped = false;
  protected fastFactsReady = false;
  protected stopped = true;
  /** The newest message id delivered: the reconnect cursor (null until
   * the first `hello` of this server). */
  protected last: number | null = null;
  /** The newest notification id delivered: `after_notif=` on a reconnect,
   * so the unread ones missed meanwhile replay (null until the first
   * `hello` that names the log). */
  protected notif: number | null = null;
  protected stateListeners = new Set<(s: ConnState) => void>();
  protected eventListeners = new Set<(e: BridgeEvent) => void>();
  state: ConnState;

  constructor(cfg: LinkConfig, deps: LinkDeps<R, B>) {
    this.cfg = cfg;
    this.deps = {
      timers: realTimers,
      now: () => Date.now(),
      random: () => Math.random(),
      timeoutMs: 15_000,
      heartbeatMs: HEARTBEAT_MS,
      deadMs: DEAD_MS,
      wakeMs: WAKE_MS,
      clientVersion: "",
      ...deps,
    };
    const savedAt = cfg.savedFacts?.messageAt;
    if (typeof savedAt === "number" && savedAt > 0) this.last = savedAt;
    this.fastFactsReady = Boolean(
      cfg.savedFacts &&
        Array.isArray(cfg.savedFacts.capabilities) &&
        cfg.savedFacts.capabilities.length > 0 &&
        cfg.savedFacts.serverVersion,
    );
    this.state = this.blank("connecting");
  }

  // ---- what a client may do its own way ----------------------------------

  /** The client's name in a bot's log ("renamed in Axe"). */
  protected readonly product: string = "Axe";

  /** The server's host as shown, and its origin. */
  protected place(url: string): Pick<ConnState, "host" | "serverUrl"> {
    const origin = /^https?:\/\/([^/?#]+)/i.exec(url);
    return { host: origin?.[1] ?? url, serverUrl: origin?.[0] };
  }

  /** What to tell about a request that got no answer. */
  protected unreachable(_error: unknown): string {
    return `Can't reach ${this.state.host}`;
  }

  /** What to tell when there is no key for the server. */
  protected noKey(): string {
    return "No API key is stored for this server.";
  }

  /** Whether the client connects to this server; null: it does. */
  protected refusal(ver: ServerVersion): LinkRefusal | null {
    const c = compat(ver);
    const { host } = this.state;
    if (!c.ok) {
      return c.reason === "client_too_old"
        ? { status: c.reason, detail: `${host} needs a newer Axe. Update the app.` }
        : { status: c.reason, detail: `${host} runs Axe ${ver.version}, which is too old for this app (protocol ${c.have}, ${MIN_SERVER_PROTOCOL} needed). Update the server.` };
    }
    if (this.deps.client === "axe_mobile_app") {
      return mobileCompatRefusal(ver, host, this.deps.clientVersion);
    }
    return null;
  }

  /** More of what the server's version says. */
  protected facts(ver: ServerVersion): Partial<ConnState> {
    const mobileCompat = compatRangeOf(ver.mobile_compat);
    return mobileCompat ? { mobileCompat } : {};
  }

  /** More query parameters for the chat socket. */
  protected socketQuery(): [string, string][] {
    return [];
  }

  /** The chat socket said hello. */
  protected onHello(_ws: LinkSocket): void {}

  /** A frame the link does not know; true: it is dealt with. */
  protected onFrame(_ws: LinkSocket, _epoch: number, _frame: Frame): boolean {
    return false;
  }

  /** The chat socket is gone. */
  protected onSocketEnd(): void {}

  // ---- the connection ----------------------------------------------------

  protected blank(status: ConnState["status"]): ConnState {
    const saved = this.cfg.savedFacts;
    return {
      status,
      ...this.place(this.cfg.serverUrl),
      principal: saved?.principal || "owner",
      capabilities: saved?.capabilities ? [...saved.capabilities] : [],
      serverVersion: saved?.serverVersion || "",
      serverProtocol: saved?.serverProtocol ?? 0,
      minProtocol: saved?.minProtocol ?? 0,
      maxBlobBytes: saved?.maxBlobBytes ?? null,
    };
  }

  /** The epoch: bumped by every config change and stop. */
  get generation() {
    return this.epoch;
  }

  get lastMessageId() {
    return this.last ?? 0;
  }

  get serverUrl() {
    return this.cfg.serverUrl.replace(/\/+$/, "");
  }

  onState(cb: (s: ConnState) => void) {
    this.stateListeners.add(cb);
    return () => void this.stateListeners.delete(cb);
  }

  onEvent(cb: (e: BridgeEvent) => void) {
    this.eventListeners.add(cb);
    return () => void this.eventListeners.delete(cb);
  }

  protected set(patch: Partial<ConnState>) {
    this.state = { ...this.state, ...patch };
    for (const cb of this.stateListeners) cb(this.state);
  }

  protected emit(e: BridgeEvent) {
    for (const cb of this.eventListeners) cb(e);
  }

  /** Connects (or reconnects) to the configured server. */
  start() {
    this.stopped = false;
    return this.connect(this.epoch);
  }

  /** Closes the socket and cancels timers; late deliveries are dropped. */
  stop() {
    this.stopped = true;
    this.epoch++;
    this.clearTimer();
    this.closeWs();
    if (this.state.nextTryAt !== null && this.state.nextTryAt !== undefined) {
      this.state = { ...this.state, nextTryAt: null };
    }
  }

  /** Closes the socket while nobody looks (a phone's background). The next
   * `start()` catches up like after a drop: the messages since the last one
   * seen, then a refetch of the rest. */
  pause() {
    this.stop();
    this.dropped = true;
  }

  /** A new server (a profile switch): nothing of the old one leaks through. */
  configure(cfg: LinkConfig) {
    this.stop();
    this.cfg = cfg;
    const savedAt = cfg.savedFacts?.messageAt;
    this.last = typeof savedAt === "number" && savedAt > 0 ? savedAt : null;
    this.notif = null;
    this.attempt = 0;
    this.dropped = false;
    this.fastFactsReady = Boolean(
      cfg.savedFacts &&
        Array.isArray(cfg.savedFacts.capabilities) &&
        cfg.savedFacts.capabilities.length > 0 &&
        cfg.savedFacts.serverVersion,
    );
    this.state = this.blank("connecting");
    for (const cb of this.stateListeners) cb(this.state);
    return this.start();
  }

  /** A user's Retry: reconnect now with a full handshake to pick up version/compat changes. */
  retry() {
    this.clearTimer();
    this.attempt = 0;
    this.fastFactsReady = false;
    this.closeWs();
    this.epoch++;
    this.stopped = false;
    return this.connect(this.epoch);
  }

  /** The machine woke, the screen unlocked or the window took focus: a
   * socket that died meanwhile may still look open. Probe it now (a ping
   * that must be answered within [`WAKE_MS`]); a reconnect waiting out its
   * backoff runs now. */
  wake() {
    if (this.stopped) return;
    const ws = this.ws;
    if (ws) {
      // Waking up again gives it no more time.
      if (!this.probing) this.arm(ws, this.epoch, this.deps.wakeMs);
      this.probing = true;
      try {
        ws.ping?.();
      } catch {
        // Not open yet: the deadline still covers it.
      }
      return;
    }
    if (this.timer !== null && this.state.status !== "connected") {
      this.clearTimer();
      this.attempt = 0;
      void this.connect(this.epoch);
    }
  }

  /** The device's network changed (e.g. Wi-Fi to mobile data): drop any stale
   * socket or backoff timer and reconnect at once. */
  networkChanged() {
    if (this.stopped) return;
    const st = this.state.status;
    if (st === "unauthorized" || st === "client_too_old" || st === "server_too_old" || st === "use_stable") return;
    this.clearTimer();
    this.attempt = 0;
    this.clearBeat();
    this.onSocketEnd();
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      this.dropped = true;
      if (ws.terminate) ws.terminate();
      else ws.close(1000);
    } else if (this.last !== null) {
      this.dropped = true;
    }
    this.epoch++;
    void this.connect(this.epoch);
  }

  /** Closes the socket (if any) and stops its heartbeat. */
  protected closeWs() {
    this.clearBeat();
    this.onSocketEnd();
    const ws = this.ws;
    this.ws = null;
    if (!ws) return;
    // What happens until the next one opens is missed, whoever closed it.
    this.dropped = true;
    ws.close(1000);
  }

  protected clearBeat() {
    if (this.beat !== null) this.deps.timers.clearTimeout(this.beat);
    if (this.deadline !== null) this.deps.timers.clearTimeout(this.deadline);
    this.beat = null;
    this.deadline = null;
  }

  /** (Re)starts `ws`'s deadline: dead unless it sends something within `ms`. */
  protected arm(ws: LinkSocket, epoch: number, ms = this.deps.deadMs) {
    if (this.deadline !== null) this.deps.timers.clearTimeout(this.deadline);
    this.probing = false;
    this.deadline = this.deps.timers.setTimeout(() => {
      this.deadline = null;
      if (epoch !== this.epoch || this.ws !== ws) return;
      // Half-open: no close will ever come, so end it here.
      if (ws.terminate) ws.terminate();
      else ws.close(1000);
      this.lost(ws, epoch, 1006);
    }, ms);
  }

  /** Pings `ws` every [`HEARTBEAT_MS`] while it is the live socket. */
  protected pulse(ws: LinkSocket, epoch: number) {
    this.beat = this.deps.timers.setTimeout(() => {
      this.beat = null;
      if (epoch !== this.epoch || this.ws !== ws) return;
      try {
        ws.ping?.();
      } catch {
        // Not open: the deadline ends it.
      }
      this.pulse(ws, epoch);
    }, this.deps.heartbeatMs);
  }

  protected clearTimer() {
    if (this.timer !== null) this.deps.timers.clearTimeout(this.timer);
    this.timer = null;
  }

  protected schedule(epoch: number) {
    if (this.stopped || epoch !== this.epoch) return;
    this.clearTimer();
    const base = BACKOFF_MS[Math.min(this.attempt, BACKOFF_MS.length - 1)]!;
    const jitter = Math.round(base * 0.25 * Math.max(0, Math.min(1, this.deps.random())));
    const ms = base + jitter;
    this.attempt++;
    this.set({ nextTryAt: this.deps.now() + ms });
    this.timer = this.deps.timers.setTimeout(() => {
      this.timer = null;
      void this.connect(epoch);
    }, ms);
  }

  protected headers(json: boolean): Record<string, string> {
    const h: Record<string, string> = { [PROTOCOL_HEADER]: String(CLIENT_PROTOCOL) };
    if (this.cfg.bearerToken) h.authorization = `Bearer ${this.cfg.bearerToken}`;
    if (json) h["content-type"] = "application/json";
    return h;
  }

  protected async raw(
    method: string,
    path: string,
    body?: B | string,
    contentType?: string,
    externalSignal?: AbortSignal,
  ): Promise<R> {
    const ac = new AbortController();
    const onExternalAbort = () => ac.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        ac.abort();
      } else {
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }
    const t = this.deps.timers.setTimeout(() => ac.abort(), this.deps.timeoutMs);
    try {
      const headers = this.headers(false);
      if (contentType) headers["content-type"] = contentType;
      return await this.deps.fetch(this.serverUrl + path, { method, headers, body, signal: ac.signal });
    } finally {
      this.deps.timers.clearTimeout(t);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    }
  }

  /** One JSON request as a result envelope; 401 and 426 also move the state. */
  async request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<Result<T>> {
    const epoch = this.epoch;
    let res: R;
    try {
      res = await this.raw(
        method,
        path,
        body === undefined ? undefined : JSON.stringify(body),
        body === undefined ? undefined : "application/json",
        signal,
      );
    } catch (e) {
      if (signal?.aborted) return fail(0, "request cancelled");
      return fail(0, e instanceof Error && e.name === "AbortError" ? "the server did not answer in time" : "the server is unreachable");
    }
    let parsed: unknown = null;
    const text = await res.text().catch(() => "");
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        if (res.ok) return fail(502, "the server sent a malformed reply");
      }
    }
    if (epoch !== this.epoch) return fail(0, "the connection changed");
    if (!res.ok) {
      const error =
        parsed && typeof parsed === "object" && typeof (parsed as { error?: unknown }).error === "string"
          ? (parsed as { error: string }).error
          : `HTTP ${res.status}`;
      if (res.status === 401) this.toState("unauthorized", error);
      if (res.status === 426) {
        const min = (parsed as { min_protocol?: unknown } | null)?.min_protocol;
        const known = typeof min === "number" && Number.isSafeInteger(min);
        this.toState("client_too_old", error, known ? { minProtocol: min } : {});
      }
      return fail(res.status, error);
    }
    return { ok: true, value: parsed as T };
  }

  protected toState(status: ConnState["status"], detail?: string, more: Partial<ConnState> = {}) {
    if (status === "unauthorized" || status === "client_too_old" || status === "server_too_old" || status === "use_stable") {
      this.clearTimer();
      this.closeWs();
      this.epoch++;
    }
    // No key at all (an imported profile: keys stay with the app that made them).
    if (status === "unauthorized" && !this.cfg.bearerToken) this.set({ status, keyless: true, detail: this.noKey(), nextTryAt: null });
    else this.set({ ...more, status, detail, keyless: undefined, nextTryAt: null });
  }

  /** A write retried on network errors and 5xx with the same body (and so
   * the same idempotency key): at most one message results. Never on another
   * server than the one it was for. */
  protected async retried<T>(method: string, path: string, body: unknown): Promise<Result<T>> {
    const cfg = this.cfg;
    let r = await this.request<T>(method, path, body);
    for (const ms of SEND_RETRY_MS) {
      if (r.ok || (r.status !== 0 && r.status < 500)) return r;
      await new Promise<void>((res) => this.deps.timers.setTimeout(res, ms));
      if (this.cfg !== cfg) return fail(0, "the connection changed");
      r = await this.request<T>(method, path, body);
    }
    return r;
  }

  protected async connect(epoch: number) {
    if (epoch !== this.epoch || this.stopped) return;
    this.set({ status: this.dropped ? "reconnecting" : "connecting", detail: undefined, nextTryAt: null });
    // Fast path: when we already have saved server facts (or facts from an
    // earlier connect), open the socket at once; full handshake only if that fails.
    if (this.fastFactsReady) {
      this.openSocket(epoch, true);
      return;
    }
    return this.fullHandshake(epoch);
  }

  protected async fullHandshake(epoch: number) {
    if (epoch !== this.epoch || this.stopped) return;
    let health: R;
    try {
      health = await this.raw("GET", "/healthz");
    } catch (e) {
      if (epoch !== this.epoch) return;
      this.set({ status: "offline", detail: this.unreachable(e) });
      return this.schedule(epoch);
    }
    if (epoch !== this.epoch) return;
    if (!health.ok) {
      this.set({ status: "offline", detail: `${this.state.host} answered HTTP ${health.status}` });
      return this.schedule(epoch);
    }
    const v = await this.request<ServerVersion>("GET", "/api/version");
    if (epoch !== this.epoch) return;
    if (!v.ok) {
      if (v.status === 401 || v.status === 426) return;
      this.set({ status: "offline", detail: v.error });
      return this.schedule(epoch);
    }
    const ver = v.value;
    if (!ver || typeof ver !== "object" || typeof ver.version !== "string") {
      this.set({ status: "offline", detail: "the server sent a malformed version" });
      return this.schedule(epoch);
    }
    this.set({
      serverVersion: ver.version,
      serverProtocol: ver.protocol ?? 0,
      minProtocol: ver.min_node_protocol ?? ver.min_protocol ?? 0,
      capabilities: Array.isArray(ver.capabilities) ? ver.capabilities.filter((c) => typeof c === "string") : [],
      maxBlobBytes: maxBlobBytes(ver),
      ...this.facts(ver),
    });
    const no = this.refusal(ver);
    if (no) return this.toState(no.status, no.detail);
    this.fastFactsReady = true;
    this.openSocket(epoch, false);
  }

  protected openSocket(epoch: number, fastPath = false) {
    const base = this.serverUrl.replace(/^http/, "ws");
    const topics = this.state.capabilities.includes(CAP.topics);
    const hasSync = this.state.capabilities.includes(CAP.sync);
    const q = query([
      ...this.socketQuery(),
      ["topics", topics ? "1" : undefined],
      ["node_samples", topics && this.state.capabilities.includes(CAP.nodeSamples) ? "1" : undefined],
      ["after", this.last ?? undefined],
      ["max_missed", this.last !== null && hasSync ? MAX_MISSED_MESSAGES : undefined],
      ["after_notif", this.notif ?? undefined],
    ]);
    const url = `${base}/api/chat/ws${q}`;
    let ws: LinkSocket;
    try {
      ws = this.deps.openWs(url, this.headers(false));
    } catch {
      if (fastPath) {
        this.fastFactsReady = false;
        void this.fullHandshake(epoch);
        return;
      }
      this.set({ status: "reconnecting" });
      return this.schedule(epoch);
    }
    this.ws = ws;
    const resumed = this.dropped;
    let gotHello = false;
    let catchingUp = false;
    let replayedCount = 0;
    let overflowEmitted = false;
    // Anything from the server proves the socket alive.
    const heard = () => {
      if (epoch === this.epoch && this.ws === ws) this.arm(ws, epoch);
    };
    this.clearBeat();
    this.arm(ws, epoch);
    this.pulse(ws, epoch);
    ws.on("ping", heard);
    ws.on("pong", heard);
    ws.on("message", (data) => {
      if (epoch !== this.epoch) return;
      heard();
      const f = parseFrame(typeof data === "string" ? data : String(data));
      if (!f) return;
      switch (f.type) {
        case "hello": {
          gotHello = true;
          catchingUp = true;
          replayedCount = 0;
          overflowEmitted = f.missed_overflow === true;
          if (f.protocol < 2) {
            this.toState("server_too_old", `Server ${this.state.host} speaks chat protocol ${f.protocol}`);
            return;
          }
          const c = compat({ protocol: f.protocol, min_protocol: f.min_protocol });
          if (!c.ok) {
            this.toState(
              c.reason,
              c.reason === "client_too_old"
                ? `Server ${this.state.host} requires protocol ${c.need}`
                : `Server ${this.state.host} speaks chat protocol ${f.protocol}`,
            );
            return;
          }
          // It never got as far as this before, or the server's highest id is
          // below our saved cursor (e.g. server reset/restored). Reset the
          // cursor so subsequent messages are not silently dropped.
          const reset = this.last !== null && f.last < this.last;
          const gap = this.last === null || reset;
          if (this.last === null || f.missed_overflow || reset) this.last = f.last;
          this.attempt = 0;
          this.dropped = false;
          this.fastFactsReady = true;
          const hasSyncHello = typeof f.boot_id === "string" && f.topic_seqs !== undefined;
          // Emit sync_hello BEFORE transitioning status to "connected" so the
          // hub can compare cached views' `seen` counters against `topic_seqs`
          // before `setConnected(true)` decides which views need fetching.
          if (hasSyncHello) {
            this.emit({
              type: "sync_hello",
              bootId: f.boot_id!,
              seq: f.seq ?? 0,
              topicSeqs: f.topic_seqs!,
              missedOverflow: f.missed_overflow === true,
              resumed,
              gap,
              last: f.last,
            });
          }
          this.set({
            status: "connected",
            principal: f.principal,
            capabilities: f.capabilities,
            serverVersion: f.server_version || this.state.serverVersion,
            serverProtocol: f.protocol,
            minProtocol: f.min_protocol || this.state.minProtocol,
            detail: undefined,
            nextTryAt: null,
          });
          this.onHello(ws);
          if ((resumed || reset) && !hasSyncHello) {
            this.emit(reset ? { type: "resync", gap: true, messageAt: f.last } : gap ? { type: "resync", gap } : { type: "resync" });
          }
          if (f.notifications) {
            if (this.notif === null) this.notif = f.notifications.last;
            this.emit({ type: "notifications_sync", cursor: f.notifications });
          }
          return;
        }
        case "ready":
          catchingUp = false;
          this.last = Math.max(this.last ?? 0, f.last);
          return;
        case "message":
          // Ids are global and the server sends them in order: an id at or
          // below the cursor is a duplicate or a stale reordering.
          if (this.last !== null && f.message.id <= this.last) return;
          this.last = f.message.id;
          if (catchingUp) {
            replayedCount++;
            if (replayedCount > MAX_MISSED_MESSAGES && !overflowEmitted) {
              overflowEmitted = true;
              this.emit({ type: "resync", gap: true });
            }
          }
          this.emit(f);
          return;
        case "notification":
          this.notif = Math.max(this.notif ?? 0, f.notification.id);
          this.emit(f);
          return;
        default:
          if (!this.onFrame(ws, epoch, f)) this.emit(f as BridgeEvent);
      }
    });
    ws.on("error", () => {});
    ws.on("close", (code) => {
      if (fastPath && !gotHello && epoch === this.epoch && this.ws === ws && !this.stopped && code !== REVOKED) {
        this.clearBeat();
        this.onSocketEnd();
        this.ws = null;
        this.fastFactsReady = false;
        void this.fullHandshake(epoch);
        return;
      }
      this.lost(ws, epoch, code);
    });
  }

  /** `ws` closed (or was found dead): reconnect, unless it was revoked. */
  protected lost(ws: LinkSocket, epoch: number, code: number) {
    if (epoch !== this.epoch || this.ws !== ws) return;
    this.clearBeat();
    this.onSocketEnd();
    this.ws = null;
    if (code === REVOKED) return this.toState("unauthorized", "The server revoked this session");
    if (this.stopped) return;
    this.dropped = true;
    if (code === RESYNC) {
      this.attempt = 0;
      this.set({ status: "reconnecting" });
      void this.connect(epoch);
      return;
    }
    this.set({ status: "reconnecting" });
    this.schedule(epoch);
  }

  // ---- the chat API ------------------------------------------------------

  async listChats(signal?: AbortSignal, archived = false): Promise<Result<Chat[]>> {
    const r = await this.request<{ chats: Chat[] }>("GET", archived ? "/api/chats?archived=true" : "/api/chats", undefined, signal);
    return r.ok ? { ok: true, value: Array.isArray(r.value?.chats) ? r.value.chats : [] } : r;
  }

  /** `GET /api/chats` with `q`/`kind`/`parent_chat_id`/`archived`/`cursor`/`limit`: one page by last activity. */
  async pageChats(q: ChatQuery, signal?: AbortSignal): Promise<Result<ChatPage>> {
    const at = query([
      ["q", q.q?.trim() || undefined],
      ["kind", q.kind],
      ["parent_chat_id", q.parent_chat_id],
      ["archived", q.archived ? "true" : undefined],
      ["cursor", q.cursor || undefined],
      ["limit", q.limit ?? 50],
    ]);
    const r = await this.request<{ chats?: unknown; next?: unknown }>("GET", `/api/chats${at}`, undefined, signal);
    if (!r.ok) return r;
    const chats = Array.isArray(r.value?.chats) ? (r.value.chats as Chat[]) : [];
    return { ok: true, value: { chats, next: typeof r.value?.next === "string" ? r.value.next : null } };
  }

  /** `GET /api/search`: tasks, docs, blobs and bots by name and title. */
  searchResources(q: SearchQuery, signal?: AbortSignal) {
    const at = query([
      ["q", q.q],
      ["kinds", q.kinds?.length ? q.kinds.join(",") : undefined],
      ["scope", q.scope || undefined],
      ["limit", q.limit],
      ["cursor", q.cursor || undefined],
    ]);
    return this.request<SearchResponse>("GET", `/api/search${at}`, undefined, signal);
  }

  pairChat(bot: string) {
    return this.request<Chat>("POST", "/api/chats/pair", { with: bot });
  }

  async listBots(signal?: AbortSignal): Promise<Result<BotSummary[]>> {
    const r = await this.request<unknown>("GET", "/api/bots", undefined, signal);
    return r.ok ? { ok: true, value: botsFrom(r.value) } : r;
  }

  async listMessages(chatId: number, q: { after?: number; before?: number; limit?: number }, signal?: AbortSignal): Promise<Result<ChatMessage[]>> {
    const at = query([["after", q.after], ["before", q.before], ["limit", q.limit ?? 100]]);
    const r = await this.request<{ messages: ChatMessage[] }>("GET", `/api/chats/${chatId}/messages${at}`, undefined, signal);
    return r.ok ? { ok: true, value: Array.isArray(r.value?.messages) ? r.value.messages : [] } : r;
  }

  findMessages(chatId: number, q: { q: string; before?: number }): Promise<Result<ChatFound>> {
    return this.request<ChatFound>("GET", `/api/chats/${chatId}/find${query([["q", q.q], ["before", q.before]])}`);
  }

  sendMessage(m: { chatId: number; text: string; refs?: string[]; attachments: Attachment[]; idempotencyKey: string; replyTo?: number }) {
    return this.retried<ChatMessage>("POST", `/api/chats/${m.chatId}/messages`, {
      text: m.text,
      ...(m.refs?.length ? { refs: m.refs } : {}),
      attachments: m.attachments,
      idempotency_key: m.idempotencyKey,
      ...(m.replyTo ? { reply_to: m.replyTo } : {}),
      client: this.deps.client,
      ...(this.deps.clientVersion ? { client_version: this.deps.clientVersion } : {}),
    });
  }

  startThread(m: { chatId: number; text: string; refs?: string[]; attachments: Attachment[]; idempotencyKey: string; replyTo?: number; title?: string }) {
    return this.retried<ThreadStartResult>("POST", `/api/chats/${m.chatId}/threads`, {
      text: m.text,
      ...(m.refs?.length ? { refs: m.refs } : {}),
      attachments: m.attachments,
      idempotency_key: m.idempotencyKey,
      ...(m.replyTo ? { reply_to: m.replyTo } : {}),
      ...(m.title ? { title: m.title } : {}),
      client: this.deps.client,
      ...(this.deps.clientVersion ? { client_version: this.deps.clientVersion } : {}),
    });
  }

  editMessage(chatId: number, msgId: number, body: MessageEditBody) {
    return this.request<ChatMessage>("PATCH", `/api/chats/${chatId}/messages/${msgId}`, body);
  }

  openThread(chatId: number, msgId: number) {
    return this.request<Chat>("POST", `/api/chats/${chatId}/messages/${msgId}/thread`, {});
  }

  pressButton(chatId: number, msgId: number, data: string, idempotencyKey: string) {
    return this.retried<ChatMessage>("POST", `/api/chats/${chatId}/messages/${msgId}/press`, {
      data,
      client: this.deps.client,
      // A press refuses unknown fields on servers before the capability.
      ...(this.deps.clientVersion && this.state.capabilities.includes(CAP.clientVersion)
        ? { client_version: this.deps.clientVersion }
        : {}),
      idempotency_key: idempotencyKey,
    });
  }

  updateChat(chatId: number, body: ChatEditBody) {
    return this.request<Chat>("PATCH", `/api/chats/${chatId}`, body);
  }

  async markRead(chatId: number, seq: number): Promise<Result<null>> {
    const r = await this.request<unknown>("POST", `/api/chats/${chatId}/read`, { seq });
    return r.ok ? { ok: true, value: null } : r;
  }

  /** Typed refs resolved in one batch (`GET /api/refs?ids=`), their links
   * dropped: what chips and cards show. */
  async resolveRefs(refs: string[], signal?: AbortSignal): Promise<Result<ResolvedRef[]>> {
    const ids = refs.map(encodeURIComponent).join(",");
    const r = await this.request<unknown>("GET", `/api/refs?ids=${ids}`, undefined, signal);
    return r.ok ? { ok: true, value: resolvedFrom(r.value) } : r;
  }

  // ---- what opens over a chat: tasks, runs, docs and files -----------------

  async listNodes(signal?: AbortSignal): Promise<Result<NodeSummary[]>> {
    const r = await this.request<unknown>("GET", "/api/nodes", undefined, signal);
    return r.ok ? { ok: true, value: nodesFrom(r.value) } : r;
  }

  /**
   * `GET /api/tasks?fields=list`, filtered by the server: `state: "active"`
   * is the server's default (every task but done), any other state or none
   * adds `all=1`; `owner`, `label`, `node` and `repo` pass through. The data
   * hub filters the rows again, so a server that ignores one stays correct.
   */
  async listTasks(q?: TasksListQuery, signal?: AbortSignal): Promise<Result<TaskSummary[]>> {
    const state = q?.state && q.state !== "active" ? q.state : undefined;
    const at = query([
      ["fields", "list"],
      ["all", q?.state === "active" ? undefined : 1],
      ["state", state],
      ["owner", q?.owner || undefined],
      ["label", q?.label || undefined],
      ["node", q?.node || undefined],
      ["repo", q?.repo || undefined],
    ]);
    const r = await this.request<{ tasks?: unknown } | unknown[]>("GET", `/api/tasks${at}`, undefined, signal);
    if (!r.ok) return r;
    const raw = Array.isArray(r.value) ? r.value : Array.isArray(r.value?.tasks) ? r.value.tasks : [];
    const list = raw as TaskSummary[];
    return { ok: true, value: state ? list.filter((t) => t.state === state) : list };
  }

  /** `GET /api/runtimes`: the runtimes of `node`, else of the server's default node. */
  async getRuntimes(q: { node?: string } = {}, signal?: AbortSignal): Promise<Result<RuntimesView>> {
    const r = await this.request<unknown>("GET", `/api/runtimes${query([["node", q.node || undefined]])}`, undefined, signal);
    return r.ok ? { ok: true, value: runtimesFrom(r.value) } : r;
  }

  /** Escalations and cards in a window (the server's default is 7 days). */
  async listAsks(q?: AsksQuery, signal?: AbortSignal): Promise<Result<Ask[]>> {
    const at = query([["since", q?.since || undefined], ["unrated", q?.unrated ? 1 : undefined], ["bot", q?.bot || undefined], ["label", q?.label || undefined]]);
    const r = await this.request<unknown>("GET", `/api/asks${at}`, undefined, signal);
    return r.ok ? { ok: true, value: Array.isArray(r.value) ? (r.value as Ask[]) : [] } : r;
  }

  /** The latest entries in a goal's trajectory, newest first. */
  async goalProgress(name: string, signal: AbortSignal): Promise<Result<GoalEvent[]>> {
    const r = await this.request<GoalEvent[]>("GET", `/api/goals/${encodeURIComponent(name)}/events?trajectory=1&limit=10`, undefined, signal);
    return r.ok ? { ok: true, value: Array.isArray(r.value) ? r.value.reverse() : [] } : r;
  }

  /** `GET /api/goals`: goals with their bots and budget (`?state=`, `?bot=`, `?label=`). */
  async listGoals(q?: GoalsQuery, signal?: AbortSignal): Promise<Result<Goal[]>> {
    const r = await this.request<unknown>("GET", `/api/goals${query([["state", q?.state || undefined], ["bot", q?.bot || undefined], ["label", q?.label || undefined]])}`, undefined, signal);
    return r.ok ? { ok: true, value: Array.isArray(r.value) ? (r.value as Goal[]) : [] } : r;
  }

  /** `GET /api/routines`: every routine (`?owner=`, `?label=`); the hub keeps a summary of each. */
  async listRoutines(q?: RoutinesQuery, signal?: AbortSignal): Promise<Result<unknown[]>> {
    const r = await this.request<unknown>("GET", `/api/routines${query([["owner", q?.owner || undefined], ["label", q?.label || undefined]])}`, undefined, signal);
    return r.ok ? { ok: true, value: Array.isArray(r.value) ? r.value : [] } : r;
  }

  /** `GET /api/routines/:id/tasks`: a routine's recent firings (newest first). */
  async listRoutineTasks(routineId: number, signal?: AbortSignal): Promise<Result<unknown[]>> {
    const r = await this.request<unknown>("GET", `/api/routines/${routineId}/tasks`, undefined, signal);
    return r.ok ? { ok: true, value: Array.isArray(r.value) ? r.value : [] } : r;
  }

  async listTunnels(signal?: AbortSignal): Promise<Result<Tunnel[]>> {
    const r = await this.request<unknown>("GET", "/api/tunnels", undefined, signal);
    return r.ok ? { ok: true, value: Array.isArray(r.value) ? (r.value as Tunnel[]) : [] } : r;
  }

  getStats(metric: "cost" | "history" | "attention" | "flow", q?: StatsQuery, signal?: AbortSignal): Promise<Result<StatsData>> {
    const at = query([
      ["since", q?.since || undefined],
      ["until", q?.until || undefined],
      ["breakdown", q?.breakdown || undefined],
      ["step_days", q?.stepDays],
      ["tz", q?.tz || undefined],
      ["bot", q?.bot || undefined],
      ["heatmap_days", q?.heatmapDays],
    ]);
    return this.request<StatsData>("GET", `/api/stats/${metric}${at}`, undefined, signal);
  }

  /** `GET /api/services`: every service with its status (`?owner=`, `?label=`). */
  async listServices(q?: ServicesQuery, signal?: AbortSignal): Promise<Result<Service[]>> {
    const r = await this.request<unknown>("GET", `/api/services${query([["owner", q?.owner || undefined], ["label", q?.label || undefined]])}`, undefined, signal);
    if (!r.ok) return r;
    return { ok: true, value: Array.isArray(r.value) ? (r.value as Service[]) : [] };
  }

  /** `GET /api/services/<name>/logs`: the last `lines` lines of its log, read on its node. */
  async getServiceLog(name: string, lines?: number, signal?: AbortSignal): Promise<Result<ServiceLog>> {
    const r = await this.request<unknown>("GET", `/api/services/${encodeURIComponent(name)}/logs${query([["lines", lines]])}`, undefined, signal);
    if (!r.ok) return r;
    const v = (typeof r.value === "object" && r.value !== null ? r.value : {}) as Record<string, unknown>;
    // The reply also embeds the service declaration (with its env): only the text is kept.
    return {
      ok: true,
      value: {
        text: typeof v.text === "string" ? v.text : null,
        unavailable: typeof v.text === "string" ? null : typeof v.unavailable === "string" ? v.unavailable : typeof v.error === "string" ? v.error : null,
      },
    };
  }

  /** `GET /api/node/metrics`: a node's samples over a range (`?node=`, `?range=`). */
  getNodeMetrics(q?: NodeMetricsQuery, signal?: AbortSignal): Promise<Result<NodeSeries>> {
    return this.request<NodeSeries>("GET", `/api/node/metrics${query([["range", q?.range ?? "1h"], ["node", q?.node || undefined]])}`, undefined, signal);
  }

  /** Docs under `prefix` (`GET /api/docs?prefix=`): path, size, version, updated_at. */
  async listDocs(prefix: string, signal?: AbortSignal): Promise<Result<DocEntry[]>> {
    const r = await this.request<unknown>("GET", `/api/docs${query([["prefix", prefix]])}`, undefined, signal);
    if (!r.ok) return r;
    const raw = (Array.isArray(r.value) ? r.value : []) as (Partial<DocEntry> | null)[];
    return { ok: true, value: raw.filter((d): d is DocEntry => typeof d?.path === "string" && typeof d.version === "string") };
  }

  getDoc(path: string, version?: string, signal?: AbortSignal) {
    return this.request<DocBody>("GET", `/api/docs/file${query([["path", path], ["version", version || undefined]])}`, undefined, signal);
  }

  async getDocLog(path: string, signal?: AbortSignal): Promise<Result<DocVersion[]>> {
    const r = await this.request<unknown>("GET", `/api/docs/log${query([["path", path]])}`, undefined, signal);
    return r.ok ? { ok: true, value: Array.isArray(r.value) ? (r.value as DocVersion[]) : [] } : r;
  }

  docComment(write: DocCommentWrite): Promise<Result<DocCommentResult>> {
    const url = "/api/docs/comments";
    switch (write.op) {
      case "ask":
        return this.request("POST", `/api/bots/${encodeURIComponent(write.bot)}/wakes`, {
          now: true, note: write.note, client: this.deps.client, client_version: this.deps.clientVersion || undefined,
        });
      case "add":
        return this.request("POST", url, {
          path: write.path, version: write.version, body: write.body,
          kind: write.anchor ? "line" : "general", anchor: write.anchor ?? {},
        });
      case "delete":
        return this.request("DELETE", `${url}/${write.id}`, { reply: write.reply });
      default:
        return this.request("POST", `${url}/${write.id}/${write.op}`, write.op === "reply" ? { body: write.body } : {});
    }
  }

  async getDocComments(path: string, version?: string, signal?: AbortSignal): Promise<Result<import("@axe-os/api-types").DocCommentList>> {
    const p = query([["path", path], ["state", "all"], ["version", version || undefined]]);
    const r = await this.request<unknown>("GET", `/api/docs/comments${p}`, undefined, signal);
    if (!r.ok) return r;
    const v = r.value as { comments?: unknown; version?: unknown } | unknown[];
    if (Array.isArray(v)) {
      return { ok: true, value: { comments: v as import("@axe-os/api-types").DocComment[], version } };
    }
    const comments = Array.isArray(v?.comments) ? (v.comments as import("@axe-os/api-types").DocComment[]) : [];
    return { ok: true, value: { comments, version: typeof v?.version === "string" ? v.version : version } };
  }

  async getBlobMeta(sha256: string, signal?: AbortSignal): Promise<Result<BlobMeta>> {
    const sha = sha256.toLowerCase();
    const refRes = await this.resolveRefs([`blob:${sha}`], signal);
    const meta: BlobMeta = { sha256: sha };
    const ref = refRes.ok ? refRes.value[0] : undefined;
    if (ref) {
      if (typeof ref.name === "string") meta.name = ref.name;
      if (typeof ref.content_type === "string") meta.content_type = ref.content_type;
      if (typeof ref.size === "number") meta.size = ref.size;
    }
    if (!meta.content_type || meta.size === undefined) {
      try {
        const head = await this.raw("HEAD", `/api/blobs/${sha}`, undefined, undefined, signal);
        if (head.ok) {
          const ct = head.headers?.get("content-type");
          const cl = head.headers?.get("content-length");
          if (ct && !meta.content_type) meta.content_type = ct;
          if (cl && meta.size === undefined) {
            const parsed = Number(cl);
            if (Number.isFinite(parsed) && parsed >= 0) meta.size = parsed;
          }
        } else if (!ref?.found) {
          return fail(head.status, head.status === 404 ? `Blob ${sha.slice(0, 12)} not found` : `HTTP ${head.status}`);
        }
      } catch {
        if (!refRes.ok) return refRes;
      }
    }
    return { ok: true, value: meta };
  }

  getTask(taskId: number, signal?: AbortSignal) {
    return this.request<Task>("GET", `/api/tasks/${taskId}`, undefined, signal);
  }

  async getTaskEvents(taskId: number, signal?: AbortSignal): Promise<Result<TaskEvent[]>> {
    const r = await this.request<unknown>("GET", `/api/tasks/${taskId}/events`, undefined, signal);
    return r.ok ? { ok: true, value: Array.isArray(r.value) ? (r.value as TaskEvent[]) : [] } : r;
  }

  async listTaskRuns(taskId: number, signal?: AbortSignal): Promise<Result<TaskRun[]>> {
    const r = await this.request<unknown>("GET", `/api/runs?task=${taskId}&limit=200`, undefined, signal);
    return r.ok ? { ok: true, value: Array.isArray(r.value) ? (r.value as TaskRun[]) : [] } : r;
  }

  /** Task runs, newest first. */
  async listRuns(q?: RunsQuery, signal?: AbortSignal): Promise<Result<TaskRun[]>> {
    const r = await this.request<unknown>("GET", `/api/runs${runsQuery(q)}`, undefined, signal);
    return r.ok ? { ok: true, value: Array.isArray(r.value) ? (r.value as TaskRun[]) : [] } : r;
  }

  /** Bot runs, newest first. */
  async listBotRuns(q?: RunsQuery, signal?: AbortSignal): Promise<Result<BotRun[]>> {
    const r = await this.request<unknown>("GET", `/api/bot-runs${runsQuery(q)}`, undefined, signal);
    return r.ok ? { ok: true, value: Array.isArray(r.value) ? (r.value as BotRun[]) : [] } : r;
  }

  getRunLog(
    run: RunKey,
    q?: RunLogQuery,
    signal?: AbortSignal,
  ): Promise<Result<RunLogReply>> {
    const at = query([["after", q?.after], ["before", q?.before], ["generation", q?.generation || undefined]]);
    return this.request<RunLogReply>(
      "GET",
      `${runPath(run)}/log${at}`,
      undefined,
      signal,
    );
  }

  getRunMeta(run: RunKey, signal?: AbortSignal): Promise<Result<RunMeta>> {
    return this.request<RunMeta>("GET", `${runPath(run)}/meta`, undefined, signal);
  }

  /** Stops the live run of each bot in this chat's own context (`axe_chat:<id>`), never its runs elsewhere. */
  async stopRun(chatId: number): Promise<Result<{ stopped: boolean }>> {
    const chat = await this.request<Chat>("GET", `/api/chats/${chatId}`);
    if (!chat.ok) return chat;
    const bots = chat.value.members.map((m) => m.principal).filter((p) => p.startsWith("bot:"));
    const all = await Promise.all(
      bots.map((p) => this.request<unknown>("POST", `/api/bots/${encodeURIComponent(p.slice("bot:".length))}/stop`, { context: `axe_chat:${chatId}` })),
    );
    // Not a failure: the bot has no run here now, or never had one.
    const failed = all.find((r) => !r.ok && !/ has no (live run|context)\b/.test(r.error));
    if (failed && !failed.ok) return failed;
    return { ok: true, value: { stopped: all.some((r) => r.ok) } };
  }

  /** A signed link path to a blob (`/b/<sha>?exp=..&sig=..`, valid
   * [`BLOB_LINK_TTL`] seconds) from the server's own signer
   * (`POST /api/blobs/<sha>/link`, the same signature `axe blob add --link`
   * and a message's blob links carry): what a `blob:` ref chip opens. */
  async blobLink(sha256: string): Promise<Result<string>> {
    const r = await this.request<{ path?: unknown }>("POST", `/api/blobs/${sha256}/link`, { ttl: BLOB_LINK_TTL });
    if (!r.ok) return r;
    const path = r.value?.path;
    return typeof path === "string" && path.startsWith(`/b/${sha256}?`) ? { ok: true, value: path } : fail(502, "the server sent no blob link");
  }

  // ---- bots, nodes, runtimes and routing: one of each, and the writes -------

  /** One bot with its channels. */
  async getBot(name: string, signal?: AbortSignal): Promise<Result<BotView>> {
    const path = `/api/bots/${encodeURIComponent(name)}`;
    const [bot, channels] = await Promise.all([
      this.request<BotDetail>("GET", path, undefined, signal),
      this.request<{ channels?: unknown }>("GET", `${path}/channels`, undefined, signal),
    ]);
    if (!bot.ok) return bot;
    if (!channels.ok) return channels;
    return { ok: true, value: { bot: bot.value, channels: Array.isArray(channels.value?.channels) ? (channels.value.channels as BotChannel[]) : [] } };
  }

  getNode(name: string, signal?: AbortSignal) {
    return this.request<NodeDetail>("GET", `/api/nodes/${encodeURIComponent(name)}`, undefined, signal);
  }

  /** The end of a connected node's own log. */
  getNodeLogs(name: string, lines?: number, signal?: AbortSignal) {
    return this.request<NodeLogs>("GET", `/api/nodes/${encodeURIComponent(name)}/logs${query([["lines", lines]])}`, undefined, signal);
  }

  /** The selection rules in the order they win. */
  async listRules(signal?: AbortSignal): Promise<Result<Rule[]>> {
    const r = await this.request<unknown>("GET", "/api/rules", undefined, signal);
    return r.ok ? { ok: true, value: Array.isArray(r.value) ? (r.value as Rule[]) : [] } : r;
  }

  /** Sends one management write, once: never tried again by itself. What the server is too old for is refused here (501). */
  async manage<A extends ManageAction>(a: A): Promise<Result<ManageResult<A["type"]>>> {
    if (!canSend(a, this.state.serverProtocol)) return fail(501, TOO_OLD);
    const { method, path, body } = manageRequest(a, this.product);
    const r = await this.request<ManageResult<A["type"]>>(method, path, body);
    return !r.ok && noRoute(r) ? fail(501, TOO_OLD) : r;
  }

  /** Creates a bot on `bot.node`, else where the server places it. */
  async createBot(bot: NewBot): Promise<Result<BotSummary>> {
    const body = { bot: { name: bot.name, agent: bot.agent, ...(bot.identity.trim() ? { identity: bot.identity.trim() } : {}) }, ...(bot.node ? { node: bot.node } : {}) };
    const r = await this.request<unknown>("POST", "/api/bots", body);
    if (!r.ok) return r;
    const [made] = botsFrom([r.value]);
    return made ? { ok: true, value: made } : fail(502, "the server sent a malformed bot");
  }

  /** Renames a bot; its chats, tasks and notes stay. */
  async renameBot(bot: string, to: string): Promise<Result<BotSummary>> {
    const r = await this.request<{ bot?: unknown }>("POST", `/api/bots/${encodeURIComponent(bot)}/rename`, { to, why: `renamed in ${this.product}` });
    if (!r.ok) return r;
    const [made] = botsFrom([r.value?.bot]);
    return made ? { ok: true, value: made } : fail(502, "the server sent a malformed bot");
  }

  /** Node `name`'s models (only what it supports) and the one it uses. */
  async nodeStt(name: string, signal?: AbortSignal): Promise<Result<SttView>> {
    const r = await this.request<{ stt?: unknown }>("GET", `/api/nodes/${encodeURIComponent(name)}`, undefined, signal);
    if (!r.ok) return r;
    const v = sttFrom(r.value?.stt);
    return v ? { ok: true, value: v } : fail(502, "the server sent no speech models for that node (an older server)");
  }

  /** Sets node `name`'s model (`null`: the default); the node downloads it if missing. */
  async setNodeStt(name: string, model: string | null): Promise<Result<SttView>> {
    const r = await this.request<{ stt?: unknown }>("PATCH", `/api/nodes/${encodeURIComponent(name)}/stt`, { model });
    if (!r.ok) return r;
    const v = sttFrom(r.value?.stt);
    return v ? { ok: true, value: v } : fail(502, "the server sent a malformed reply");
  }

  /** Starts (`install`) or stops (`cancel`) a download on node `name`. */
  async nodeSttAction(name: string, action: "install" | "cancel", model: string): Promise<Result<null>> {
    const r = await this.request<unknown>("POST", `/api/nodes/${encodeURIComponent(name)}/stt/${action}`, { model });
    return r.ok ? { ok: true, value: null } : r;
  }

  /** Removes a model node `name` has cached (not its active one). */
  async removeNodeStt(name: string, model: string): Promise<Result<null>> {
    const r = await this.request<unknown>("DELETE", `/api/nodes/${encodeURIComponent(name)}/stt/${encodeURIComponent(model)}`);
    return r.ok ? { ok: true, value: null } : r;
  }

  /** Adds a runtime of `harness` on `node` (else the only one); answers its name. */
  async addRuntime(harness: string, node?: string): Promise<Result<{ runtime: string }>> {
    const r = await this.request<{ runtime?: unknown }>("POST", `/api/runtimes${onNode(node)}`, { harness });
    if (!r.ok) return r;
    return typeof r.value?.runtime === "string" ? { ok: true, value: { runtime: r.value.runtime } } : fail(502, "the server named no runtime");
  }

  /** Has the node install a harness's (or a runtime's) CLI, in the background. */
  async installRuntime(target: string, node?: string): Promise<Result<null>> {
    const r = await this.request<unknown>("POST", `/api/runtimes/${encodeURIComponent(target)}/install${onNode(node)}`, {});
    return r.ok ? { ok: true, value: null } : r;
  }

  /** Starts a web login: a device sign-in and/or the node-signed sealed form. */
  async loginRuntime(name: string, how: { method: string; provider?: string }, node?: string): Promise<Result<WebLogin>> {
    const body = { method: how.method, ...(how.provider ? { provider: how.provider } : {}), via: "web" };
    const r = await this.request<unknown>("POST", `/api/runtimes/${encodeURIComponent(name)}/login${onNode(node)}`, body);
    if (!r.ok) return r;
    const l = webLoginFrom(r.value);
    return l ? { ok: true, value: l } : fail(502, "the server sent a malformed login");
  }

  /** Sends a sealed reply (sealed in the renderer; the server relays it to the node). */
  async submitForm(form: string, sealed: string): Promise<Result<FormSubmitted>> {
    const r = await this.request<{ state?: unknown; error?: unknown }>("POST", `/api/forms/${form}/submit`, { sealed });
    if (!r.ok) return r;
    return { ok: true, value: { state: typeof r.value?.state === "string" ? r.value.state : "", error: typeof r.value?.error === "string" ? r.value.error : null } };
  }

  /** A form's state; `null` once the server no longer holds it (finished over an hour ago). */
  async getForm(form: string, signal?: AbortSignal): Promise<Result<FormState>> {
    const r = await this.request<{ state?: unknown; error?: unknown }>("GET", `/api/forms/${form}`, undefined, signal);
    if (!r.ok) return r.status === 404 ? { ok: true, value: null } : r;
    return { ok: true, value: { state: typeof r.value?.state === "string" ? r.value.state : "", error: typeof r.value?.error === "string" ? r.value.error : null } };
  }

  // Every answer about the pins is the whole list. A server without one answers 404.
  listPins(signal?: AbortSignal) {
    return this.request<PinList>("GET", "/api/pins", undefined, signal);
  }

  addPin(body: PinAddBody) {
    return this.request<PinList>("POST", "/api/pins", body);
  }

  setPin(item: string, body: PinSetBody) {
    return this.request<PinList>("PATCH", `/api/pins/${encodeURIComponent(item)}`, body);
  }

  removePin(item: string) {
    return this.request<PinList>("DELETE", `/api/pins/${encodeURIComponent(item)}`);
  }

  /** The owner's Inbox (`GET /api/inbox`). A server without one answers 404. */
  listInbox(opts?: { before?: number; archived?: boolean }, signal?: AbortSignal) {
    const qs = query([
      ["before", opts?.before],
      ["archived", opts?.archived ? "1" : undefined],
    ]);
    return this.request<InboxList>("GET", `/api/inbox${qs}`, undefined, signal);
  }

  /** One page of older events for an Inbox group (`GET /api/inbox/events`). */
  listInboxEvents(group: string, opts?: { before?: number; archived?: boolean }, signal?: AbortSignal) {
    const qs = query([
      ["group", group],
      ["before", opts?.before],
      ["archived", opts?.archived ? "1" : undefined],
    ]);
    return this.request<InboxEvents>("GET", `/api/inbox/events${qs}`, undefined, signal);
  }

  /** Marks one Inbox group, or all, read up to an event (`POST /api/inbox/read`). */
  readInbox(body: InboxReadBody) {
    return this.request<InboxReadResult>("POST", "/api/inbox/read", body);
  }

  /** Archives one Inbox group up to an event (`POST /api/inbox/archive`). */
  archiveInbox(body: InboxArchiveBody) {
    return this.request<InboxArchived>("POST", "/api/inbox/archive", body);
  }

  /** Brings an archived Inbox group back, or undoes an archive (`POST /api/inbox/unarchive`). */
  unarchiveInbox(body: InboxArchived) {
    return this.request<InboxUnarchiveResult>("POST", "/api/inbox/unarchive", body);
  }

  /** Marks one Inbox group unread (`POST /api/inbox/unread`). */
  unreadInbox(body: InboxUnreadBody) {
    return this.request<InboxUnreadResult>("POST", "/api/inbox/unread", body);
  }

  /** The Desktops connected now that let others drive them. */
  async listDesktops(signal?: AbortSignal): Promise<Result<DesktopClient[]>> {
    const r = await this.request<{ clients?: unknown }>("GET", "/api/rc/clients", undefined, signal);
    if (!r.ok) return r;
    const all = Array.isArray(r.value?.clients) ? (r.value.clients as Partial<DesktopClient & { enabled: boolean }>[]) : [];
    return { ok: true, value: all.flatMap((c) => (c?.enabled === true && c.client_id && c.name ? [{ client_id: c.client_id, name: c.name }] : [])) };
  }

  /** Opens a reference on a connected Desktop, as a click there would. */
  openOnDesktop(clientId: string, target: string): Promise<Result<unknown>> {
    return this.request("POST", `/api/rc/clients/${encodeURIComponent(clientId)}/actions/ui.preview`, { args: { target } });
  }
}
