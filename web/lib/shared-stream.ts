// One server change stream (`/api/stream`) for every visible dashboard tab of
// a browser (task 2301). Each EventSource holds an HTTP/1.1 connection, and a
// browser allows six per host, so a stream per tab left the seventh axe tab
// (and every other request to the host) waiting forever.
//
// Visible tabs elect a leader over a BroadcastChannel: the leader holds the
// only EventSource, beats every BEAT_MS and relays each change. A tab that
// hears no beat for LEASE_MS takes over; of two leaders the lower id keeps
// it. Web Locks would elect more simply but need a secure context, and the
// portal is served over plain HTTP. A hidden tab holds no stream and does
// not reload: it reloads once when shown again. A stream that opens again
// after an error reloads every tab once (changes in the gap were never sent),
// and one an HTTP error closed (a proxy's 503) is reopened after REOPEN_MS.

export type StreamStatus = "connecting" | "live" | "reconnecting" | "hidden";

export const BEAT_MS = 1000;
export const LEASE_MS = 3000;
/** How long a new tab listens for a leader before leading itself. */
export const HELLO_MS = 300;
/**
 * After an HTTP error (a proxy's 502/503 while the server restarts) an
 * EventSource closes for good instead of retrying; the leader opens a new
 * one after this long (followers and the leader poll meanwhile).
 */
export const REOPEN_MS = 3000;
/** `EventSource.CLOSED`. */
const CLOSED = 2;

type Msg =
  | { t: "hello"; id: string }
  | { t: "beat"; id: string; live: boolean }
  | { t: "change"; id: string; topics?: string[] }
  | { t: "bye"; id: string };

export type Channel = {
  postMessage(m: Msg): void;
  onmessage: ((e: { data: Msg }) => void) | null;
  close(): void;
};
export type Source = {
  /** `EventSource.readyState`; CLOSED (2) after an HTTP error. */
  readyState?: number;
  onopen: (() => void) | null;
  onerror: (() => void) | null;
  addEventListener(type: "change", f: (e: { data?: unknown }) => void): void;
  close(): void;
};
export type Env = {
  /** null when BroadcastChannel is unavailable: the tab then leads alone. */
  channel(name: string): Channel | null;
  source(url: string): Source;
  visible(): boolean;
  /** Calls `f` on every visibility change; returns the unsubscribe. */
  onVisibility(f: () => void): () => void;
  id: string;
};

