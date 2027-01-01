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
import { AxeDataHub, type HubAction, type HubEvent } from "@axe-os/data-hub";
import * as SecureStore from "expo-secure-store";
import { flagsOf } from "@axe-os/api-types";
import { Alert, AppState, type AppStateStatus } from "react-native";
import { speech } from "../modules/dictation";
import { version } from "../package.json";
import { Dictation } from "./dictation";
import { forgetFiles } from "./files-kept";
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

const HUB_EVENTS = new Set<string>([
  "resync",
  "topics_changed",
  "message",
  "message_updated",
  "message_deleted",
  "chat_changed",
  "chat_removed",
  "thread_created",
  "read_cursor_updated",
  "context_state_changed",
] satisfies HubEvent["type"][]);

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
    this.hub = new AxeDataHub({ transport: this.link, connected: false });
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
    this.snapshot = { ready: false, server: null, conn: this.link.state };
    this.link.onState((conn) => {
      // Connected again: another key, or a newer server.
      const back = conn.status === "connected" && this.snapshot.conn.status !== "connected";
      if (back) this.refused.forget(SERVER);
      this.hub.setPrincipal(conn.principal);
      this.hub.setConnected(conn.status === "connected" || conn.status === "reconnecting");
      this.set({ conn });
      if (back) this.catchUp();
    });
    this.link.onEvent((e) => {
      if (HUB_EVENTS.has(e.type)) this.hub.applyEvent(e as HubEvent);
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
   * is dead and says nothing. So it is asked for its newest messages, and one
   * that still has not come over the socket a moment later never will.
   */
  private async alive(): Promise<Sign> {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 5_000);
    const r = await this.link.pageChats({ limit: 5 }, ac.signal);
    clearTimeout(t);
    if (!r.ok) return "silent";
    const newest = Math.max(0, ...r.value.chats.map((c) => c.last_message ?? 0));
    if (newest <= this.link.lastMessageId) return "alive";
    await new Promise((done) => setTimeout(done, SETTLE_MS));
    return newest <= this.link.lastMessageId ? "alive" : "behind";
  }

  /** Reads the saved server and connects to it; then follows the app in and out of the background. */
  async open() {
    forgetFiles();
    const server = readServer(await SecureStore.getItemAsync(STORE, KEEP).catch(() => null));
    this.writing.sweep();
    this.set({ ready: true, server });
    if (server) this.use(server);
    AppState.addEventListener("change", (s) => this.onAppState(s));
  }

  private use(server: Server) {
    this.presses.forget();
    this.pins.forget();
    this.hub.setConnected(false);
    this.hub.reset();
    void this.link.configure({ serverUrl: server.url, bearerToken: server.key });
  }

  async connect(server: Server) {
    await SecureStore.setItemAsync(STORE, JSON.stringify(server), KEEP);
    this.set({ server });
    this.use(server);
  }

  /** Forgets the server, its key, what was written for it and the files opened from it. */
  async disconnect() {
    this.dictation.leave();
    if (this.snapshot.server) this.writing.forget(this.snapshot.server.url);
    forgetFiles();
    await SecureStore.deleteItemAsync(STORE, KEEP);
    this.pins.forget();
    this.link.stop();
    this.hub.setConnected(false);
    this.hub.reset();
    this.set({ server: null });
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

  retry = () => void this.link.retry();

  onAppState(s: AppStateStatus) {
    if (s === "background") this.dictation.leave();
    if (s !== "active") this.writing.flush();
    // `inactive` is a glance at the app switcher or a system prompt: the socket stays.
    if (s === "background" && !this.away) {
      this.away = true;
      if (this.snapshot.server) this.link.pause();
    } else if (s === "active" && this.away) {
      this.away = false;
      if (this.snapshot.server && this.snapshot.conn.status !== "unauthorized") void this.link.start();
    }
  }
}

export const session = new Session();
