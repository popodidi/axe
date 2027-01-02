import { describe, expect, it } from "vitest";
import { AxeDataHub, OFFLINE_SHOW_MS, UPDATING_SHOW_MS, type SyncState } from "@axe-os/data-hub";
import { BACKOFF_MS, DEAD_MS, ServerLink, WAKE_MS, type LinkSocket } from "./server-link";

type Scheduled = { id: number; at: number; fn: () => void };

function makeRig(opts: {
  client?: string;
  clientVersion?: string;
  pauseInBackground?: boolean;
  random?: () => number;
  versionReply?: () => { status?: number; body: unknown };
  chatsReply?: () => { status?: number; body: unknown };
} = {}) {
  let now = 1_000_000;
  let nextId = 1;
  const timers = new Map<number, Scheduled>();
  const net = { down: false, failChats: false };
  const sockets: {
    url: string;
    closed: boolean;
    terminated: boolean;
    pings: number;
    tell: (ev: string, ...args: unknown[]) => void;
  }[] = [];

  const clock = {
    now: () => now,
    setTimeout(fn: () => void, ms: number) {
      const id = nextId++;
      timers.set(id, { id, at: now + Math.max(0, ms), fn });
      return id;
    },
    clearTimeout(handle: unknown) {
      timers.delete(handle as number);
    },
  };

  const flushMicrotasks = async () => {
    for (let i = 0; i < 40; i++) await Promise.resolve();
  };

  const advance = async (ms: number) => {
    const target = now + ms;
    while (true) {
      let earliest: Scheduled | null = null;
      for (const t of timers.values()) {
        if (t.at <= target && (!earliest || t.at < earliest.at || (t.at === earliest.at && t.id < earliest.id))) {
          earliest = t;
        }
      }
      if (!earliest) break;
      now = earliest.at;
      timers.delete(earliest.id);
      earliest.fn();
      await flushMicrotasks();
    }
    now = target;
    await flushMicrotasks();
  };

  const link = new ServerLink(
    { serverUrl: "https://axe.example.com", bearerToken: "secret-key" },
    {
      client: opts.client ?? "axe_mobile_app",
      clientVersion: opts.clientVersion ?? "0.18.0",
      timers: clock,
      now: () => now,
      random: opts.random ?? (() => 0),
      fetch: async (url) => {
        if (net.down) throw new TypeError("network down");
        if (url.endsWith("/healthz")) {
          return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) };
        }
        if (url.endsWith("/api/version")) {
          const reply = opts.versionReply
            ? opts.versionReply()
            : { status: 200, body: { version: "0.18.0", protocol: 6, min_protocol: 0, capabilities: [] } };
          const status = reply.status ?? 200;
          return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(reply.body) };
        }
        if (url.includes("/api/chats")) {
          if (net.failChats) return { ok: false, status: 503, text: async () => JSON.stringify({ error: "busy" }) };
          const reply = opts.chatsReply
            ? opts.chatsReply()
            : {
                status: 200,
                body: {
                  chats: [
                    {
                      id: 1,
                      kind: "direct",
                      title: "ledger",
                      members: ["owner", "bot:ledger"],
                      unread: 0,
                      updated_at: "2027-01-01T00:00:00Z",
                    },
                  ],
                },
              };
          const status = reply.status ?? 200;
          return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(reply.body) };
        }
        return { ok: true, status: 200, text: async () => "{}" };
      },
      openWs: (url) => {
        if (net.down) throw new Error("network down");
        const on: Record<string, ((...args: unknown[]) => void)[]> = {};
        const s = {
          url,
          closed: false,
          terminated: false,
          pings: 0,
          tell: (ev: string, ...args: unknown[]) => {
            for (const cb of on[ev] ?? []) cb(...args);
          },
        };
        sockets.push(s);
        return {
          on: (ev: string, cb: (...args: unknown[]) => void) => {
            (on[ev] ??= []).push(cb);
          },
          close: () => {
            s.closed = true;
          },
          terminate: () => {
            s.terminated = true;
          },
          ping: () => {
            s.pings++;
          },
        } as unknown as LinkSocket;
      },
    },
  );

  const hub = new AxeDataHub({
    link,
    clock,
    pauseInBackground: opts.pauseInBackground ?? true,
    coalesceMs: 0,
  });

  const seenSync: SyncState[] = [hub.getSyncState()];
  hub.subscribeSync((s) => seenSync.push(s));

  const hello = (last = 10) => {
    sockets.at(-1)!.tell(
      "message",
      JSON.stringify({
        type: "hello",
        protocol: 2,
        min_protocol: 0,
        capabilities: [],
        server_version: "0.18.0",
        principal: "owner",
        last,
      }),
    );
  };

  return {
    link,
    hub,
    net,
    sockets,
    seenSync,
    hello,
    advance,
    flush: flushMicrotasks,
    now: () => now,
  };
}

