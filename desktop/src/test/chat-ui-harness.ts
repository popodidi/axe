/**
 * Model-backed Desktop Main harness for chat UI model-based tests.
 *
 * Wires the real `ClientBridge`, real `AxeDataHub`, real `bridgeTransport`,
 * and real `HubIpcBridge` against two servers driven by the shared Rust
 * models in `crates/axe-model` (`stage.rs`, compiled to WebAssembly).
 *
 * No hand-written fake server: chats, messages, threads, unread counts,
 * button presses, idempotency, and live WebSocket frames all come from
 * `crates/axe-model`. Only local Main-process state (drafts on disk, saved
 * UI state, workspace layout, profile list, notifications) lives here.
 */
import type { BotSummary, Chat, ChatMessage, ResolvedRef } from "@axe-os/api-types";
import { AxeDataHub, type ViewPatch } from "@axe-os/data-hub";
import { Model } from "../../../crates/axe-model/ts/model";
import { ClientBridge, type WsLike } from "../main/client/client-bridge";
import { bridgeTransport } from "../main/hub/bridge-transport";
import { HubIpcBridge, type WebContentsLike } from "../main/hub/hub-ipc-bridge";
import { CH, type AxeApi, type ConnState, type OpenTarget } from "../shared/ipc";
import { DEFAULT_APP, type ProfilesState } from "../shared/profiles";
import { localStt } from "../shared/stt";
import { createWorkspaceStore } from "../renderer/workspace-store";
import type { Recorder } from "../renderer/recorder";

const VERSION = "0.19.0";
const BEGIN_SEC = Math.floor(Date.UTC(2026, 11, 18, 8, 0, 0) / 1000);
export const TASK_LINK = "Linked task";
export const PROFILE_IDS = ["p1", "p2"] as const;
export type ProfileId = (typeof PROFILE_IDS)[number];

type FaultMode = "ok" | "offline" | "unauthorized" | "client_too_old" | "server_too_old";
type PendingFault =
  | { kind: "status"; status: number; error: string }
  | { kind: "lose" }
  | { kind: "lose-answer" }
  | { kind: "hold" };

export type HeldCall = {
  method: string;
  path: string;
  body: string;
  profile: ProfileId;
  release(): void;
  fail(status: number, error: string): void;
  drop(): void;
};

export type LoggedRequest = {
  profile: ProfileId;
  method: string;
  path: string;
  body: unknown;
};

type More = Record<string, unknown>;

type SocketListener = {
  open: (() => void)[];
  message: ((data: string) => void)[];
  close: ((code: number, reason: string) => void)[];
  pong: (() => void)[];
};

/** One server backed by `crates/axe-model` (`stage.rs`). */
export class ModelServer {
  readonly model = new Model();
  readonly origin: string;
  readonly key: string;
  readonly bots: string[];
  mode: FaultMode = "ok";
  deaf = false;
  /** Non-model metadata overlays (custom thread title, sample image attachment). */
  private readonly moreChat = new Map<number, More>();
  private readonly moreMsg = new Map<number, More>();
  private readonly sockets = new Set<{
    closed: boolean;
    emit: (ev: "open" | "message" | "close" | "pong", ...a: unknown[]) => void;
  }>();
  private readonly bufferedFrames: unknown[] = [];
  private nowMs = 60_000;
  readonly docs = new Map<string, { path: string; version: string; kind: string; updated_at: string; content: string }>();

  constructor(
    readonly profileId: ProfileId,
    origin: string,
    key: string,
    bots: string[],
  ) {
    this.origin = origin;
    this.key = key;
    this.bots = bots;
    this.model.ask({ ask: "stage", begin: BEGIN_SEC, version: VERSION });
    this.docs.set("guides/canvas.md", {
      path: "guides/canvas.md",
      version: "1".repeat(40),
      kind: "file",
      updated_at: "2026-12-18T08:00:00Z",
      content: `# Canvas\n\n[${TASK_LINK}](task:412)\n`,
    });
  }

  private act<T>(what: string, more: More = {}): T {
    return this.model.ask<T>({ ask: "act", do: what, ...more });
  }

  private dress(v: unknown): unknown {
    return JSON.parse(JSON.stringify(v), (_, x) => {
      if (!x || typeof x !== "object" || !("id" in x)) return x;
      const m = "sender" in x ? this.moreMsg.get(x.id) : "members" in x ? this.moreChat.get(x.id) : undefined;
      return m ? { ...x, ...m, ...(m.flags ? { flags: { ...x.flags, ...m.flags } } : {}) } : x;
    });
  }

