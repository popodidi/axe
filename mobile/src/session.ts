/**
 * The app's one connection: the saved server, the link to it, and the data hub
 * the screens read. The hub runs in the app's own process, as in Desktop's
 * main process. In the background the socket closes; on return the link asks
 * for the messages since the last one seen.
 */
import { ServerLink, type ConnState } from "@axe-os/client-core";
import type { DocCommentWrite } from "@axe-os/client-core/doc-comments";
import { botWrites } from "@axe-os/client-core/bot-manage";
import { refusals } from "@axe-os/client-core/writes";
import { AxeDataHub, type HubAction, type HubStore, type StoreUsage, type SyncState } from "@axe-os/data-hub";
import * as SecureStore from "expo-secure-store";
import { flagsOf } from "@axe-os/api-types";
import { Alert, AppState, type AppStateStatus } from "react-native";
import { speech } from "../modules/dictation";
import { isMeteredNetwork, watchNetwork, type NetworkEvent } from "../modules/network";
import { version } from "../package.json";
import { Dictation } from "./dictation";
import { dropKeptFile, forgetFiles, keptFile, setFileStore, sweepTempFiles } from "./files-kept";
import { SqliteHubStore } from "./hub-store";
import { leftOver } from "./pick";
import { Pins } from "./pins";
import { Presses } from "./presses";
import { openSocket, type Sign } from "./socket";
import { store } from "./store";
import { Attachments, type Upload } from "./attachments";
import { Writing } from "./writing";

/** `url` has the scheme it answered with: `http:` only after the person allowed it, so HTTPS never falls back. */
export type Server = { url: string; key: string };

export type SessionState = {
  /** The saved server was read. */
  ready: boolean;
  server: Server | null;
  conn: ConnState;
  sync: SyncState;
};

const STORE = "axe.server";
const KEEP: SecureStore.SecureStoreOptions = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };

/** A reply never sends the key on to another address. */
export const safeFetch = ((url: string, init: RequestInit) => fetch(url, { ...init, redirect: "error" })) as unknown as (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal },
) => Promise<Response>;

/** The one server the app is connected to, for `refusals`. */
export const SERVER = "server";

/** How long a message may take over the socket after the server has it. */
const SETTLE_MS = 2_000;

/** Android asks for the microphone without a reason. */
const explain = () =>
  new Promise<boolean>((done) =>
    Alert.alert(
      "Dictate messages",
      "Axe needs the microphone to write down what you say. Your phone turns the speech into text itself: no recording leaves it.",
      [
        { text: "Not now", style: "cancel", onPress: () => done(false) },
        { text: "Continue", onPress: () => done(true) },
      ],
      { cancelable: true, onDismiss: () => done(false) },
    ),
  );

/** The system's question hides the app; it is back a moment after the answer. */
async function inFront() {
  for (let i = 0; i < 20 && AppState.currentState === "background"; i++) await new Promise((r) => setTimeout(r, 50));
  return AppState.currentState !== "background";
}

export function readServer(text: string | null): Server | null {
  if (!text) return null;
  try {
    const v = JSON.parse(text) as Partial<Server> | null;
    return v && typeof v.url === "string" && /^https?:\/\//.test(v.url) && typeof v.key === "string" ? { url: v.url, key: v.key } : null;
  } catch {
    return null;
  }
}

export class Session {
  private readonly link: ServerLink;
  readonly hub: AxeDataHub;
  readonly attachments: Attachments;
  readonly writing: Writing;
  readonly dictation: Dictation;
  readonly presses: Presses;
  readonly pins: Pins;
  /** What the server refused for good: the actions that are off, or not shown. */
  readonly refused = refusals(botWrites);
  private listeners = new Set<() => void>();
  private snapshot: SessionState;
  private away = false;
  private hubStore: HubStore | null = null;
  private wsEvents = 0;