export function browserEnv(): Env {
  return {
    channel: (name) =>
      typeof BroadcastChannel === "undefined"
        ? null
        : (new BroadcastChannel(name) as unknown as Channel),
    source: (url) => new EventSource(url) as unknown as Source,
    visible: () => document.visibilityState !== "hidden",
    onVisibility: (f) => {
      document.addEventListener("visibilitychange", f);
      return () => document.removeEventListener("visibilitychange", f);
    },
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`,
  };
}

/** Every topic: a change that named none, or changes missed. */
const ALL = ["*"];

/** The topics a `change` event names; every one from a server that names none. */
function topicsOf(data: unknown): string[] {
  try {
    const topics = JSON.parse(String(data)).topics;
    return Array.isArray(topics) ? topics : ALL;
  } catch {
    return ALL;
  }
}

/**
 * Follows server changes at `url` with at most one stream per browser:
 * `onChange` with the topics of every change (`["*"]`: any may have changed,
 * as when a hidden tab is shown again),
 * `onStatus` when this tab's view of the stream changes. Returns the stop.
 */
export function shareStream(
  url: string,
  onChange: (topics: string[]) => void,
  onStatus: (s: StreamStatus) => void,
  env: Env = browserEnv(),
): () => void {
  const me = env.id;
  const ch = env.channel("axe-stream " + url);
  let source: Source | null = null;
  let open = false;
  let leader: string | null = null;
  let lastBeat = -Infinity;
  let joined = false;
  let status: StreamStatus | null = null;
  const timers: ReturnType<typeof setTimeout>[] = [];
  const set = (s: StreamStatus) => {
    if (s !== status) onStatus((status = s));
  };
  const post = (m: Msg) => ch?.postMessage(m);
  const now = () => Date.now();

  function lead(again = false) {
    if (source) return;
    leader = me;
    open = false;
    if (!again) set("connecting");
    const s = env.source(url);
    source = s;
    // Changes made while the stream was down were never sent: a stream that
    // opens again after an error reloads every tab once.
    let behind = again;
    // A new stream first says where it starts (no topics): this tab read
    // before it opened, so it catches up once.
    let started = again;
    s.onopen = () => {
      open = true;
      set("live");
      post({ t: "beat", id: me, live: true });
      if (behind) {
        behind = false;
        post({ t: "change", id: me, topics: ALL });
        onChange(ALL);
      }
    };
    s.onerror = () => {
      // EventSource reconnects by itself after a network error; followers
      // poll meanwhile. After an HTTP error it is closed: open a new one.
      open = false;
      behind = started = true;
      set("reconnecting");
      post({ t: "beat", id: me, live: false });
      if (s.readyState === CLOSED)
        timers.push(
          setTimeout(() => {
            if (source !== s) return;
            s.close();
            source = null;
            lead(true);
          }, REOPEN_MS),
        );
    };
    s.addEventListener("change", (e) => {
      const topics = topicsOf(e?.data);
      if (topics.length) {
        post({ t: "change", id: me, topics });
        onChange(topics);
      } else if (!started) onChange(ALL);
      started = true;
    });
  }
  function resign(tell: boolean) {
    if (!source) return;
    source.close();
    source = null;
    open = false;
    if (leader === me) leader = null;
    if (tell) post({ t: "bye", id: me });
  }
  function check() {
    if (!joined || source) return;
    if (leader === null || now() - lastBeat > LEASE_MS) lead();
  }
  function join() {
    if (joined) return;
    joined = true;
    leader = null;
    lastBeat = -Infinity;
    if (!ch) return lead();
    set("connecting");
    post({ t: "hello", id: me });
    timers.push(setTimeout(check, HELLO_MS));
  }
  function leave() {
    if (!joined) return;
    joined = false;
    resign(true);
    leader = null;
    set("hidden");
  }

  if (ch)
    ch.onmessage = ({ data: m }) => {
      if (!joined) return;
      if (m.t === "hello") {
        if (source) post({ t: "beat", id: me, live: open });
      } else if (m.t === "beat") {
        if (source) {
          // Two leaders (a race): the lower id keeps the stream.
          if (m.id < me) resign(false);
          else return;
        }
        leader = m.id;
        lastBeat = now();
        set(m.live ? "live" : "reconnecting");
      } else if (m.t === "change") {
        if (!source) onChange(m.topics ?? ALL);
      } else if (m.t === "bye") {
        if (leader === m.id) {
          leader = null;
          // Spread the takeover so the remaining tabs rarely collide.
          timers.push(setTimeout(check, Math.random() * HELLO_MS));
        }
      }
    };
  const beat = setInterval(() => {
    if (source) post({ t: "beat", id: me, live: open });
    else check();
  }, BEAT_MS);
  const visibility = () => {
    if (env.visible()) {
      if (joined) return;
      join();
      onChange(ALL); // catch up on what changed while hidden
    } else leave();
  };
  const unwatch = env.onVisibility(visibility);
  const pagehide = () => resign(true);
  if (typeof window !== "undefined") window.addEventListener("pagehide", pagehide);
  if (env.visible()) join();
  else set("hidden");

  return () => {
    unwatch();
    if (typeof window !== "undefined") window.removeEventListener("pagehide", pagehide);
    timers.forEach((t) => clearTimeout(t));
    clearInterval(beat);
    joined = false;
    resign(true);
    if (ch) {
      ch.onmessage = null;
      ch.close();
    }
  };
}