  /** Executes a model request directly (for seeding or truth queries). */
  ask<T>(who: string, method: string, path: string, body: More = {}): { status: number; body: T } {
    this.nowMs += 1000;
    this.act("now", { ms: this.nowMs });
    const r = this.act<{ status: number; body: unknown } | null>("ask", { who, method, path, body });
    if (!r) throw new Error(`model does not know ${method} ${path}`);
    return { status: r.status, body: this.dress(r.body) as T };
  }

  makes(who: string, bot: string): Chat {
    const r = this.ask<Chat>(who, "POST", "/api/chats/pair", { with: bot });
    if (r.status >= 300) throw new Error(`makes failed: ${r.status}`);
    return r.body;
  }

  says(who: string, chat: number, text: string, opts: { buttons?: boolean; reply_to?: number; attachments?: unknown[] } = {}): ChatMessage {
    const r = this.ask<ChatMessage>(who, "POST", `/api/chats/${chat}/messages`, {
      text,
      ...(opts.reply_to ? { reply_to: opts.reply_to } : {}),
      ...(opts.buttons ? { buttons: [["YES", "yes"], ["NO", "no"]] } : {}),
    });
    if (r.status >= 300) throw new Error(`says failed: ${r.status}`);
    if (opts.attachments) this.moreMsg.set(r.body.id, { attachments: opts.attachments });
    this.flushFrames();
    return this.dress(r.body) as ChatMessage;
  }

  openThread(chat: number, rootMsgId: number, title?: string): Chat {
    const r = this.ask<Chat>("owner", "POST", `/api/chats/${chat}/messages/${rootMsgId}/thread`);
    if (r.status >= 300) throw new Error(`openThread failed: ${r.status}`);
    if (title) this.moreChat.set(r.body.id, { title });
    this.flushFrames();
    return this.dress(r.body) as Chat;
  }

  reads(chat: number) {
    const msgs = this.messages(chat);
    const seq = msgs.at(-1)?.id ?? 0;
    this.ask("owner", "POST", `/api/chats/${chat}/read`, { seq });
    this.flushFrames();
  }

  /** Ground truth queries for the UI model (never asks the app under test). */
  chats(): Chat[] {
    return this.ask<{ chats: Chat[] }>("owner", "GET", "/api/chats?archived=true").body.chats;
  }

  chat(id: number): Chat | undefined {
    return this.chats().find((c) => c.id === id);
  }

  messages(chatId: number): ChatMessage[] {
    return this.ask<{ messages: ChatMessage[] }>("owner", "GET", `/api/chats/${chatId}/messages?limit=1000`).body.messages;
  }

  /** Whether a bot-button message has been decided on the server. */
  decidedPress(chatId: number, msgId: number): string | null {
    const msgs = this.messages(chatId);
    const press = msgs.find((m) => m.kind === "button" && (m.flags as { press?: { message?: number } })?.press?.message === msgId);
    return press ? ((press.flags as { press?: { data?: string } })?.press?.data ?? press.text) : null;
  }

  /** Connects a WebSocket from ClientBridge to this Stage server. */
  openSocket(url: string, headers: Record<string, string>): WsLike {
    const listeners: SocketListener = { open: [], message: [], close: [], pong: [] };
    const entry = {
      closed: false,
      emit: (ev: "open" | "message" | "close" | "pong", ...a: unknown[]) => {
        if (entry.closed && ev !== "close") return;
        for (const cb of [...listeners[ev]]) (cb as (...x: unknown[]) => void)(...a);
      },
    };
    this.sockets.add(entry);

    queueMicrotask(() => {
      if (entry.closed) return;
      if (this.mode === "offline") {
        entry.closed = true;
        this.sockets.delete(entry);
        entry.emit("close", 1006, "offline");
        return;
      }
      if (this.mode === "unauthorized" || headers.authorization !== `Bearer ${this.key}`) {
        entry.closed = true;
        this.sockets.delete(entry);
        entry.emit("close", 4401, "unauthorized");
        return;
      }
      entry.emit("open");
      const after = /[?&]after=(\d+)/.exec(url)?.[1];
      this.act("dial", after ? { after: Number(after) } : {});
      this.flushFrames();
    });

    const close = () => {
      if (entry.closed) return;
      entry.closed = true;
      this.sockets.delete(entry);
      this.act("cut");
    };

    return {
      on: (e: string, cb: (...a: never[]) => void) => {
        const list = listeners[e as keyof SocketListener];
        if (list) list.push(cb as never);
      },
      close,
      terminate: close,
      ping: () => {
        if (!entry.closed && !this.deaf && this.mode === "ok") entry.emit("pong");
      },
    } as unknown as WsLike;
  }

  dropSockets(code = 1006) {
    for (const s of [...this.sockets]) {
      s.closed = true;
      this.sockets.delete(s);
      this.act("cut");
      s.emit("close", code, "dropped");
    }
  }

