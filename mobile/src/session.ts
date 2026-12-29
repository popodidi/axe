/**
 * The app's one connection: the saved server, the link to it, and the data hub
 * the screens read. The hub runs in the app's own process, as in Desktop's
 * main process. In the background the socket closes; on return the link asks
 * for the messages since the last one seen.
 */
import { ServerLink, type ConnState } from "@axe-os/client-core";
import { AxeDataHub, type HubEvent } from "@axe-os/data-hub";
import * as SecureStore from "expo-secure-store";
import { AppState, type AppStateStatus } from "react-native";
import { version } from "../package.json";
import { openSocket } from "./socket";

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
    this.snapshot = { ready: false, server: null, conn: this.link.state };
    this.link.onState((conn) => {
      this.hub.setPrincipal(conn.principal);
      this.hub.setConnected(conn.status === "connected" || conn.status === "reconnecting");
      this.set({ conn });
    });
    this.link.onEvent((e) => {
      if (HUB_EVENTS.has(e.type)) this.hub.applyEvent(e as HubEvent);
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

  private async alive() {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 5_000);
    try {
      return (await safeFetch(`${this.link.serverUrl}/healthz`, { method: "GET", headers: {}, signal: ac.signal })).ok;
    } catch {
      return false;
    } finally {
      clearTimeout(t);
    }
  }

  /** Reads the saved server and connects to it; then follows the app in and out of the background. */
  async open() {
    const server = readServer(await SecureStore.getItemAsync(STORE, KEEP).catch(() => null));
    this.set({ ready: true, server });
    if (server) this.use(server);
    AppState.addEventListener("change", (s) => this.onAppState(s));
  }

  private use(server: Server) {
    this.hub.setConnected(false);
    this.hub.reset();
    void this.link.configure({ serverUrl: server.url, bearerToken: server.key });
  }

  async connect(server: Server) {
    await SecureStore.setItemAsync(STORE, JSON.stringify(server), KEEP);
    this.set({ server });
    this.use(server);
  }

  /** Forgets the server and its key. */
  async disconnect() {
    await SecureStore.deleteItemAsync(STORE, KEEP);
    this.link.stop();
    this.hub.setConnected(false);
    this.hub.reset();
    this.set({ server: null });
  }

  retry = () => void this.link.retry();

  onAppState(s: AppStateStatus) {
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
