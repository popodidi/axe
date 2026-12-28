/**
 * ClientBridge: everything Desktop says to one axe server, from Main.
 *
 * It knows only `{serverUrl, bearerToken?}` and never whether the server is
 * local or remote (it imports nothing from `main/server` or `main/node`;
 * eslint and `client-boundary.test.ts` hold that). Every HTTP request and
 * the WebSocket upgrade carry `x-axe-protocol`. A connect is a handshake:
 * `GET /healthz` (offline vs alive), `GET /api/version` (protocol overlap and
 * capabilities), then the single user-scoped chat socket `GET /api/chat/ws`,
 * which opens with `hello`. A drop reconnects with backoff and `after=` the
 * newest message id seen, so no message is lost or repeated. A socket can
 * also die without a close (a laptop sleep, a network change: half-open),
 * so the bridge pings every [`HEARTBEAT_MS`] and drops a socket that has
 * sent nothing (no frame, ping or pong) for [`DEAD_MS`]; `wake()` (resume,
 * unlock, window focus) probes it at once with a [`WAKE_MS`] deadline, or
 * reconnects now when it is waiting out a backoff. A `4000` close
 * (the client fell behind) reconnects at once and tells the renderer to
 * refetch; `4004` (credential revoked) stops. A new config (a profile switch)
 * bumps the epoch: anything the old socket or old requests still deliver is
 * dropped. The bearer token stays here: the renderer reaches blobs through
 * `blob()` (the `axe-blob:` protocol handler) and everything else through
 * the result envelopes below.
 */
import type { IncomingMessage } from "node:http";
import {
  botsFrom,
  nodesFrom,
  resolvedFrom,
  runtimesFrom,
  webLoginFrom,
  type Attachment,
  type BotSummary,
  type Chat,
  type ChatMessage,
  type ChatPage,
  type ChatQuery,
  type FormState,
  type FormSubmitted,
  type NewBot,
  type NodeSummary,
  type ResolvedRef,
  type RuntimesView,
  type ServerVersion,
  type WebLogin,
  type AxeNotification,
  type NotificationSink,
  type Subscription,
} from "../../shared/api-types";
import { parseFrame, type BridgeEvent } from "../../shared/frames";
import { canonicalOrigin, parseControlPlaneSetCookie, type ControlPlaneSessionCookie } from "../../shared/browser";
import { MAX_BLOB_TEXT, type DocCommentWrite, type DocCommentResult, type ConnState, type MessageEditBody, type PlacementOf, type Result } from "../../shared/ipc";
import { CAP, CLIENT, DESKTOP_PROTOCOL, PROTOCOL_HEADER, maxBlobBytes } from "../../shared/protocol";
import { rangeOf, refusal, type AppGate } from "../../shared/desktop-compat";
import type { RcRequest, RcResult, RcWatchEvent, RcWatchRequest } from "../../shared/rc";
import { sttFrom, type SttView } from "../../shared/stt";
import { withLocalNetworkHint } from "../local-network";
import { NO_KEY, networkReason } from "./probe";

export type BridgeConfig = { serverUrl: string; bearerToken?: string };

/** The part of a `ws` WebSocket the bridge uses (a fake in tests). */
export type WsLike = {
  on(ev: "open", cb: () => void): void;
  on(ev: "message", cb: (data: unknown, binary?: boolean) => void): void;
  on(ev: "close", cb: (code: number, reason: unknown) => void): void;
  on(ev: "error", cb: (err: unknown) => void): void;
  on(ev: "ping" | "pong", cb: () => void): void;
  /** The server answered with something else than a WebSocket. */
  on(ev: "unexpected-response", cb: (req: { destroy(): void }, res: IncomingMessage) => void): void;
  close(code?: number): void;
  /** A WebSocket ping (the server answers with a pong). */
  ping?(): void;
  /** Drops the connection at once, with no closing handshake. */
  terminate?(): void;
  /** Sends a text frame (remote control's `rc_hello` and `rc_res`). */
  send?(data: string | Uint8Array): void;
  /** Holds the frames back, and the server with them. */
  pause?(): void;
  resume?(): void;
};

/** Desktop's remote-control side (main/rc/rc-host.ts): its `rc_hello`,
 * the answer to each relayed request, and watch stream lifecycle. */
export type RcEndpoint = {
  hello(): Record<string, unknown>;
  handle(req: RcRequest): Promise<RcResult>;
  cancel?(rid: number): void;
  runEnded?(run: number): void;
  watch?(req: RcWatchRequest, emit: (ev: RcWatchEvent) => void): Promise<void>;
  unwatch?(sid: number): void;
  reset?(): void;
};

export type Timers = {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(h: unknown): void;
};