  replayBuffered() {
    const frames = this.bufferedFrames.splice(0);
    for (const f of frames) {
      const text = JSON.stringify(f);
      for (const s of this.sockets) if (!s.closed) s.emit("message", text);
    }
  }

  flushFrames() {
    if (this.sockets.size === 0) return;
    const frames = this.act<{ type: string }[]>("frames").map((f) => this.dress(f));
    for (const f of frames) {
      if (this.deaf && (f as { type?: string }).type !== "hello") {
        this.bufferedFrames.push(f);
        continue;
      }
      const text = JSON.stringify(f);
      for (const s of this.sockets) if (!s.closed) s.emit("message", text);
    }
  }

  /** Handles an HTTP request from ClientBridge. */
  handleHttp(method: string, path: string, headers: Record<string, string>, rawBody?: string): { status: number; body: unknown } {
    if (path === "/healthz") return { status: 200, body: "ok" };
    if (this.mode === "unauthorized" || headers.authorization !== `Bearer ${this.key}`) {
      return { status: 401, body: { error: "unauthorized" } };
    }
    if (this.mode === "client_too_old") {
      return { status: 426, body: { error: "client too old", min_protocol: 99 } };
    }
    if (path === "/api/version") {
      const base = this.act<Record<string, unknown>>("version");
      if (this.mode === "server_too_old") {
        return { status: 200, body: { ...base, protocol: 1, min_protocol: 0 } };
      }
      return { status: 200, body: base };
    }
    if (path === "/api/bots" && method === "GET") {
      const bots: BotSummary[] = this.bots.map((name) => ({
        name,
        status: "idle",
        state: "idle",
        archived: false,
        paused: false,
        online: true,
        open_tasks: 0,
        active_runs: 0,
        primary_node: "node-1",
      })) as unknown as BotSummary[];
      return { status: 200, body: { bots } };
    }
    if (path === "/api/nodes" && method === "GET") {
      return { status: 200, body: { nodes: [] } };
    }
    if (path.startsWith("/api/refs") && method === "GET") {
      const qs = new URLSearchParams(path.split("?")[1] ?? "");
      const ids = (qs.get("ids") ?? "").split(",").filter(Boolean);
      const refs: ResolvedRef[] = ids.map((id) =>
        id === "task:412"
          ? ({ ref: id, kind: "task", id: "412", title: "Linked task #412", status: "pending", ok: true } as unknown as ResolvedRef)
          : ({ ref: id, kind: "unknown", id, title: id, ok: false } as unknown as ResolvedRef),
      );
      return { status: 200, body: { refs } };
    }
    if (path.startsWith("/api/tasks/412") && method === "GET") {
      return {
        status: 200,
        body: {
          id: 412,
          title: "Linked task #412",
          state: "pending",
          detail: "Sample task for preview modal",
          owner: "bot:ada",
          labels: [],
          repos: [],
          runs: 0,
          created_at: "2026-12-18T08:00:00Z",
          updated_at: "2026-12-18T08:00:00Z",
        },
      };
    }
    if (path.startsWith("/api/tasks/412/events") && method === "GET") {
      return { status: 200, body: { events: [] } };
    }
    if (path.startsWith("/api/tasks/412/runs") && method === "GET") {
      return { status: 200, body: { runs: [] } };
    }
    if (path.startsWith("/api/docs") && method === "GET") {
      const qs = new URLSearchParams(path.split("?")[1] ?? "");
      const docPath = qs.get("path") ?? decodeURIComponent(path.slice("/api/docs/".length).split("?")[0] ?? "");
      const doc = this.docs.get(docPath);
      if (doc) return { status: 200, body: doc };
      return { status: 404, body: { error: "not found" } };
    }
    if (path.startsWith("/api/chats")) {
      const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
      // Thread rename overlay (Stage models thread creation/archive, not title edits).
      if (method === "PATCH" && typeof body.title === "string") {
        const chatId = Number(path.split("/").at(-1));
        const cur = this.chat(chatId);
        if (!cur) return { status: 404, body: { error: `no chat ${chatId}` } };
        this.moreChat.set(chatId, { ...this.moreChat.get(chatId), title: body.title });
        const updated = this.chat(chatId)!;
        this.flushFrames();
        return { status: 200, body: updated };
      }
      // Search query filter on /api/chats (q=...).
      const qs = new URLSearchParams(path.split("?")[1] ?? "");
      const q = qs.get("q");
      let modelPath = path;
      if (q) {
        qs.delete("q");
        const rest = qs.toString();
        modelPath = rest ? `${path.split("?")[0]}?${rest}` : path.split("?")[0]!;
      }
      this.nowMs += 1000;
      this.act("now", { ms: this.nowMs });
      const r = this.act<{ status: number; body: unknown } | null>("ask", {
        who: "owner",
        method,
        path: modelPath,
        body,
      });
      if (!r) return { status: 404, body: { error: `unhandled ${method} ${path}` } };
      this.flushFrames();
      const dressed = this.dress(r.body);
      if (q && r.status === 200 && dressed && typeof dressed === "object" && "chats" in dressed) {
        const needle = q.toLowerCase();
        const filtered = (dressed as { chats: Chat[] }).chats.filter((c) =>
          `${c.title ?? ""} ${c.members.map((m) => m.principal).join(" ")}`.toLowerCase().includes(needle),
        );
        return { status: 200, body: { ...(dressed as object), chats: filtered } };
      }
      return { status: r.status, body: dressed };
    }
    return { status: 200, body: {} };
  }
}