describe("AxeDataHub + ServerLink sync state and connection ownership", () => {
  it("short drops show nothing; updating appears at 2 s and offline at 5 s", async () => {
    const r = makeRig();
    await r.link.start();
    r.hello();
    await r.flush();
    expect(r.hub.getSyncState().phase).toBe("live");

    // Drop for 1.5 s: stays "live" the whole time.
    r.net.down = true;
    r.sockets.at(-1)!.tell("close", 1006, "");
    await r.advance(1_400);
    expect(r.hub.getSyncState().phase).toBe("live");

    // Recover before 2 s (backoff attempt 2 fires at 500 + 1000 = 1500 ms): never flashed updating or offline.
    r.net.down = false;
    await r.advance(200);
    r.hello();
    await r.flush();
    expect(r.seenSync.every((s) => s.phase === "live")).toBe(true);

    // Drop longer than 5 s: live -> updating at 2 s -> offline at 5 s.
    r.net.down = true;
    r.sockets.at(-1)!.tell("close", 1006, "");
    await r.advance(UPDATING_SHOW_MS - 1);
    expect(r.hub.getSyncState().phase).toBe("live");

    await r.advance(1);
    expect(r.hub.getSyncState().phase).toBe("updating");

    await r.advance(OFFLINE_SHOW_MS - UPDATING_SHOW_MS - 1);
    expect(r.hub.getSyncState().phase).toBe("updating");

    await r.advance(1);
    const off = r.hub.getSyncState();
    expect(off.phase).toBe("offline");
    expect(off.updatedAt).not.toBeNull();
    expect(off.nextTryAt).not.toBeNull();

    // Come back online: quietly returns to "live".
    r.net.down = false;
    await r.advance(20_000);
    r.hello();
    await r.flush();
    expect(r.hub.getSyncState().phase).toBe("live");
    expect(r.hub.getSyncState().nextTryAt).toBeNull();
    r.hub.dispose();
  });

  it("grows backoff up to 15 s plus a random jitter part", async () => {
    const r = makeRig({ random: () => 0.5 });
    r.net.down = true;
    const tries: number[] = [];
    r.link.onState((s) => {
      if (s.nextTryAt != null) tries.push(s.nextTryAt - r.now());
    });
    await r.link.start();
    for (let i = 0; i < BACKOFF_MS.length + 1; i++) {
      await r.advance(20_000);
    }
    // Each delay is base + 0.25 * 0.5 * base = base * 1.125 (capped at 15000 * 1.125 = 16875).
    expect(tries.slice(0, BACKOFF_MS.length)).toEqual(BACKOFF_MS.map((b) => Math.round(b * 1.125)));
    expect(tries[BACKOFF_MS.length]).toBe(Math.round(15_000 * 1.125));
    r.hub.dispose();
  });

  it("bad key blocks immediately with signed_out", async () => {
    const r = makeRig({
      versionReply: () => ({ status: 401, body: { error: "invalid token" } }),
    });
    await r.link.start();
    await r.flush();
    expect(r.hub.getSyncState()).toMatchObject({ phase: "blocked", reason: "signed_out" });
    r.hub.dispose();
  });

  it("app too old and server too old via mobile_compat block immediately; older server without it still works", async () => {
    // App too old: 0.14.0 < min 0.15.0
    const oldApp = makeRig({
      clientVersion: "0.14.0",
      versionReply: () => ({
        body: {
          version: "0.19.0",
          protocol: 6,
          min_protocol: 0,
          capabilities: [],
          mobile_compat: { min: "0.15.0", max: "0.20.0", recommended: "0.19.0" },
        },
      }),
    });
    await oldApp.link.start();
    await oldApp.flush();
    expect(oldApp.hub.getSyncState()).toMatchObject({ phase: "blocked", reason: "update_app" });
    expect(oldApp.link.state.status).toBe("client_too_old");
    oldApp.hub.dispose();

    // Server too old: 0.20.0 >= max 0.20.0
    const oldServer = makeRig({
      clientVersion: "0.20.0",
      versionReply: () => ({
        body: {
          version: "0.19.0",
          protocol: 6,
          min_protocol: 0,
          capabilities: [],
          mobile_compat: { min: "0.15.0", max: "0.20.0", recommended: "0.19.0" },
        },
      }),
    });
    await oldServer.link.start();
    await oldServer.flush();
    expect(oldServer.hub.getSyncState()).toMatchObject({ phase: "blocked", reason: "update_server" });
    expect(oldServer.link.state.status).toBe("server_too_old");
    oldServer.hub.dispose();

    // Older server without mobile_compat: still connects!
    const legacy = makeRig({
      clientVersion: "0.25.0",
      versionReply: () => ({
        body: { version: "0.17.0", protocol: 6, min_protocol: 0, capabilities: [] },
      }),
    });
    await legacy.link.start();
    legacy.hello();
    await legacy.flush();
    expect(legacy.hub.getSyncState().phase).toBe("live");
    expect(legacy.link.state.status).toBe("connected");
    legacy.hub.dispose();
  });

  it("network change (Wi-Fi to mobile data) terminates stale socket and reconnects at once", async () => {
    const r = makeRig();
    await r.link.start();
    r.hello();
    await r.flush();
    expect(r.sockets).toHaveLength(1);

    r.hub.networkChanged();
    await r.flush();
    expect(r.sockets[0]!.terminated).toBe(true);
    expect(r.sockets).toHaveLength(2);
    r.hello();
    await r.flush();
    expect(r.hub.getSyncState().phase).toBe("live");
    r.hub.dispose();
  });

  it("dead half-open socket is terminated on DEAD_MS and on foreground wake (WAKE_MS)", async () => {
    const r = makeRig({ pauseInBackground: false });
    await r.link.start();
    r.hello();
    await r.flush();
    expect(r.sockets).toHaveLength(1);

    // Silent socket past DEAD_MS -> terminated and reconnected.
    await r.advance(DEAD_MS + 100);
    expect(r.sockets[0]!.terminated).toBe(true);
    await r.advance(1_000);
    expect(r.sockets.length).toBeGreaterThanOrEqual(2);
    r.hello();
    await r.flush();

    // Foreground wake probes with WAKE_MS deadline.
    const countBefore = r.sockets.length;
    r.hub.setForeground(false);
    r.hub.setForeground(true);
    expect(r.sockets.at(-1)!.pings).toBeGreaterThan(0);
    await r.advance(WAKE_MS + 10);
    expect(r.sockets[countBefore - 1]!.terminated).toBe(true);
    r.hub.dispose();
  });

  it("failed refresh never removes loaded data or replaces it with an error; view becomes stale", async () => {
    const r = makeRig();
    await r.link.start();
    r.hello();
    await r.flush();

    const sub = r.hub.subscribe({ kind: "chats.summary" }, () => {});
    await r.flush();
    const loaded = r.hub.snapshot({ kind: "chats.summary" });
    expect(loaded.status).toBe("ready");
    expect(loaded.chats).toHaveLength(1);
    expect(loaded.stale).toBe(false);
    expect(loaded.updatedAt).toBe(r.now());

    // Refresh fails: data stays, status stays "ready", error stays null, stale becomes true.
    r.net.failChats = true;
    r.hub.touch("chats", { force: true });
    await r.flush();
    const afterFail = r.hub.snapshot({ kind: "chats.summary" });
    expect(afterFail.status).toBe("ready");
    expect(afterFail.error).toBeNull();
    expect(afterFail.chats).toHaveLength(1);
    expect(afterFail.stale).toBe(true);
    expect(afterFail.updatedAt).toBe(loaded.updatedAt);

    // Refresh succeeds again: stale clears, updatedAt advances.
    r.net.failChats = false;
    await r.advance(500);
    r.hub.touch("chats", { force: true });
    await r.flush();
    const recovered = r.hub.snapshot({ kind: "chats.summary" });
    expect(recovered.stale).toBe(false);
    expect(recovered.updatedAt).toBe(r.now());
    sub.unsubscribe();
    r.hub.dispose();
  });
});
