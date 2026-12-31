/**
 * A failed `launchctl print` (`StatusUnknown`) through the activator and
 * the real controllers: the background look keeps what it knew and looks
 * again, no healthy daemon is stopped or replaced because of it, and a
 * start the user waits for says so.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeSupervisor, autoClock } from "../test/fake-supervisor";
import { NodeController } from "./node/node-controller";
import { ProfileActivator } from "./profile/profile-activator";
import type { Profile, ProfileStore } from "./profile/profile-store";
import { ServerController } from "./server/server-controller";

const AXE = "/Applications/Axe.app/Contents/Resources/bin/axe";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "axe-status-unknown-"));
  const clock = autoClock();
  const sup = new FakeSupervisor(clock);
  const up = new Set<string>();
  sup.up = (s) => void (s.name === "server" && up.add(s.args[2]));
  sup.down = (s) => void (s.name === "server" && up.delete(s.args[2]));
  const fetch = (async (url: string) => {
    if (up.has(new URL(url).host)) return new Response("ok");
    throw new TypeError("fetch failed");
  }) as unknown as typeof globalThis.fetch;
  const p: Profile = {
    id: "this-mac",
    name: "This Mac",
    server: { mode: "local", dir: join(dir, "server"), listen: "127.0.0.1:8790", auth: false },
    node: { enabled: true, dir: join(dir, "node") },
    client: {},
  };
  const store = { activeId: p.id, get: (id: string) => (id === p.id ? p : undefined), setActive: () => {}, secret: () => undefined } as unknown as ProfileStore;
  const t = { sup, clock, build: "axe 1", activator: null as unknown as ProfileActivator };
  const o = { supervisor: sup, axe: AXE, core: async () => t.build, env: async () => ({ HOME: dir, PATH: "/usr/bin:/bin" }), clock };
  /** A Desktop that just launched: it knows nothing of what launchd runs. */
  const boot = () =>
    (t.activator = new ProfileActivator({
      store,
      server: new ServerController({ ...o, fetch }),
      node: new NodeController(o),
      client: { disconnect: () => {}, connect: async () => {} },
      pointers: () => {},
    }));
  boot();
  return Object.assign(t, { boot, id: p.id });
}

/** Fails the next `n` reads of `name`'s status. */
const failNext = (sup: FakeSupervisor, name: string, n: number) => {
  sup.unread = (x) => x === name && n-- > 0;
};

describe("a status launchctl cannot read", () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => void (warn = vi.spyOn(console, "warn").mockImplementation(() => {})));
  afterEach(() => void warn.mockRestore());

  it.each(["server", "node"] as const)("of the %s: the background look does not reject, keeps the state and the daemons, and looks again", async (name) => {
    const t = setup();
    await t.activator.switchTo(t.id);
    const before = t.activator.state;
    expect(before).toMatchObject({ phase: "ready", server: "running", node: "running" });
    const ops = t.sup.ops.length;

    // Every read of one look, whichever fails first.
    for (let nth = 0; nth < 4; nth++) {
      let i = 0;
      t.sup.unread = (x) => x === name && i++ === nth;
      await t.activator.refresh();
    }
    t.sup.unread = (x) => x === name;
    await t.activator.refresh();
    await t.activator.refresh();
    expect(t.activator.state).toEqual(before);
    expect(t.sup.ops).toHaveLength(ops);
    expect(warn.mock.calls.at(-1)?.[0]).toContain("exit 1");

    // The next check that can read sees what changed.
    t.sup.unread = () => false;
    t.sup.crash(name);
    await t.activator.refresh();
    expect(t.activator.state[name]).toBe("failed");
    expect(t.sup.ops).toHaveLength(ops);
  });

  it("logs a failure that lasts once, not at every look", async () => {
    const t = setup();
    await t.activator.switchTo(t.id);
    t.sup.unread = () => true;
    for (let i = 0; i < 5; i++) await t.activator.refresh();
    expect(warn).toHaveBeenCalledTimes(1);
    t.sup.unread = () => false;
    await t.activator.refresh();
    t.sup.unread = () => true;
    await t.activator.refresh();
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it.each(["server", "node"] as const)("of the %s at launch: daemons left running are adopted once it can be read", async (name) => {
    const t = setup();
    await t.activator.switchTo(t.id);
    const ops = t.sup.ops.length;
    t.boot();
    failNext(t.sup, name, 2);
    expect(await t.activator.switchTo(t.id)).toMatchObject({ phase: "ready", server: "running", node: "running", error: undefined });
    expect(t.sup.ops).toHaveLength(ops);
  });

  it("of the server for good at launch: the start says why and leaves both daemons running", async () => {
    const t = setup();
    await t.activator.switchTo(t.id);
    const ops = t.sup.ops.length;
    t.boot();
    // Readable again right after the start gave up: a clean-up would now work.
    const until = t.clock.t + 5000;
    t.sup.unread = (x) => x === "server" && t.clock.t <= until;
    const a = await t.activator.switchTo(t.id);
    expect(a.phase).toBe("failed");
    expect(a.error).toContain("launchctl print");
    expect(t.sup.ops).toHaveLength(ops);
    // Still tracked: another attempt works, and nothing is left behind.
    t.sup.unread = () => false;
    expect(await t.activator.switchTo(t.id)).toMatchObject({ phase: "ready", server: "running", node: "running" });
  });

  it("of the node for good at launch: it says why, leaves the node running, and the next look finds it", async () => {
    const t = setup();
    await t.activator.switchTo(t.id);
    const ops = t.sup.ops.length;
    t.boot();
    t.sup.unread = (x) => x === "node";
    expect(await t.activator.switchTo(t.id)).toMatchObject({ phase: "ready", server: "running", node: "failed", nodeError: expect.stringContaining("launchctl print") });
    expect(t.sup.ops).toHaveLength(ops);
    t.sup.unread = () => false;
    await t.activator.refresh();
    expect(t.activator.state).toMatchObject({ server: "running", node: "running", nodeError: undefined, error: undefined });
    expect(t.sup.ops).toHaveLength(ops);
  });

  it("while a node starts: a started node is not stopped again", async () => {
    const t = setup();
    // The first read (nothing loaded) works, those after the start do not.
    t.sup.unread = (x) => x === "node" && !!t.sup.loaded("node");
    expect((await t.activator.switchTo(t.id)).node).toBe("failed");
    expect(t.sup.loaded("node")?.running).toBe(true);
    t.sup.unread = () => false;
    await t.activator.refresh();
    expect(t.activator.state).toMatchObject({ node: "running", nodeError: undefined });
  });

  it("during the restart after a Desktop upgrade: both daemons come back", async () => {
    const t = setup();
    await t.activator.switchTo(t.id);
    t.build = "axe 2";
    // Unreadable for a moment from the first stop on.
    t.sup.onChange = () => {
      const until = t.clock.t + 1000;
      t.sup.unread = () => t.clock.t < until;
    };
    await t.activator.refresh();
    expect(t.activator.state).toMatchObject({ phase: "ready", server: "running", node: "running" });
    expect(t.sup.loaded("server")?.spec.core).toBe("axe 2");
    expect(t.sup.loaded("node")?.spec.core).toBe("axe 2");
  });
});