/** Minimal fake recorder for voice recording start/stop-short without MockApi. */
export class TestMic implements Recorder {
  async start() {
    return {
      stop: async () => ({ bytes: new Uint8Array([1, 2, 3]), mime: "audio/webm" }),
      cancel: () => {},
      level: () => 0,
    };
  }
  async devices() {
    return [];
  }
  onDevicesChange() {
    return () => {};
  }
  async pcm(bytes: Uint8Array) {
    return bytes;
  }
}

export type SeededIds = {
  p1: {
    adaChat: number;
    boChat: number;
    botToBotChat: number;
    adaRootWithButtons: number;
    adaRootWithThread: number;
    adaThread: number;
    adaRootForDraft: number;
    adaRootWithEmptyThread: number;
    adaEmptyThread: number;
    boRootWithThread: number;
    boThread: number;
  };
  p2: {
    adaChat: number;
    boChat: number;
    adaRoot: number;
  };
};

/** Full Desktop Main-process harness backed by two `ModelServer` instances. */
export class DesktopChatHarness {
  readonly servers: Record<ProfileId, ModelServer>;
  readonly ids: SeededIds;
  readonly bridge: ClientBridge;
  readonly hub: AxeDataHub;
  readonly ipcBridge: HubIpcBridge;
  readonly mic = new TestMic();
  readonly requests: LoggedRequest[] = [];
  readonly held: HeldCall[] = [];
  private readonly faults: { pattern: RegExp; fault: PendingFault }[] = [];

  activeProfile: ProfileId = "p1";
  connState: ConnState = {
    status: "connecting",
    host: "p1.example.test",
    principal: "",
    capabilities: [],
    serverVersion: "",
    serverProtocol: 0,
    minProtocol: 0,
    maxBlobBytes: null,
  };
  readonly drafts = new Map<string, string>();
  readonly uiStates = new Map<string, unknown>();
  workspaceState: unknown = null;
  openTarget: OpenTarget | null = null;

  private readonly patchListeners = new Set<(patch: ViewPatch) => void>();
  private readonly openTargetListeners = new Set<() => void>();
  private readonly profileListeners = new Set<(s: ProfilesState) => void>();
  private readonly stateListeners = new Set<(s: ConnState) => void>();
  private readonly chatEventListeners = new Set<(e: import("@axe-os/client-core").BridgeEvent) => void>();
  private readonly sender: WebContentsLike;