  constructor() {
    this.link = new ServerLink(
      { serverUrl: "" },
      {
        fetch: safeFetch,
        openWs: (url, headers) => openSocket(url, headers, () => this.alive()),
        client: "axe_mobile_app",
        clientVersion: version,
      },
    );
    this.hub = new AxeDataHub({
      link: this.link,
      pauseInBackground: true,
      connected: false,
      metered: isMeteredNetwork(),
      prefetchFile: async (sha256, name, size, signal) => {
        await keptFile(sha256, name, () => this.file(sha256, signal), size);
      },
    });
    this.attachments = new Attachments(store, this.upload, () => this.link.state.maxBlobBytes);
    this.writing = new Writing(
      store,
      () => ({ server: this.snapshot.server?.url ?? "", principal: this.link.state.principal }),
      (chatId, text, attachments, idempotencyKey, replyTo) => this.hub.action({ type: "sendMessage", chatId, text, attachments, idempotencyKey, replyTo }),
      (chatId, text, attachments, idempotencyKey, replyTo) => this.hub.action({ type: "startThread", chatId, text, attachments, idempotencyKey, replyTo }),
      this.attachments,
    );
    this.dictation = new Dictation({ speech, writing: this.writing, store, explain, inFront });
    this.presses = new Presses((m, data, idempotencyKey) => this.hub.action({ type: "pressButton", chatId: m.chat_id, msgId: m.id, data, idempotencyKey }));
    this.pins = new Pins(async (c) => {
      const r = await this.hub.action(
        c.do === "add" ? { type: "addPin", item: c.item, size: c.size } : c.do === "size" ? { type: "setPin", item: c.item, size: c.size } : c.do === "move" ? { type: "setPin", item: c.item, before: c.before } : { type: "removePin", item: c.item },
      );
      // The list here may be older than the one it was refused on.
      if (!r.ok) this.hub.touch("pins", { force: true });
      return r;
    });
    this.snapshot = { ready: false, server: null, conn: this.link.state, sync: this.hub.getSyncState() };
    this.hub.subscribeSync((sync) => this.set({ sync }));
    this.link.onState((conn) => {
      // Connected again: another key, or a newer server.
      const back = conn.status === "connected" && this.snapshot.conn.status !== "connected";
      if (back) {
        this.refused.forget(SERVER);
        this.saveServerFacts(conn);
      }
      if (conn.status === "unauthorized" && this.snapshot.conn.status !== "unauthorized") {
        // Key was revoked: delete local store and cached files immediately.
        this.destroyStore();
        forgetFiles();
        this.hub.reset();
      }
      this.set({ conn });
      if (back) this.catchUp();
    });
    this.link.onEvent((e) => {
      if (e.type !== "resync") this.wsEvents++;
      if (e.type === "message" && flagsOf(e.message).idempotency_key) this.writing.arrived(e.chat_id, [e.message]);
    });
  }

  getState = () => this.snapshot;

  subscribe = (cb: () => void) => {
    this.listeners.add(cb);
    return () => void this.listeners.delete(cb);
  };