export type BridgeDeps = {
  fetch: typeof fetch;
  openWs: (url: string, headers: Record<string, string>) => WsLike;
  timers?: Timers;
  /** Request timeout. */
  timeoutMs?: number;
  /** How often the bridge pings the chat socket. */
  heartbeatMs?: number;
  /** A socket silent this long is dead: dropped and reconnected. */
  deadMs?: number;
  /** After `wake()`, a socket silent this long is dead. */
  wakeMs?: number;
  /** This build's version, sent as `client_version` beside [`CLIENT`] so a
   * bot's wake line reads `via axe_desktop_app <version>`. */
  clientVersion?: string;
  /** Which app connects and its version: Axe connects only inside a
   * server's `desktop_compat`, Axe Edge to a stable server only on its own
   * protocol (`desktop-compat.ts`). Absent: the protocol overlap alone. */
  app?: AppGate | null;
  /** This computer's machine id, to know it among the nodes. */
  machineId?: Promise<string | null>;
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
/** How long the server has to say whether an answer counts. */
export const CLAIM_MS = 5_000;

const realTimers: Timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

/** The query that names the node a runtime route is about. */
const onNode = (node: string | undefined) => (node ? `?${new URLSearchParams({ node }).toString()}` : "");

function hostOf(url: string) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

const runPath = ({ source, runId }: import("@axe-os/data-hub").RunKey) => (source === "bot" ? `/api/bot-runs/${runId}` : `/api/runs/${runId}`);
const fail = <T>(status: number, error: string): Result<T> => ({ ok: false, status, error });

/** How long a blob link a ref chip opens stays valid: an hour, enough to
 * open and reload it, short-lived in the browser's history. */
export const BLOB_LINK_TTL = 3600;

/** The most a batch of telemetry may take, its answer with it, and the most of an answer that is read. */
const RELAY_MS = 20_000;
const RELAY_REPLY = 4096;

export class ClientBridge {
  private cfg: BridgeConfig;
  private readonly deps: Required<BridgeDeps>;
  private epoch = 0;
  private ws: WsLike | null = null;
  private timer: unknown = null;
  /** The live socket's heartbeat and deadline timers. */
  private beat: unknown = null;
  private deadline: unknown = null;
  private attempt = 0;
  private dropped = false;
  private stopped = true;
  /** The newest message id delivered: the reconnect cursor (null until
   * the first `hello` of this server). */
  private last: number | null = null;
  /** The newest notification id delivered: `after_notif=` on a reconnect,
   * so the unread ones missed meanwhile replay (null until the first
   * `hello` that names the log). */
  private notif: number | null = null;
  /** Remote control: set, the socket opens with `?rc=1` on a server with
   * capability `rc` and answers its `rc_req` frames. */
  private rc: RcEndpoint | null = null;
  /** Answers of the owner the server has not confirmed yet, by request. */
  private claims = new Map<number, (ok: boolean) => void>();
  private stateListeners = new Set<(s: ConnState) => void>();
  private eventListeners = new Set<(e: BridgeEvent) => void>();
  state: ConnState;

  constructor(cfg: BridgeConfig, deps: BridgeDeps) {
    this.cfg = cfg;
    this.deps = { timers: realTimers, timeoutMs: 15_000, heartbeatMs: HEARTBEAT_MS, deadMs: DEAD_MS, wakeMs: WAKE_MS, clientVersion: "", app: null, machineId: Promise.resolve(null), ...deps };
    this.state = this.blank("connecting");
  }

  private blank(status: ConnState["status"]): ConnState {
    return {
      status,
      host: hostOf(this.cfg.serverUrl),
      serverUrl: canonicalOrigin(this.cfg.serverUrl) ?? undefined,
      principal: "owner",
      capabilities: [],
      serverVersion: "",
      serverProtocol: 0,
      minProtocol: 0,
      maxBlobBytes: null,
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

  private set(patch: Partial<ConnState>) {
    this.state = { ...this.state, ...patch };
    for (const cb of this.stateListeners) cb(this.state);
  }

  private emit(e: BridgeEvent) {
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
  }

  /** A new server (a profile switch): nothing of the old one leaks through. */
  configure(cfg: BridgeConfig) {
    this.stop();
    this.cfg = cfg;
    this.last = null;
    this.notif = null;
    this.attempt = 0;
    this.dropped = false;
    this.state = this.blank("connecting");
    for (const cb of this.stateListeners) cb(this.state);
    return this.start();
  }

  /** A user's Retry: reconnect now. */
  retry() {
    this.clearTimer();
    this.attempt = 0;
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
      this.arm(ws, this.epoch, this.deps.wakeMs);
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

  /** Tells the server how the owner answered request `rid`, before anything
   * is done about it. false: it does not count, as the server gave the request
   * up, or does not answer: a socket that died may still look open. */
  claimRc(rid: number, answer: Record<string, unknown>): Promise<boolean> {
    const ws = this.ws;
    if (!ws) return Promise.resolve(false);
    return new Promise((resolve) => {
      const timer = this.deps.timers.setTimeout(() => this.settleClaim(rid, false), CLAIM_MS);
      this.claims.set(rid, (ok) => {
        this.deps.timers.clearTimeout(timer);
        resolve(ok);
      });
      try {
        ws.send?.(JSON.stringify({ type: "rc_claim", rid, answer }));
      } catch {
        this.settleClaim(rid, false);
      }
    });
  }

  private settleClaim(rid: number, ok: boolean) {
    const settle = this.claims.get(rid);
    this.claims.delete(rid);
    settle?.(ok);
  }

  private dropClaims() {
    for (const rid of [...this.claims.keys()]) this.settleClaim(rid, false);
  }

  /** Closes the socket (if any) and stops its heartbeat. */
  private closeWs() {
    this.clearBeat();
    this.dropClaims();
    this.rc?.reset?.();
    const ws = this.ws;
    this.ws = null;
    ws?.close(1000);
  }

  private clearBeat() {
    if (this.beat !== null) this.deps.timers.clearTimeout(this.beat);
    if (this.deadline !== null) this.deps.timers.clearTimeout(this.deadline);
    this.beat = null;
    this.deadline = null;
  }

  /** (Re)starts `ws`'s deadline: dead unless it sends something within `ms`. */
  private arm(ws: WsLike, epoch: number, ms = this.deps.deadMs) {
    if (this.deadline !== null) this.deps.timers.clearTimeout(this.deadline);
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
  private pulse(ws: WsLike, epoch: number) {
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

  private clearTimer() {
    if (this.timer !== null) this.deps.timers.clearTimeout(this.timer);
    this.timer = null;
  }

  private schedule(epoch: number) {
    if (this.stopped || epoch !== this.epoch) return;
    this.clearTimer();
    const ms = BACKOFF_MS[Math.min(this.attempt, BACKOFF_MS.length - 1)];
    this.attempt++;
    this.timer = this.deps.timers.setTimeout(() => {
      this.timer = null;
      void this.connect(epoch);
    }, ms);
  }

  private headers(json: boolean): Record<string, string> {
    const h: Record<string, string> = { [PROTOCOL_HEADER]: String(DESKTOP_PROTOCOL) };
    if (this.cfg.bearerToken) h.authorization = `Bearer ${this.cfg.bearerToken}`;
    if (json) h["content-type"] = "application/json";
    return h;
  }

  private async raw(
    method: string,
    path: string,
    body?: BodyInit,
    contentType?: string,
    externalSignal?: AbortSignal,
  ): Promise<Response> {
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

  /** Hands a batch of telemetry to the server, which passes it on. Null without a server; throws without an answer. */
  async relayTelemetry(batch: Uint8Array): Promise<{ status: number; retryAfter: string | null; body: Uint8Array } | null> {
    if (!this.serverUrl) return null;
    const limit = AbortSignal.timeout(RELAY_MS);
    const res = await this.raw("POST", "/api/telemetry", batch as BodyInit, "application/vnd.axe.telemetry", limit);
    // `raw` waits for the start of an answer only. This one is a few bytes: what is longer or slower is somebody else's page.
    const body: number[] = [];
    const reader = res.body?.getReader();
    const stop = () => void reader?.cancel().catch(() => {});
    limit.addEventListener("abort", stop, { once: true });
    for (let r; reader && !limit.aborted && body.length < RELAY_REPLY && !(r = await reader.read()).done; ) body.push(...r.value.subarray(0, RELAY_REPLY));
    limit.removeEventListener("abort", stop);
    stop();
    return { status: res.status, retryAfter: res.headers.get("retry-after"), body: Uint8Array.from(body) };
  }

  /** One JSON request as a result envelope; 401 and 426 also move the state. */
  async request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<Result<T>> {
    const epoch = this.epoch;
    let res: Response;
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
        if (typeof min === "number" && Number.isSafeInteger(min)) this.set({ minProtocol: min });
        this.toState("client_too_old", error);
      }
      return fail(res.status, error);
    }
    return { ok: true, value: parsed as T };
  }

  private toState(status: ConnState["status"], detail?: string) {
    if (status === "unauthorized" || status === "client_too_old" || status === "server_too_old" || status === "use_stable") {
      this.clearTimer();
      this.closeWs();
      this.epoch++;
    }
    // No key at all (an imported profile: keys stay with the app that made them).
    if (status === "unauthorized" && !this.cfg.bearerToken) this.set({ status, keyless: true, detail: NO_KEY });
    else this.set({ status, detail, keyless: undefined });
  }

  /** A write retried on network errors and 5xx with the same body (and so
   * the same idempotency key): at most one message results. */
  private async retried<T>(method: string, path: string, body: unknown): Promise<Result<T>> {
    let r = await this.request<T>(method, path, body);
    for (const ms of SEND_RETRY_MS) {
      if (r.ok || (r.status !== 0 && r.status < 500)) return r;
      await new Promise<void>((res) => this.deps.timers.setTimeout(res, ms));
      r = await this.request<T>(method, path, body);
    }
    return r;
  }

  private async connect(epoch: number) {
    if (epoch !== this.epoch || this.stopped) return;
    this.set({ status: this.dropped ? "reconnecting" : "connecting", detail: undefined });
    let health: Response;
    try {
      health = await this.raw("GET", "/healthz");
    } catch (e) {
      if (epoch !== this.epoch) return;
      this.set({ status: "offline", detail: withLocalNetworkHint(`Can't reach ${this.state.host} (${networkReason(e)})`) });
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
      desktopCompat: rangeOf(ver.desktop_compat),
    });
    const no = refusal(ver, this.state.host, this.deps.app);
    if (no) return this.toState(no.status, no.detail);
    this.openSocket(epoch);
  }

  /** Turns remote control on (or off with null) from the next connect. */
  setRc(rc: RcEndpoint | null) {
    this.rc = rc;
  }

  /** Re-sends `rc_hello` on the live socket (e.g. when the owner toggles
   * Remote control On/Off in Settings, updating the server's in-memory
   * eligibility list without reconnecting). */
  refreshRcHello() {
    if (!this.ws || !this.rc || this.state.status !== "connected" || !this.state.capabilities.includes(CAP.rc)) return;
    try {
      this.ws.send?.(JSON.stringify({ type: "rc_hello", ...this.rc.hello() }));
    } catch {
      // Socket closing: next connect will register.
    }
  }

  /** Answers a relayed request on the socket it came on; a reply for an
   * older socket is dropped (the server already failed it). */
  private answerRc(ws: WsLike, epoch: number, req: RcRequest) {
    const rc = this.rc;
    if (!rc) return;
    void rc.handle(req).then((res) => {
      if (epoch !== this.epoch || this.ws !== ws) return;
      try {
        ws.send?.(JSON.stringify({ type: "rc_res", rid: req.rid, ...res }));
      } catch {
        // The socket is closing: the server answers rc_offline.
      }
    });
  }

  /** Starts a relayed watch stream on `ws`; events for an older socket are dropped. */
  private startRcWatch(ws: WsLike, epoch: number, req: RcWatchRequest) {
    const rc = this.rc;
    if (!rc?.watch) return;
    void rc.watch(req, (body) => {
      if (epoch !== this.epoch || this.ws !== ws) return;
      try {
        ws.send?.(JSON.stringify({ type: "rc_event", sid: req.sid, body }));
      } catch {
        rc.unwatch?.(req.sid);
      }
    });
  }

  private openSocket(epoch: number) {
    const base = this.serverUrl.replace(/^http/, "ws");
    const q = new URLSearchParams();
    const rc = this.rc !== null && this.state.capabilities.includes(CAP.rc);
    if (rc) q.set("rc", "1");
    if (this.state.capabilities.includes(CAP.topics)) {
      q.set("topics", "1");
      if (this.state.capabilities.includes(CAP.nodeSamples)) q.set("node_samples", "1");
    }
    if (this.last !== null) q.set("after", String(this.last));
    if (this.notif !== null) q.set("after_notif", String(this.notif));
    const url = `${base}/api/chat/ws${q.size ? `?${q}` : ""}`;
    let ws: WsLike;
    try {
      ws = this.deps.openWs(url, this.headers(false));
    } catch {
      this.set({ status: "reconnecting" });
      return this.schedule(epoch);
    }
    this.ws = ws;
    const resumed = this.dropped;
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
        case "hello":
          if (f.protocol < 2) {
            this.toState("server_too_old", `Server ${this.state.host} speaks chat protocol ${f.protocol}`);
            return;
          }
          if (this.last === null) this.last = f.last;
          this.attempt = 0;
          this.dropped = false;
          this.set({ status: "connected", principal: f.principal, capabilities: f.capabilities, detail: undefined });
          if (rc && this.rc) {
            try {
              ws.send?.(JSON.stringify({ type: "rc_hello", ...this.rc.hello() }));
            } catch {
              // A socket closing as it opened: the next connect registers.
            }
          }
          if (resumed) this.emit({ type: "resync" });
          if (f.notifications) {
            if (this.notif === null) this.notif = f.notifications.last;
            this.emit({ type: "notifications_sync", cursor: f.notifications });
          }
          return;
        case "ready":
          this.last = Math.max(this.last ?? 0, f.last);
          return;
        case "message":
          // Ids are global and the server sends them in order: an id at or
          // below the cursor is a duplicate or a stale reordering.
          if (this.last !== null && f.message.id <= this.last) return;
          this.last = f.message.id;
          this.emit(f);
          return;
        case "notification":
          this.notif = Math.max(this.notif ?? 0, f.notification.id);
          this.emit(f);
          return;
        case "rc_req":
          this.answerRc(ws, epoch, f);
          return;
        case "rc_cancel":
          this.rc?.cancel?.(f.rid);
          return;
        case "rc_claimed":
          this.settleClaim(f.rid, f.ok);
          return;
        case "rc_run_ended":
          this.rc?.runEnded?.(f.run);
          return;
        case "rc_watch":
          this.startRcWatch(ws, epoch, f);
          return;
        case "rc_unwatch":
          this.rc?.unwatch?.(f.sid);
          return;
        case "rc_error":
          console.warn(`axe-desktop: remote control refused: ${f.error}`);
          return;
        default:
          this.emit(f);
      }
    });
    ws.on("error", () => {});
    ws.on("close", (code) => this.lost(ws, epoch, code));
  }

  /** `ws` closed (or was found dead): reconnect, unless it was revoked. */
  private lost(ws: WsLike, epoch: number, code: number) {
    if (epoch !== this.epoch || this.ws !== ws) return;
    this.clearBeat();
    this.dropClaims();
    this.rc?.reset?.();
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

  // ---- notifications (the owner's) ---------------------------------------

  /** `GET /api/notifications?unread=1`: the unread ones, newest first. */
  async unreadNotifications(): Promise<Result<AxeNotification[]>> {
    const r = await this.request<{ notifications?: unknown }>("GET", "/api/notifications?unread=1");
    return r.ok ? { ok: true, value: Array.isArray(r.value?.notifications) ? (r.value.notifications as AxeNotification[]) : [] } : r;
  }

  /** Marks one read on the server: every surface hears it. */
  readNotification(id: number) {
    return this.request<{ read: number[] }>("POST", `/api/notifications/${id}/read`, {});
  }

  async listSubscriptions(): Promise<Result<Subscription[]>> {
    const r = await this.request<{ subscriptions?: unknown }>("GET", "/api/subscriptions");
    return r.ok ? { ok: true, value: Array.isArray(r.value?.subscriptions) ? (r.value.subscriptions as Subscription[]) : [] } : r;
  }

  /** Creates or changes one of the caller's subscriptions. */
  setSubscription(body: Record<string, unknown>) {
    return this.request<Subscription>("POST", "/api/subscriptions", body);
  }

  removeSubscription(body: Record<string, unknown>) {
    return this.request<{ removed: boolean }>("DELETE", "/api/subscriptions", body);
  }

  async listSinks(): Promise<Result<NotificationSink[]>> {
    const r = await this.request<{ sinks?: unknown }>("GET", "/api/notification-sinks");
    return r.ok ? { ok: true, value: Array.isArray(r.value?.sinks) ? (r.value.sinks as NotificationSink[]) : [] } : r;
  }

  setSink(body: Record<string, unknown>) {
    return this.request<NotificationSink>("POST", "/api/notification-sinks", body);
  }

  // ---- the chat API ------------------------------------------------------

  async listChats(signal?: AbortSignal): Promise<Result<Chat[]>> {
    const r = await this.request<{ chats: Chat[] }>("GET", "/api/chats", undefined, signal);
    return r.ok ? { ok: true, value: Array.isArray(r.value?.chats) ? r.value.chats : [] } : r;
  }

  /** `GET /api/chats` with `q`/`kind`/`parent_chat_id`/`archived`/`cursor`/`limit`: one page by last activity. */
  async pageChats(q: ChatQuery, signal?: AbortSignal): Promise<Result<ChatPage>> {
    const p = new URLSearchParams();
    if (q.q?.trim()) p.set("q", q.q.trim());
    if (q.kind) p.set("kind", q.kind);
    if (q.parent_chat_id !== undefined) p.set("parent_chat_id", String(q.parent_chat_id));
    if (q.archived) p.set("archived", "true");
    if (q.cursor) p.set("cursor", q.cursor);
    p.set("limit", String(q.limit ?? 50));
    const r = await this.request<{ chats?: unknown; next?: unknown }>("GET", `/api/chats?${p}`, undefined, signal);
    if (!r.ok) return r;
    const chats = Array.isArray(r.value?.chats) ? (r.value.chats as Chat[]) : [];
    return { ok: true, value: { chats, next: typeof r.value?.next === "string" ? r.value.next : null } };
  }

  pairChat(bot: string) {
    return this.request<Chat>("POST", "/api/chats/pair", { with: bot });
  }

  async listBots(signal?: AbortSignal): Promise<Result<BotSummary[]>> {
    const r = await this.request<unknown>("GET", "/api/bots", undefined, signal);
    return r.ok ? { ok: true, value: botsFrom(r.value) } : r;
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
    const r = await this.request<{ bot?: unknown }>("POST", `/api/bots/${encodeURIComponent(bot)}/rename`, { to, why: "renamed in Axe Desktop" });
    if (!r.ok) return r;
    const [made] = botsFrom([r.value?.bot]);
    return made ? { ok: true, value: made } : fail(502, "the server sent a malformed bot");
  }

  // ---- onboarding: nodes, runtimes, their logins -------------------------

  async listNodes(signal?: AbortSignal): Promise<Result<NodeSummary[]>> {
    const r = await this.request<unknown>("GET", "/api/nodes", undefined, signal);
    return r.ok ? { ok: true, value: nodesFrom(r.value, await this.deps.machineId) } : r;
  }

  /** A shell on a node: the server's `GET /api/tunnels/dial`. Its end is the caller's to follow. */
  dialShell(q: { node: string; cols: number; rows: number; owner: boolean }): WsLike {
    const p = new URLSearchParams({ protocol: "shell", node: q.node, cols: String(q.cols), rows: String(q.rows), ...(q.owner && { owner: "1" }) });
    return this.deps.openWs(`${this.serverUrl.replace(/^http/, "ws")}/api/tunnels/dial?${p}`, this.headers(false));
  }

  // ---- a node's speech-to-text model (the server's `/api/nodes/<n>/stt*`) --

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

  /** `GET /api/runtimes`: the runtimes of `node`, else of the server's default node. */
  async getRuntimes(q: { node?: string } = {}, signal?: AbortSignal): Promise<Result<RuntimesView>> {
    const r = await this.request<unknown>("GET", `/api/runtimes${onNode(q.node)}`, undefined, signal);
    return r.ok ? { ok: true, value: runtimesFrom(r.value) } : r;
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

  /** A bot's or task's runtime config with its placement (`plan`, `tuples`); read-only. */
  async placement(of: PlacementOf, signal?: AbortSignal): Promise<Result<unknown>> {
    const q = "task" in of ? `task=${of.task}` : `bot=${encodeURIComponent(of.bot)}`;
    return this.request<unknown>("GET", `/api/runtime-config?${q}`, undefined, signal);
  }

  /** A form's state; `null` once the server no longer holds it (finished over an hour ago). */
  async getForm(form: string, signal?: AbortSignal): Promise<Result<FormState>> {
    const r = await this.request<{ state?: unknown; error?: unknown }>("GET", `/api/forms/${form}`, undefined, signal);
    if (!r.ok) return r.status === 404 ? { ok: true, value: null } : r;
    return { ok: true, value: { state: typeof r.value?.state === "string" ? r.value.state : "", error: typeof r.value?.error === "string" ? r.value.error : null } };
  }

  async listMessages(chatId: number, q: { after?: number; before?: number; limit?: number }, signal?: AbortSignal): Promise<Result<ChatMessage[]>> {
    const p = new URLSearchParams();
    if (q.after !== undefined) p.set("after", String(q.after));
    if (q.before !== undefined) p.set("before", String(q.before));
    p.set("limit", String(q.limit ?? 100));
    const r = await this.request<{ messages: ChatMessage[] }>("GET", `/api/chats/${chatId}/messages?${p}`, undefined, signal);
    return r.ok ? { ok: true, value: Array.isArray(r.value?.messages) ? r.value.messages : [] } : r;
  }

  sendMessage(m: { chatId: number; text: string; refs?: string[]; attachments: Attachment[]; idempotencyKey: string; replyTo?: number }) {
    return this.retried<ChatMessage>("POST", `/api/chats/${m.chatId}/messages`, {
      text: m.text,
      ...(m.refs?.length ? { refs: m.refs } : {}),
      attachments: m.attachments,
      idempotency_key: m.idempotencyKey,
      ...(m.replyTo ? { reply_to: m.replyTo } : {}),
      client: CLIENT,
      ...(this.deps.clientVersion ? { client_version: this.deps.clientVersion } : {}),
    });
  }

  /** Shared metadata-only substring search (`GET /api/search`). */
  searchResources(q: import("@axe-os/api-types").SearchQuery, signal?: AbortSignal) {
    const params = new URLSearchParams();
    if (q.q !== undefined) params.set("q", q.q);
    if (q.kinds && q.kinds.length > 0) params.set("kinds", q.kinds.join(","));
    if (q.scope) params.set("scope", q.scope);
    if (q.limit !== undefined) params.set("limit", String(q.limit));
    if (q.cursor) params.set("cursor", q.cursor);
    const qs = params.toString();
    return this.request<import("@axe-os/api-types").SearchResponse>("GET", `/api/search${qs ? `?${qs}` : ""}`, undefined, signal);
  }

  editMessage(chatId: number, msgId: number, body: MessageEditBody) {
    return this.request<ChatMessage>("PATCH", `/api/chats/${chatId}/messages/${msgId}`, body);
  }

  openThread(chatId: number, msgId: number) {
    return this.request<Chat>("POST", `/api/chats/${chatId}/messages/${msgId}/thread`, {});
  }

  startThread(m: {
    chatId: number;
    text: string;
    refs?: string[];
    attachments: Attachment[];
    idempotencyKey: string;
    replyTo?: number;
    title?: string;
  }) {
    return this.retried<import("@axe-os/api-types").ThreadStartResult>("POST", `/api/chats/${m.chatId}/threads`, {
      text: m.text,
      ...(m.refs?.length ? { refs: m.refs } : {}),
      attachments: m.attachments,
      idempotency_key: m.idempotencyKey,
      ...(m.replyTo ? { reply_to: m.replyTo } : {}),
      ...(m.title ? { title: m.title } : {}),
      client: CLIENT,
      ...(this.deps.clientVersion ? { client_version: this.deps.clientVersion } : {}),
    });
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

  updateChat(chatId: number, body: import("@axe-os/api-types").ChatEditBody) {
    return this.request<Chat>("PATCH", `/api/chats/${chatId}`, body);
  }

  pressButton(chatId: number, msgId: number, data: string, idempotencyKey: string) {
    return this.retried<ChatMessage>("POST", `/api/chats/${chatId}/messages/${msgId}/press`, {
      data,
      client: CLIENT,
      // A press refuses unknown fields on servers before the capability.
      ...(this.deps.clientVersion && this.state.capabilities.includes(CAP.clientVersion)
        ? { client_version: this.deps.clientVersion }
        : {}),
      idempotency_key: idempotencyKey,
    });
  }

  async markRead(chatId: number, seq: number): Promise<Result<null>> {
    const r = await this.request<unknown>("POST", `/api/chats/${chatId}/read`, { seq });
    return r.ok ? { ok: true, value: null } : r;
  }

  async uploadBlob(f: { name: string; mime: string; bytes: Uint8Array }): Promise<Result<Attachment>> {
    const max = this.state.maxBlobBytes;
    if (max !== null && f.bytes.byteLength > max) return fail(413, `${f.name} is over the server's ${max} byte limit`);
    let res: Response;
    try {
      res = await this.raw("POST", "/api/blobs", f.bytes as unknown as BodyInit, f.mime);
    } catch {
      return fail(0, "the server is unreachable");
    }
    let v: { sha256?: unknown; size?: unknown; error?: unknown } = {};
    try {
      v = (await res.json()) as typeof v;
    } catch {
      return fail(502, "the server sent a malformed reply");
    }
    if (!res.ok) return fail(res.status, typeof v.error === "string" ? v.error : `HTTP ${res.status}`);
    if (typeof v.sha256 !== "string") return fail(502, "the server sent no blob id");
    return { ok: true, value: { sha256: v.sha256, name: f.name, mime: f.mime, size: typeof v.size === "number" ? v.size : f.bytes.byteLength } };
  }

  /** Typed refs resolved in one batch (`GET /api/refs?ids=`), their links
   * dropped: what chips and cards show. */
  async resolveRefs(refs: string[], signal?: AbortSignal): Promise<Result<ResolvedRef[]>> {
    const ids = refs.map(encodeURIComponent).join(",");
    const r = await this.request<unknown>("GET", `/api/refs?ids=${ids}`, undefined, signal);
    return r.ok ? { ok: true, value: resolvedFrom(r.value) } : r;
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

  /** A blob's bytes with the token attached (the `axe-blob:` handler). */
  blob(sha256: string, range?: string | null): Promise<Response> {
    const headers = this.headers(false);
    if (range) headers.range = range;
    return this.deps.fetch(`${this.serverUrl}/api/blobs/${sha256}`, { headers });
  }

  /** A blob as text, for a preview; refused past `MAX_BLOB_TEXT`. */
  async blobText(sha256: string): Promise<Result<string>> {
    try {
      const res = await this.blob(sha256);
      const size = Number(res.headers.get("content-length") ?? 0);
      if (!res.ok || size > MAX_BLOB_TEXT) {
        void res.body?.cancel();
        return res.ok ? fail(413, "too large to preview") : fail(res.status, `HTTP ${res.status}`);
      }
      return { ok: true, value: await res.text() };
    } catch {
      return fail(0, "the server cannot be reached");
    }
  }

  /** Canvas primitive reads (routed exclusively through Main's AxeDataHub). */
  getDoc(path: string, version?: string, signal?: AbortSignal) {
    const p = new URLSearchParams({ path });
    if (version) p.set("version", version);
    return this.request<import("@axe-os/api-types").DocBody>("GET", `/api/docs/file?${p}`, undefined, signal);
  }

  async getDocLog(path: string, signal?: AbortSignal): Promise<Result<import("@axe-os/api-types").DocVersion[]>> {
    const p = new URLSearchParams({ path });
    const r = await this.request<unknown>("GET", `/api/docs/log?${p}`, undefined, signal);
    return r.ok ? { ok: true, value: Array.isArray(r.value) ? (r.value as import("@axe-os/api-types").DocVersion[]) : [] } : r;
  }

  /** Docs under `prefix` (`GET /api/docs?prefix=`): path, size, version, updated_at. */
  async listDocs(prefix: string, signal?: AbortSignal): Promise<Result<import("@axe-os/api-types").DocEntry[]>> {
    const p = new URLSearchParams({ prefix });
    const r = await this.request<unknown>("GET", `/api/docs?${p}`, undefined, signal);
    if (!r.ok) return r;
    const raw = Array.isArray(r.value) ? r.value : [];
    const docs = raw.filter(
      (d): d is import("@axe-os/api-types").DocEntry =>
        !!d && typeof d === "object" && typeof (d as { path?: unknown }).path === "string" && typeof (d as { version?: unknown }).version === "string",
    );
    return { ok: true, value: docs };
  }

  docComment(write: DocCommentWrite): Promise<Result<DocCommentResult>> {
    const url = "/api/docs/comments";
    switch (write.op) {
      case "ask":
        return this.request("POST", `/api/bots/${encodeURIComponent(write.bot)}/wakes`, {
          now: true, note: write.note, client: CLIENT, client_version: this.deps.clientVersion || undefined,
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
    const p = new URLSearchParams({ path, state: "all" });
    if (version) p.set("version", version);
    const r = await this.request<unknown>("GET", `/api/docs/comments?${p}`, undefined, signal);
    if (!r.ok) return r;
    const v = r.value as { comments?: unknown; version?: unknown } | unknown[];
    if (Array.isArray(v)) {
      return { ok: true, value: { comments: v as import("@axe-os/api-types").DocComment[], version } };
    }
    const comments = Array.isArray(v?.comments) ? (v.comments as import("@axe-os/api-types").DocComment[]) : [];
    return { ok: true, value: { comments, version: typeof v?.version === "string" ? v.version : version } };
  }

  async getBlobMeta(sha256: string, signal?: AbortSignal): Promise<Result<import("@axe-os/api-types").BlobMeta>> {
    const sha = sha256.toLowerCase();
    const refRes = await this.resolveRefs([`blob:${sha}`], signal);
    const meta: import("@axe-os/api-types").BlobMeta = { sha256: sha };
    if (refRes.ok && refRes.value.length > 0) {
      const ref = refRes.value[0];
      if (ref.status === "missing") return fail(404, `Blob ${sha.slice(0, 12)} not found`);
      if (typeof ref.title === "string") meta.name = ref.title;
      if (typeof ref.mime === "string") meta.content_type = ref.mime;
      if (typeof ref.size === "number") meta.size = ref.size;
    }
    if (!meta.content_type || meta.size === undefined) {
      try {
        const head = await this.raw("HEAD", `/api/blobs/${sha}`, undefined, undefined, signal);
        if (head.ok) {
          const ct = head.headers.get("content-type");
          const cl = head.headers.get("content-length");
          if (ct && !meta.content_type) meta.content_type = ct;
          if (cl && meta.size === undefined) {
            const parsed = Number(cl);
            if (Number.isFinite(parsed) && parsed >= 0) meta.size = parsed;
          }
        } else if (!refRes.ok) {
          return fail(head.status, `HTTP ${head.status}`);
        }
      } catch {
        if (!refRes.ok) return refRes;
      }
    }
    return { ok: true, value: meta };
  }

  getTask(taskId: number, signal?: AbortSignal) {
    return this.request<import("@axe-os/api-types").Task>("GET", `/api/tasks/${taskId}`, undefined, signal);
  }

  async getTaskEvents(taskId: number, signal?: AbortSignal): Promise<Result<import("@axe-os/api-types").TaskEvent[]>> {
    const r = await this.request<unknown>("GET", `/api/tasks/${taskId}/events`, undefined, signal);
    return r.ok ? { ok: true, value: Array.isArray(r.value) ? (r.value as import("@axe-os/api-types").TaskEvent[]) : [] } : r;
  }

  async listTaskRuns(taskId: number, signal?: AbortSignal): Promise<Result<import("@axe-os/api-types").TaskRun[]>> {
    const r = await this.request<unknown>("GET", `/api/runs?task=${taskId}&limit=200`, undefined, signal);
    return r.ok ? { ok: true, value: Array.isArray(r.value) ? (r.value as import("@axe-os/api-types").TaskRun[]) : [] } : r;
  }

  getRunLog(
    run: import("@axe-os/data-hub").RunKey,
    q?: import("@axe-os/api-types").RunLogQuery,
    signal?: AbortSignal,
  ): Promise<Result<import("@axe-os/api-types").RunLogReply>> {
    const params = new URLSearchParams();
    if (q?.after !== undefined) params.set("after", String(q.after));
    if (q?.before !== undefined) params.set("before", String(q.before));
    if (q?.generation) params.set("generation", q.generation);
    const qs = params.toString();
    return this.request<import("@axe-os/api-types").RunLogReply>(
      "GET",
      `${runPath(run)}/log${qs ? `?${qs}` : ""}`,
      undefined,
      signal,
    );
  }

  getRunMeta(run: import("@axe-os/data-hub").RunKey, signal?: AbortSignal): Promise<Result<import("@axe-os/api-types").RunMeta>> {
    return this.request<import("@axe-os/api-types").RunMeta>("GET", `${runPath(run)}/meta`, undefined, signal);
  }

  /**
   * `GET /api/tasks?fields=list`, filtered by the server: `state: "active"`
   * is the server's default (every task but done), any other state or none
   * adds `all=1`; `owner`, `label`, `node` and `repo` pass through. The data
   * hub filters the rows again, so a server that ignores one stays correct.
   */
  async listTasks(
    opts?: import("@axe-os/data-hub").TasksListQuery,
    signal?: AbortSignal,
  ): Promise<Result<import("@axe-os/api-types").TaskSummary[]>> {
    const p = new URLSearchParams({ fields: "list" });
    if (opts?.state !== "active") p.set("all", "1");
    if (opts?.state && opts.state !== "active") p.set("state", opts.state);
    if (opts?.owner) p.set("owner", opts.owner);
    if (opts?.label) p.set("label", opts.label);
    if (opts?.node) p.set("node", opts.node);
    if (opts?.repo) p.set("repo", opts.repo);
    const r = await this.request<{ tasks?: unknown } | unknown[]>("GET", `/api/tasks?${p.toString()}`, undefined, signal);
    if (!r.ok) return r;
    const raw = Array.isArray(r.value) ? r.value : Array.isArray(r.value?.tasks) ? r.value.tasks : [];
    const list = raw as import("@axe-os/api-types").TaskSummary[];
    return { ok: true, value: opts?.state && opts.state !== "active" ? list.filter((t) => t.state === opts.state) : list };
  }

  /** `GET /api/runs`: task runs, newest first (`live=1` for running ones only). */
  async listRuns(
    q?: import("@axe-os/data-hub").RunsQuery,
    signal?: AbortSignal,
  ): Promise<Result<import("@axe-os/api-types").TaskRun[]>> {
    const r = await this.request<unknown>("GET", `/api/runs${runsParams(q)}`, undefined, signal);
    if (!r.ok) return r;
    return { ok: true, value: Array.isArray(r.value) ? (r.value as import("@axe-os/api-types").TaskRun[]) : [] };
  }

  /** `GET /api/bot-runs`: bot runs, newest first (`live=1` for running ones only). */
  async listBotRuns(
    q?: import("@axe-os/data-hub").RunsQuery,
    signal?: AbortSignal,
  ): Promise<Result<import("@axe-os/api-types").BotRun[]>> {
    const r = await this.request<unknown>("GET", `/api/bot-runs${runsParams(q)}`, undefined, signal);
    if (!r.ok) return r;
    return { ok: true, value: Array.isArray(r.value) ? (r.value as import("@axe-os/api-types").BotRun[]) : [] };
  }

  /** `GET /api/asks`: escalations and cards in a window (the server's default: 7 days). */
  async listAsks(
    q?: import("@axe-os/data-hub").AsksQuery,
    signal?: AbortSignal,
  ): Promise<Result<import("@axe-os/api-types").Ask[]>> {
    const p = new URLSearchParams();
    if (q?.since) p.set("since", q.since);
    if (q?.unrated) p.set("unrated", "1");
    if (q?.bot) p.set("bot", q.bot);
    if (q?.label) p.set("label", q.label);
    const qs = p.toString();
    const r = await this.request<unknown>("GET", `/api/asks${qs ? `?${qs}` : ""}`, undefined, signal);
    if (!r.ok) return r;
    return { ok: true, value: Array.isArray(r.value) ? (r.value as import("@axe-os/api-types").Ask[]) : [] };
  }

  /** `GET /api/services`: every service with its status (`?owner=`, `?label=`). */
  async listServices(
    q?: import("@axe-os/data-hub").ServicesQuery,
    signal?: AbortSignal,
  ): Promise<Result<import("@axe-os/api-types").Service[]>> {
    const p = new URLSearchParams();
    if (q?.owner) p.set("owner", q.owner);
    if (q?.label) p.set("label", q.label);
    const qs = p.toString();
    const r = await this.request<unknown>("GET", `/api/services${qs ? `?${qs}` : ""}`, undefined, signal);
    if (!r.ok) return r;
    return { ok: true, value: Array.isArray(r.value) ? (r.value as import("@axe-os/api-types").Service[]) : [] };
  }

  /** `GET /api/services/<name>/logs`: the last `lines` lines of its log, read on its node. */
  async getServiceLog(name: string, lines?: number, signal?: AbortSignal): Promise<Result<import("@axe-os/api-types").ServiceLog>> {
    const qs = lines !== undefined ? `?lines=${lines}` : "";
    const r = await this.request<unknown>("GET", `/api/services/${encodeURIComponent(name)}/logs${qs}`, undefined, signal);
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
  async getNodeMetrics(
    q?: import("@axe-os/data-hub").NodeMetricsQuery,
    signal?: AbortSignal,
  ): Promise<Result<import("@axe-os/api-types").NodeSeries>> {
    const p = new URLSearchParams();
    p.set("range", q?.range ?? "1h");
    if (q?.node) p.set("node", q.node);
    return this.request<import("@axe-os/api-types").NodeSeries>("GET", `/api/node/metrics?${p.toString()}`, undefined, signal);
  }

  /** `GET /api/goals`: goals with their bots and budget (`?state=`, `?bot=`, `?label=`). */
  async listGoals(
    q?: import("@axe-os/data-hub").GoalsQuery,
    signal?: AbortSignal,
  ): Promise<Result<import("@axe-os/api-types").Goal[]>> {
    const p = new URLSearchParams();
    if (q?.state) p.set("state", q.state);
    if (q?.bot) p.set("bot", q.bot);
    if (q?.label) p.set("label", q.label);
    const qs = p.toString();
    const r = await this.request<unknown>("GET", `/api/goals${qs ? `?${qs}` : ""}`, undefined, signal);
    if (!r.ok) return r;
    return { ok: true, value: Array.isArray(r.value) ? (r.value as import("@axe-os/api-types").Goal[]) : [] };
  }

  /** `GET /api/routines`: every routine (`?owner=`, `?label=`); the hub keeps a summary of each. */
  async listRoutines(q?: import("@axe-os/data-hub").RoutinesQuery, signal?: AbortSignal): Promise<Result<unknown[]>> {
    const p = new URLSearchParams();
    if (q?.owner) p.set("owner", q.owner);
    if (q?.label) p.set("label", q.label);
    const qs = p.toString();
    const r = await this.request<unknown>("GET", `/api/routines${qs ? `?${qs}` : ""}`, undefined, signal);
    if (!r.ok) return r;
    return { ok: true, value: Array.isArray(r.value) ? r.value : [] };
  }

  async listTunnels(signal?: AbortSignal): Promise<Result<import("@axe-os/api-types").Tunnel[]>> {
    const r = await this.request<unknown>("GET", "/api/tunnels", undefined, signal);
    return r.ok ? { ok: true, value: Array.isArray(r.value) ? (r.value as import("@axe-os/api-types").Tunnel[]) : [] } : r;
  }

  getTunnel(tunnelId: string, signal?: AbortSignal) {
    return this.request<import("@axe-os/api-types").TunnelDetail>("GET", `/api/tunnels/${encodeURIComponent(tunnelId)}`, undefined, signal);
  }

  /**
   * Requests a one-time tunnel auth handoff URL from the portal's `/tunnel/auth`
   * using the profile's bearer token in Main (the token never enters any
   * browser `WebContentsView` or its session partition).
   */
  async requestTunnelAuthHandoff(tunnelId: string, next = "/"): Promise<Result<{ location: string }>> {
    if (!this.serverUrl) return fail(503, "not connected to a server");
    const safeNext = next.startsWith("/") && !next.startsWith("//") ? next : "/";
    const url = `${this.serverUrl}/tunnel/auth?tunnel=${encodeURIComponent(tunnelId)}&next=${encodeURIComponent(safeNext)}`;
    try {
      const res = await this.deps.fetch(url, {
        method: "GET",
        headers: this.headers(false),
        redirect: "manual",
      });
      if (res.status === 302 || res.status === 303) {
        const location = res.headers.get("location");
        if (location) return { ok: true, value: { location } };
      }
      if (res.status === 404) return fail(404, "tunnel is closed, expired, or unavailable");
      if (res.status === 401 || res.status === 403) return fail(res.status, "tunnel authentication failed");
      return fail(res.status || 502, `tunnel handoff failed (${res.status})`);
    } catch (err) {
      return fail(502, err instanceof Error ? err.message : "tunnel handoff unreachable");
    }
  }

  /**
   * Establishes a server-minted HttpOnly Control Plane browser session cookie
   * via `POST /api/session` using the active profile's bearer credential in Main.
   * Preserves server permission checks (`role_override`, owner-only check) and
   * never exposes bearer tokens or session cookies to the renderer or URLs.
   */
  async createBrowserSession(): Promise<Result<{ cookie: ControlPlaneSessionCookie; expiresAt: string | null }>> {
    const origin = canonicalOrigin(this.serverUrl);
    if (!origin) return fail(503, "not connected to a server");
    const url = `${origin}/api/session`;
    try {
      const res = await this.deps.fetch(url, {
        method: "POST",
        headers: this.headers(false),
        redirect: "manual",
      });
      if (res.status >= 300 && res.status < 400) {
        return fail(502, "Control Plane session endpoint returned unexpected redirect");
      }
      if (res.status === 401) return fail(401, "Profile authentication was rejected by the server");
      if (res.status === 403) return fail(403, "Active profile credential cannot start a Control Plane browser session");
      if (!res.ok) return fail(res.status || 502, `Control Plane session failed (${res.status})`);

      const headersWithSetCookie = res.headers as Headers & { getSetCookie?: () => string[] };
      const setCookies =
        typeof headersWithSetCookie.getSetCookie === "function"
          ? headersWithSetCookie.getSetCookie()
          : (() => {
              const raw = res.headers.get("set-cookie");
              return raw ? [raw] : [];
            })();
      const parsed = parseControlPlaneSetCookie(setCookies, origin);
      if (!parsed.ok) return fail(502, parsed.reason);

      let expiresAt: string | null = null;
      try {
        const body = (await res.json()) as { expires_at?: unknown };
        if (typeof body?.expires_at === "string") expiresAt = body.expires_at;
      } catch {
        // Optional metadata.
      }
      return { ok: true, value: { cookie: parsed.cookie, expiresAt } };
    } catch (err) {
      return fail(502, err instanceof Error ? err.message : "Control Plane session unreachable");
    }
  }

  /**
   * Best-effort revocation of an embedded Control Plane browser session cookie
   * via `POST /api/session-end` (used on profile removal / credential change).
   */
  async endBrowserSession(cookieHeader: string, targetServerUrl?: string): Promise<void> {
    const origin = canonicalOrigin(targetServerUrl ?? this.serverUrl);
    if (!origin || !cookieHeader) return;
    try {
      await this.deps.fetch(`${origin}/api/session-end`, {
        method: "POST",
        headers: {
          Cookie: cookieHeader,
          Origin: origin,
          [PROTOCOL_HEADER]: String(DESKTOP_PROTOCOL),
        },
        redirect: "manual",
      });
    } catch {
      // Best-effort revocation; local cookie removal still clears the partition.
    }
  }

  getStats(metric: "cost" | "history" | "attention" | "flow", q?: import("@axe-os/api-types").StatsQuery, signal?: AbortSignal) {
    const p = new URLSearchParams();
    if (q?.since) p.set("since", q.since);
    if (q?.until) p.set("until", q.until);
    if (q?.breakdown) p.set("breakdown", q.breakdown);
    if (q?.stepDays !== undefined) p.set("step_days", String(q.stepDays));
    if (q?.tz) p.set("tz", q.tz);
    if (q?.bot) p.set("bot", q.bot);
    if (q?.heatmapDays !== undefined) p.set("heatmap_days", String(q.heatmapDays));
    const qs = p.toString();
    return this.request<import("@axe-os/api-types").StatsData>("GET", `/api/stats/${metric}${qs ? `?${qs}` : ""}`, undefined, signal);
  }
}

/** The query for `GET /api/runs` and `GET /api/bot-runs` (`bot` and `context`: bot runs only). */
function runsParams(q?: import("@axe-os/data-hub").RunsQuery): string {
  const p = new URLSearchParams();
  if (q?.bot) p.set("bot", q.bot);
  if (q?.context) p.set("context", q.context);
  if (q?.live) p.set("live", "1");
  if (q?.limit !== undefined) p.set("limit", String(q.limit));
  const qs = p.toString();
  return qs ? `?${qs}` : "";
}