  constructor() {
    const p1 = new ModelServer("p1", "https://p1.example.test", "key-p1", ["ada", "bo"]);
    const p2 = new ModelServer("p2", "https://p2.example.test", "key-p2", ["ada", "bo"]);
    this.servers = { p1, p2 };

    // Seed p1: two writable bot chats (ada, bo), one read-only bot-to-bot chat,
    // buttons + image attachment, existing threads on BOTH bots (for #978),
    // a clean root for draft threads, and an empty thread for empty-thread reuse.
    const adaChat = p1.makes("owner", "ada").id;
    const boChat = p1.makes("owner", "bo").id;
    const botToBotChat = p1.makes("bot:ada", "bo").id;

    const boRootWithThread = p1.says("bot:bo", boChat, "Hello from bo").id;
    const boThread = p1.openThread(boChat, boRootWithThread, "Bo thread").id;
    p1.says("bot:bo", boThread, "Bo thread reply");
    p1.says("bot:ada", botToBotChat, "Bot sync message");

    const adaRootWithButtons = p1.says("bot:ada", adaChat, "Hello from ada", {
      buttons: true,
      attachments: [{ sha256: "b".repeat(64), name: "shot.png", mime: "image/png" }],
    }).id;
    const adaRootWithThread = p1.says("bot:ada", adaChat, "Ada topic root").id;
    const adaThread = p1.openThread(adaChat, adaRootWithThread, "Ada thread").id;
    p1.says("bot:ada", adaThread, "Ada thread reply");

    const adaRootForDraft = p1.says("bot:ada", adaChat, "Draftable root").id;
    const adaRootWithEmptyThread = p1.says("bot:ada", adaChat, "Empty thread root").id;
    const adaEmptyThread = p1.openThread(adaChat, adaRootWithEmptyThread, "Unused thread").id;

    p1.reads(boChat);
    p1.reads(boThread);
    p1.reads(adaChat);
    p1.reads(adaThread);

    // Seed p2: second profile with its own chats (ada most recent).
    const p2Ada = p2.makes("owner", "ada").id;
    const p2Bo = p2.makes("owner", "bo").id;
    p2.says("bot:bo", p2Bo, "Second profile bo");
    const p2AdaRoot = p2.says("bot:ada", p2Ada, "Second profile hello").id;
    p2.reads(p2Bo);
    p2.reads(p2Ada);

    this.ids = {
      p1: {
        adaChat,
        boChat,
        botToBotChat,
        adaRootWithButtons,
        adaRootWithThread,
        adaThread,
        adaRootForDraft,
        adaRootWithEmptyThread,
        adaEmptyThread,
        boRootWithThread,
        boThread,
      },
      p2: {
        adaChat: p2Ada,
        boChat: p2Bo,
        adaRoot: p2AdaRoot,
      },
    };

    // Seed default workspace with one doc pane containing a task link.
    const ws = createWorkspaceStore();
    ws.getState().openAutoSplitPane({ widgetId: "axe.doc", bindings: { path: "guides/canvas.md" } });
    this.workspaceState = ws.getState().serialize();

    // Wire real ClientBridge -> ModelServers.
    this.bridge = new ClientBridge(
      { serverUrl: p1.origin, bearerToken: p1.key },
      {
        fetch: ((url: string, init: RequestInit) => this.fetch(url, init)) as unknown as typeof fetch,
        openWs: (url, headers) => this.openWs(url, headers),
        timers: {
          setTimeout: (fn, ms) => setTimeout(fn, ms && ms <= 4000 ? Math.min(ms, 5) : ms),
          clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
        },
        clientVersion: VERSION,
        app: { kind: "stable", version: VERSION },
      },
    );

    // Wire real AxeDataHub + HubIpcBridge (as in desktop/src/main/index.ts).
    this.hub = new AxeDataHub({ transport: bridgeTransport(this.bridge), connected: false });
    this.ipcBridge = new HubIpcBridge({ hub: this.hub, flushMs: 0 });
    this.sender = {
      id: 1,
      isDestroyed: () => false,
      send: (channel: string, payload: unknown) => {
        if (channel === CH.hubPatch) {
          for (const cb of [...this.patchListeners]) cb(payload as ViewPatch);
        }
      },
      once: () => {},
      on: () => {},
      removeListener: () => {},
    };

    this.bridge.onState((s) => {
      this.connState = s;
      this.hub.setPrincipal(s.principal);
      this.hub.setConnected(s.status === "connected" || s.status === "reconnecting");
      for (const cb of [...this.stateListeners]) cb(s);
    });
    this.bridge.onEvent((e) => {
      if (e.type !== "notification" && e.type !== "notification_read" && e.type !== "notifications_sync") {
        this.hub.applyEvent(e);
      }
      for (const cb of [...this.chatEventListeners]) cb(e);
    });
    void this.bridge.configure({ serverUrl: p1.origin, bearerToken: p1.key });
  }

  get server(): ModelServer {
    return this.servers[this.activeProfile];
  }

  private serverForUrl(url: string): ModelServer | undefined {
    for (const id of PROFILE_IDS) {
      if (url.startsWith(`${this.servers[id].origin}/`)) return this.servers[id];
    }
    return undefined;
  }

  private openWs(url: string, headers: Record<string, string>): WsLike {
    const httpUrl = url.replace(/^ws/, "http");
    const srv = this.serverForUrl(httpUrl);
    if (!srv) throw new Error(`unknown ws url: ${url}`);
    return srv.openSocket(url, headers);
  }