  private set(patch: Partial<SessionState>) {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const cb of this.listeners) cb();
  }

  /**
   * Whether the socket still delivers. The server answering is not enough:
   * after a change of network it does, over a new connection, while the socket
   * is dead and says nothing. So it is asked for its newest chats, and if a
   * message or a chat's status (e.g. `queued` -> `working` after `bot_claim`)
   * still has not caught up a moment later, the socket is behind.
   */
  private async alive(): Promise<Sign> {
    const eventsBefore = this.wsEvents;
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 5_000);
    const r = await this.link.pageChats({ limit: 5 }, ac.signal);
    clearTimeout(t);
    if (!r.ok) return "silent";
    const newest = Math.max(0, ...r.value.chats.map((c) => c.last_message ?? 0));
    const statusBehind = () =>
      r.value.chats.some((c) => {
        const local = this.hub.getChat(c.id);
        return local !== undefined && local.status !== c.status;
      });
    if (newest <= this.link.lastMessageId && !statusBehind()) return "alive";
    await new Promise((done) => setTimeout(done, SETTLE_MS));
    if (newest > this.link.lastMessageId) return "behind";
    // Messages are up to date, so the socket may still be alive (e.g. a prior
    // `GET /api/chats` timed out). Refresh chats and runs instead of tearing
    // down a working socket.
    if (this.wsEvents === eventsBefore && statusBehind()) {
      this.hub.touch("chats", { force: true, immediate: true });
      this.hub.touch("runs", { force: true, immediate: true });
    }
    return "alive";
  }

  /** Reads the saved server and connects to it; then follows the app in and out of the background. */
  async open() {
    sweepTempFiles();
    const server = readServer(await SecureStore.getItemAsync(STORE, KEEP).catch(() => null));
    this.writing.sweep();
    if (server) this.use(server);
    this.set({ ready: true, server });
    AppState.addEventListener("change", (s) => this.onAppState(s));
    this.hub.setMetered(isMeteredNetwork());
    watchNetwork((ev) => {
      this.hub.setMetered(ev.metered);
      if (this.snapshot.server) this.hub.networkChanged(ev);
    });
  }

  private openStore(server: Server) {
    if (this.hubStore && this.hubStore.server === server.url) return;
    if (this.hubStore) {
      this.hub.setStore(null);
      setFileStore(null);
      this.hubStore.close?.();
      this.hubStore = null;
    }
    try {
      const next = SqliteHubStore.open(server.url);
      this.hubStore = next;
      setFileStore(next);
      this.hub.setStore(next);
    } catch {
      // If SQLite cannot open (e.g. disk full), the app still runs in memory.
    }
  }

  private destroyStore() {
    const old = this.hubStore;
    this.hubStore = null;
    this.hub.setStore(null);
    setFileStore(null);
    if (old) {
      try {
        for (const sha of old.destroy()) dropKeptFile(sha);
      } catch {
        // Non-fatal.
      }
    }
  }

  private saveServerFacts(conn: ConnState) {
    if (!this.hubStore) return;
    try {
      const json = JSON.stringify({
        capabilities: conn.capabilities,
        serverVersion: conn.serverVersion,
        serverProtocol: conn.serverProtocol,
        minProtocol: conn.minProtocol,
        maxBlobBytes: conn.maxBlobBytes,
      });
      const now = Date.now();
      this.hubStore.putView({
        key: "server.facts",
        kind: "server.facts",
        seen: null,
        readAt: now,
        usedAt: now,
        bytes: json.length,
        json,
      });
    } catch {
      // Non-fatal.
    }
  }

  private readServerFacts() {
    if (!this.hubStore) return undefined;
    try {
      const v = this.hubStore.getView("server.facts");
      const messageAt = this.hubStore.getMeta()?.messageAt ?? 0;
      if (!v) return messageAt > 0 ? { messageAt } : undefined;
      const parsed = JSON.parse(v.json) as {
        principal?: string;
        capabilities?: string[];
        serverVersion?: string;
        serverProtocol?: number;
        minProtocol?: number;
        maxBlobBytes?: number | null;
      };
      return { ...parsed, messageAt };
    } catch {
      return undefined;
    }
  }

  private use(server: Server) {
    this.presses.forget();
    this.pins.forget();
    this.hub.setConnected(false);
    this.hub.reset();
    this.openStore(server);
    void this.link.configure({ serverUrl: server.url, bearerToken: server.key, savedFacts: this.readServerFacts() });
  }

  async connect(server: Server) {
    const prev = this.snapshot.server;
    if (!prev || prev.url !== server.url || prev.key !== server.key) {
      // Signing into a different server or with a different key: drop any prior
      // cached store (including any leftover store for the target URL from a
      // previous key) so permissions and cursors never mix across keys.
      this.destroyStore();
      try {
        for (const sha of SqliteHubStore.open(server.url).destroy()) dropKeptFile(sha);
      } catch {
        // Non-fatal.
      }
      forgetFiles();
    }
    await SecureStore.setItemAsync(STORE, JSON.stringify(server), KEEP);
    this.set({ server });
    this.use(server);
  }

  /** Forgets the server, its key, what was written for it, the local store and the files opened from it. */
  async disconnect() {
    this.dictation.leave();
    if (this.snapshot.server) this.writing.forget(this.snapshot.server.url);
    this.destroyStore();
    forgetFiles();
    await SecureStore.deleteItemAsync(STORE, KEEP);
    this.pins.forget();
    this.link.stop();
    this.hub.setConnected(false);
    this.hub.reset();
    this.set({ server: null });
  }

  /** Bytes currently used by the local store (text + cached files). */
  storageUsage(): StoreUsage {
    try {
      return this.hubStore?.usage() ?? { textBytes: 0, fileBytes: 0, totalBytes: 0 };
    } catch {
      return { textBytes: 0, fileBytes: 0, totalBytes: 0 };
    }
  }

  /** Clears cached server data and files while keeping unsent messages and drafts. */
  clearCache() {
    this.hub.flushStore();
    if (this.hubStore) {
      try {
        for (const sha of this.hubStore.clear()) dropKeptFile(sha);
      } catch {
        // Non-fatal.
      }
    }
    forgetFiles();
    this.hub.reset();
  }

  /** Changes a bot. Nothing is sent without the connection, or later; why it was refused is thrown in plain words (`Refusal`). */
  change = <T = unknown>(action: HubAction) => this.refused.send<T>(SERVER, this.snapshot.conn.status !== "connected", (a) => this.hub.action(a), action);

  /** A stored file's bytes, as they come. */
  file(sha256: string, signal: AbortSignal) {
    const { server } = this.snapshot;
    if (!server) return Promise.reject(new Error("Not connected"));
    return fetch(`${server.url}/api/blobs/${sha256}`, { headers: { authorization: `Bearer ${server.key}` }, redirect: "error", signal });
  }

  /** The server is there again, or for the first time since the app started. */
  private catchUp() {
    this.writing.resume();
    if (this.asked) return;
    this.asked = true;
    void leftOver(store).then((left) => left && this.writing.addFiles(left.box, left.picked));
  }
  private asked = false;

  /** Sends a file from the phone's own storage: the system reads it, however large. */
  private upload: Upload = async (file, mime, signal, onPart) => {
    const { server } = this.snapshot;
    if (!server) throw new Error("Not connected");
    return file.upload(`${server.url}/api/blobs`, {
      headers: { authorization: `Bearer ${server.key}`, "content-type": mime },
      // The system's own background uploads would wait for a lost network without a word.
      sessionType: "foreground",
      signal,
      onProgress: ({ bytesSent, totalBytes }) => onPart(totalBytes > 0 ? bytesSent / totalBytes : 0),
    });
  };

  async comment(write: Exclude<DocCommentWrite, { op: "ask" }>) {
    if (this.snapshot.conn.status !== "connected") return "Not connected";
    const result = await this.link.docComment(write);
    if (!result.ok) return result.error;
    if (!result.value || !("path" in result.value)) return "The server did not confirm the change.";
    this.hub.refreshDocComments(result.value.path);
    return null;
  }

  goalProgress = (name: string, signal: AbortSignal) => this.link.goalProgress(name, signal);
  desktops = (signal?: AbortSignal) => this.link.listDesktops(signal);
  openOnDesktop = (clientId: string, target: string) => this.link.openOnDesktop(clientId, target);

  retry = () => this.hub.retry();

  networkChanged = (ev?: NetworkEvent) => {
    if (ev) this.hub.setMetered(ev.metered);
    if (this.snapshot.server) this.hub.networkChanged(ev);
  };

  onAppState(s: AppStateStatus) {
    if (s === "background") this.dictation.leave();
    if (s !== "active") this.writing.flush();
    // `inactive` is a glance at the app switcher or a system prompt: the socket stays.
    if (s === "background" && !this.away) {
      this.away = true;
      if (this.snapshot.server) {
        this.hub.setForeground(false);
        try {
          for (const sha of this.hubStore?.prune() ?? []) dropKeptFile(sha);
        } catch {
          // Non-fatal.
        }
      }
    } else if (s === "active" && this.away) {
      this.away = false;
      if (this.snapshot.server) this.hub.setForeground(true);
    }
  }
}

export const session = new Session();
