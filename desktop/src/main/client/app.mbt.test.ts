/**
 * Desktop's connection and data layer beside the models: the real
 * `ClientBridge` and the real `AxeDataHub`, wired as in `main/index.ts`,
 * against two servers that are the Chat, Link and Retry models
 * (crates/axe-model/ts/app.ts).
 */
import { applyViewPatch, AxeDataHub, computePatch, type ViewSnapshot } from "@axe-os/data-hub";
import { expect, it } from "vitest";
import { App, beside } from "../../../../crates/axe-model/ts/app";
import { bridgeTransport } from "../hub/bridge-transport";
import { ClientBridge, type WsLike } from "./client-bridge";

const VERSION = "0.19.0";

class Desktop extends App {
  private readonly bridge: ClientBridge;
  protected readonly hub: AxeDataHub;

  constructor(edge: boolean) {
    super();
    this.bridge = new ClientBridge(
      { serverUrl: "" },
      {
        fetch: ((url: string, init: Parameters<App["fetch"]>[1]) => this.fetch(url, init)) as unknown as typeof fetch,
        openWs: (url, headers) => this.open(url, headers),
        timers: this.clock,
        clientVersion: VERSION,
        app: { kind: edge ? "edge" : "stable", version: VERSION },
      },
    );
    this.hub = new AxeDataHub({ transport: bridgeTransport(this.bridge), clock: this.clock, connected: false });
    // As in main/index.ts.
    this.bridge.onState((s) => {
      this.note("state", 0, { status: s.status, principal: s.principal, capabilities: s.capabilities });
      this.hub.setPrincipal(s.principal);
      this.hub.setConnected(s.status === "connected" || s.status === "reconnecting");
    });
    this.bridge.onEvent((e) => {
      if (e.type === "message") this.note("heard", e.message.id);
      if (e.type !== "notification" && e.type !== "notification_read" && e.type !== "notifications_sync") this.hub.applyEvent(e);
    });
    this.show("chats", { kind: "chats.summary" });
  }

  private open(url: string, headers: Record<string, string>): WsLike {
    const on: Record<string, ((...a: unknown[]) => void)[]> = {};
    const { n, shut } = this.connect(url, headers, (what, ...a) => on[what]?.forEach((cb) => cb(...a)));
    return {
      on: (e: string, cb: (...a: never[]) => void) => void (on[e] ??= []).push(cb as never),
      close: shut,
      terminate: shut,
      ping: () => this.alive(n),
    } as unknown as WsLike;
  }

  /** What a window gets: a patch on what it had. */
  protected next(key: string, had: { rev: number; view: ViewSnapshot }, view: ViewSnapshot, rev: number) {
    const patched = applyViewPatch(had.view, computePatch(key, had.rev, rev, had.view, view));
    expect(patched).toEqual(view);
    return patched;
  }

  protected go(url: string, key: string) {
    this.leaveData();
    void this.bridge.configure({ serverUrl: url, bearerToken: key });
  }

  private leaveData() {
    this.hub.setConnected(false);
    this.hub.reset();
  }

  protected leave() {
    this.leaveData();
    this.bridge.stop();
  }

  protected retry() {
    void this.bridge.retry();
  }

  protected own(d: Record<string, never>) {
    if (d.do !== "wake") throw new Error(`the model asks for ${d.do}`);
    this.bridge.wake();
  }

  stop() {
    this.bridge.stop();
    this.hub.dispose();
  }
}

it(
  "shows what it was told, says things once, and comes to rest with what is so",
  async () => {
    expect(await beside({ program: "desktop", version: VERSION, pinned: 7, cases: 400, begin: (edge) => new Desktop(edge) })).toEqual([]);
  },
  30 * 60_000,
);
