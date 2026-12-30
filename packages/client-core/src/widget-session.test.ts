import type { ViewSnapshot } from "@axe-os/data-hub";
import { expect, it } from "vitest";
import type { HostToSandboxMessage } from "./widget-sandbox";
import { WidgetSession } from "./widget-session";
import type { WidgetManifest } from "./widget-contract";

it("gives a widget no more of a runtime than its state and quota, at once and later", () => {
  const manifest = { requestedCapabilities: [{ view: "runtimes.list", access: "read" }] } as unknown as WidgetManifest;
  const full = { kind: "runtimes.list", status: "ready", error: null, view: { runtimes: [{ name: "claude-1", spend_7d: 3 }], managed: true, key: { fingerprint: "ab" } } } as unknown as ViewSnapshot;
  const sent: HostToSandboxMessage[] = [];
  let later: (s: ViewSnapshot, rev: number) => void = () => {};
  const session = new WidgetSession({
    manifest,
    hub: { subscribe: (_: unknown, cb: typeof later) => ((later = cb), { snapshot: full, rev: 1, unsubscribe() {}, setPaused() {} }), touch() {} },
    now: () => 0,
    paused: false,
    post: (m: HostToSandboxMessage) => sent.push(m),
    onBlocked() {},
  } as unknown as ConstructorParameters<typeof WidgetSession>[0]);
  session.receive({ type: "hub_subscribe", subId: "a", spec: { kind: "runtimes.list" } });
  later(full, 2);
  const view = { runtimes: [{ name: "claude-1" }] };
  expect(sent.map((m) => (m.type === "hub_snapshot" ? [m.rev, m.snapshot] : m))).toEqual([1, 2].map((rev) => [rev, { kind: "runtimes.list", status: "ready", error: null, view }]));
});