  private async fetch(url: string, init: RequestInit): Promise<{ ok: boolean; status: number; text: () => Promise<string> }> {
    const srv = this.serverForUrl(url);
    if (!srv) throw new TypeError(`unknown server ${url}`);
    const method = (init.method ?? "GET").toUpperCase();
    const path = url.slice(srv.origin.length);
    const headers = (init.headers ?? {}) as Record<string, string>;
    const rawBody = typeof init.body === "string" ? init.body : undefined;
    this.requests.push({ profile: srv.profileId, method, path, body: rawBody ? JSON.parse(rawBody) : undefined });

    if (srv.mode === "offline") throw new TypeError("Network request failed");

    const idx = this.faults.findIndex((f) => f.pattern.test(`${method} ${path}`));
    const pending = idx >= 0 ? this.faults.splice(idx, 1)[0]!.fault : null;

    if (pending?.kind === "lose") throw new TypeError("Network request failed");
    if (pending?.kind === "status") {
      return { ok: false, status: pending.status, text: async () => JSON.stringify({ error: pending.error }) };
    }
    if (pending?.kind === "hold") {
      return new Promise((resolve, reject) => {
        const entry: HeldCall = {
          method,
          path,
          body: rawBody ?? "",
          profile: srv.profileId,
          release: () => {
            const i = this.held.indexOf(entry);
            if (i >= 0) this.held.splice(i, 1);
            const r = srv.handleHttp(method, path, headers, rawBody);
            resolve({ ok: r.status >= 200 && r.status < 300, status: r.status, text: async () => (typeof r.body === "string" ? r.body : JSON.stringify(r.body)) });
          },
          fail: (status, error) => {
            const i = this.held.indexOf(entry);
            if (i >= 0) this.held.splice(i, 1);
            resolve({ ok: false, status, text: async () => JSON.stringify({ error }) });
          },
          drop: () => {
            const i = this.held.indexOf(entry);
            if (i >= 0) this.held.splice(i, 1);
            reject(new TypeError("Network request failed"));
          },
        };
        this.held.push(entry);
        init.signal?.addEventListener("abort", () => {
          const i = this.held.indexOf(entry);
          if (i >= 0) this.held.splice(i, 1);
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        });
      });
    }

    const r = srv.handleHttp(method, path, headers, rawBody);
    if (pending?.kind === "lose-answer") {
      throw new TypeError("Network request failed");
    }
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      text: async () => (typeof r.body === "string" ? r.body : JSON.stringify(r.body)),
    };
  }

  /** Fault injection helpers. */
  holdNext(pattern: RegExp) {
    this.faults.push({ pattern, fault: { kind: "hold" } });
  }

  failNext(pattern: RegExp, status: number, error: string, count = 1) {
    for (let i = 0; i < count; i++) this.faults.push({ pattern, fault: { kind: "status", status, error } });
  }

  loseNext(pattern: RegExp, count = 1) {
    for (let i = 0; i < count; i++) this.faults.push({ pattern, fault: { kind: "lose" } });
  }

  dropNextAnswer(pattern: RegExp) {
    this.faults.push({ pattern, fault: { kind: "lose-answer" } });
  }

  setServerMode(mode: FaultMode) {
    this.server.mode = mode;
    if (mode === "ok") {
      void this.bridge.retry();
    } else {
      this.server.dropSockets(mode === "unauthorized" ? 4401 : 1006);
      void this.bridge.retry();
    }
  }

  triggerReconnect() {
    this.server.dropSockets(1006);
  }

  clickNotification(target: OpenTarget) {
    this.openTarget = target;
    for (const cb of [...this.openTargetListeners]) cb();
  }

  profilesState(): ProfilesState {
    return {
      profiles: PROFILE_IDS.map((id) => ({
        id,
        name: id === "p1" ? "Primary" : "Secondary",
        createdAt: "2026-12-18T08:00:00Z",
        server: { mode: "remote" as const, url: this.servers[id].origin, hasKey: true },
        node: { enabled: false, hasKey: false },
        client: { companionSide: "right" as const, sideWidth: 380, railWidth: 260 },
        setupDone: true,
      })),
      activation: {
        activeId: this.activeProfile,
        phase: "ready",
        server: { status: "external" },
        node: { status: "off" },
      },
      app: { ...DEFAULT_APP },
      edge: false,
      keyStore: "keychain",
    } as unknown as ProfilesState;
  }

  async switchProfile(id: ProfileId) {
    if (id === this.activeProfile) return;
    this.activeProfile = id;
    this.hub.setConnected(false);
    this.hub.reset();
    const srv = this.servers[id];
    void this.bridge.configure({ serverUrl: srv.origin, bearerToken: srv.key });
    const next = this.profilesState();
    for (const cb of [...this.profileListeners]) cb(next);
  }

  draftKey(profile: ProfileId, chatId: number) {
    return `${profile}\u0000owner\u0000${chatId}`;
  }

  /** Builds the thin `AxeApi` wired to real `ClientBridge` + `AxeDataHub` + `HubIpcBridge`. */
  api(): AxeApi {
    const noop = () => () => {};
    const okNull = async () => ({ ok: true as const, value: null });
    return {
      getState: async () => this.connState,
      onState: (cb) => {
        this.stateListeners.add(cb);
        return () => this.stateListeners.delete(cb);
      },
      onChatEvent: (cb) => {
        this.chatEventListeners.add(cb);
        return () => this.chatEventListeners.delete(cb);
      },
      hubSubscribe: async (spec) => this.ipcBridge.subscribe(this.sender, spec),
      hubUnsubscribe: (subId) => void this.ipcBridge.unsubscribe(this.sender.id, subId),
      hubSetPaused: (subId, paused) => void this.ipcBridge.setPaused(this.sender.id, subId, paused),
      hubTouch: (scope, opts) => this.ipcBridge.touch(scope, opts),
      hubAction: (action) => this.ipcBridge.action(action),
      hubResync: async (subId) => this.ipcBridge.resync(this.sender.id, subId),
      onHubPatch: (cb) => {
        this.patchListeners.add(cb);
        return () => this.patchListeners.delete(cb);
      },
      getWorkspace: async () => this.workspaceState,
      setWorkspace: (state) => {
        this.workspaceState = state;
      },
      getUiState: async () => this.uiStates.get(this.activeProfile) ?? null,
      setUiState: (state) => {
        this.uiStates.set(this.activeProfile, state);
      },
      getLayouts: async () => null,
      setLayouts: okNull,
      retry: async () => {
        await this.bridge.retry();
        return { ok: true as const, value: null };
      },
      listChats: () => this.bridge.listChats(),
      pageChats: (q) => this.bridge.pageChats(q),
      pairChat: (bot) => this.bridge.pairChat(bot),
      listBots: () => this.bridge.listBots(),
      createBot: async () => ({ ok: false as const, status: 501, error: "not implemented" }),
      listNodes: () => this.bridge.listNodes(),
      getRuntimes: async () => ({ ok: true as const, value: { runtimes: [] } as never }),
      addRuntime: async () => ({ ok: false as const, status: 501, error: "not implemented" }),
      installRuntime: okNull,
      loginRuntime: async () => ({ ok: false as const, status: 501, error: "not implemented" }),
      submitForm: async () => ({ ok: false as const, status: 501, error: "not implemented" }),
      getForm: async () => ({ ok: false as const, status: 404, error: "not found" }),
      getPlacement: async () => ({ ok: true as const, value: {} }),
      listMessages: (chatId, q) => this.bridge.listMessages(chatId, q),
      sendMessage: (m) => this.bridge.sendMessage(m),
      editMessage: (chatId, msgId, body) => this.bridge.editMessage(chatId, msgId, body),
      openThread: (chatId, msgId) => this.bridge.openThread(chatId, msgId),
      pressButton: (chatId, msgId, data, key) => this.bridge.pressButton(chatId, msgId, data, key),
      markRead: (chatId, seq) => this.bridge.markRead(chatId, seq),
      uploadBlob: async () => ({ ok: false as const, status: 501, error: "not implemented" }),
      getDraft: async (chatId) => this.drafts.get(this.draftKey(this.activeProfile, chatId)) ?? "",
      setDraft: (chatId, text) => {
        const k = this.draftKey(this.activeProfile, chatId);
        if (text) this.drafts.set(k, text);
        else this.drafts.delete(k);
      },
      resolveRefs: (refs) => this.bridge.resolveRefs(refs),
      transcribe: async () => ({ ok: true as const, value: { text: "", durationMs: 0, model: "test" } as never }),
      cancelTranscribe: okNull,
      startLive: okNull,
      liveAudio: () => {},
      endLive: async () => ({ ok: true as const, value: { text: "", durationMs: 0, model: "test" } as never }),
      onLiveText: noop,
      onWindowClosed: noop,
      getLocalStt: async () => ({
        ok: true as const,
        value: localStt(
          {
            configured: null,
            active: "sensevoice-small",
            default: "sensevoice-small",
            models: [{ id: "sensevoice-small", label: "SenseVoice", blurb: "Fast", sizeBytes: 1, languages: ["en"], status: "installed" }],
          },
          null,
        ),
      }),
      onLocalStt: noop,
      installLocalStt: okNull,
      cancelLocalStt: okNull,
      removeLocalStt: okNull,
      getNodeStt: async () => ({ ok: false as const, status: 404, error: "none" }),
      setNodeStt: async () => ({ ok: false as const, status: 404, error: "none" }),
      installNodeStt: okNull,
      cancelNodeStt: okNull,
      removeNodeStt: okNull,
      openPortal: okNull,
      docComment: async () => ({ ok: false as const, status: 501, error: "not implemented" }),
      openExternal: okNull,
      copyText: okNull,
      linkMenu: async () => ({ ok: true as const, value: null }),
      blobUrl: (sha) => `axe-blob://${sha}`,
      blobText: async () => ({ ok: false as const, status: 404, error: "none" }),
      htmlFrameUrl: () => undefined,
      getProfiles: async () => this.profilesState(),
      onProfiles: (cb) => {
        this.profileListeners.add(cb);
        return () => this.profileListeners.delete(cb);
      },
      createProfile: async () => ({ ok: false as const, status: 501, error: "not implemented" }),
      startSetup: okNull,
      finishSetup: okNull,
      pickFolder: async () => ({ ok: true as const, value: { path: null } }),
      updateProfile: async (id) => ({
        ok: true as const,
        value: this.profilesState().profiles.find((p) => p.id === id)!,
      }),
      deleteProfile: okNull,
      switchProfile: async (id) => {
        await this.switchProfile(id as ProfileId);
        return { ok: true as const, value: this.profilesState().activation };
      },
      restartDaemons: async () => ({ ok: true as const, value: this.profilesState().activation }),
      getPairing: async () => ({ ok: true as const, value: null }),
      onPairing: noop,
      dismissPairing: okNull,
      connectPairing: async () => ({ ok: false as const, status: 501, error: "not implemented" }),
      testConnection: async () => ({ ok: false as const, status: 501, error: "not implemented" }),
      detectLocalServer: async () => ({ ok: true as const, value: { running: false } }),
      setAppSettings: async () => ({ ok: true as const, value: this.profilesState().app }),
      revealDir: okNull,
      getCli: async () => ({ ok: true as const, value: { entries: [], bundled: null } as never }),
      installCli: async () => ({ ok: false as const, status: 501, error: "not implemented" }),
      repairCli: async () => ({ ok: false as const, status: 501, error: "not implemented" }),
      copyShellEnv: async () => ({ ok: true as const, value: { text: "" } }),
      copyPathLine: async () => ({ ok: true as const, value: { text: "" } }),
      getUpdates: async () => ({ status: "idle" } as never),
      onUpdates: noop,
      checkUpdates: async () => ({ ok: true as const, value: { status: "idle" } as never }),
      downloadUpdate: okNull,
      installUpdate: okNull,
      setViewing: (chatIds) => this.hub.setViewing(chatIds),
      onOpenTarget: (cb) => {
        this.openTargetListeners.add(cb);
        return () => this.openTargetListeners.delete(cb);
      },
      takeOpenTarget: async (_profileId, connected) => {
        if (!this.openTarget) return { ok: true as const, value: null };
        if (this.openTarget.kind === "ref" && !connected) return { ok: true as const, value: null };
        const t = this.openTarget;
        this.openTarget = null;
        return { ok: true as const, value: t };
      },
      onOpenSettings: noop,
      onRcCall: noop,
      rcReply: () => {},
      rcState: () => {},
      getRcDrive: async () => ({ active: false, consent: null, undo: null, leases: [], questions: [], drivers: [] } as never),
      onRcDrive: noop,
      rcRespondConsent: okNull,
      rcTakeOver: okNull,
      rcTour: okNull,
      rcResume: okNull,
      rcUndo: okNull,
      rcHumanInput: () => {},
      rcAnswer: okNull,
      rcAnswerTyping: () => {},
      notificationOffer: async () => ({ ok: true as const, value: { offer: false } }),
      enableNotifications: okNull,
      getNotificationRules: async () => ({ ok: true as const, value: { subscriptions: [], sinks: [] } }),
      setNotificationRule: async () => ({ ok: false as const, status: 501, error: "not implemented" }),
      removeNotificationRule: okNull,
      setNotificationSink: async () => ({ ok: false as const, status: 501, error: "not implemented" }),
      openNotificationSettings: okNull,
      telemetry: () => {},
      privacy: {
        state: async () => ({
          basic: false,
          usage: false,
          serverMax: "off" as const,
          blocked: "do_not_track" as const,
          macMax: "off" as const,
          notice: false,
          question: null,
          crashed: false,
          lastSent: null,
          specUrl: "",
        }),
        set: async () => ({ ok: false as const, status: 501, error: "not implemented" }),
        told: async () => ({ ok: false as const, status: 501, error: "not implemented" }),
        sample: async () => [],
        recorded: async () => ({ ok: true as const, value: { lines: [], total: 0, dir: "" } }),
        open: async () => ({ ok: false as const, status: 501, error: "not implemented" }),
        keep: async () => ({ ok: false as const, status: 501, error: "not implemented" }),
        issue: async () => ({ ok: false as const, status: 501, error: "not implemented" }),
        reports: async () => ({ ok: true as const, value: [] }),
        remove: okNull,
        error: () => {},
        onReport: noop,
      },
    };
  }

  dispose() {
    for (const h of [...this.held]) h.drop();
    this.ipcBridge.dispose();
    this.bridge.stop();
    this.hub.dispose();
  }
}
