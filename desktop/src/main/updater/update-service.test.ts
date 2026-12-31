/**
 * Axe for someone who chose Edge (task 4307): since edge builds ship as
 * Axe Edge, the `edge` release carries only Axe Edge's files, so Axe sees
 * nothing newer there. It says "Edge builds now ship as Axe Edge" and
 * offers Axe Edge's `.dmg`, never "Up to date"; Axe on releases and Axe
 * Edge itself behave as before. The real `ReleaseFeed` over a fake GitHub.
 */
import { describe, expect, it } from "vitest";
import type { UpdateChannel } from "../../shared/profiles";
import type { ServerRange } from "../../shared/updates";
import { API, DL, FakeGithub } from "../../test/fake-github";
import { ReleaseFeed } from "./release-feed";
import { CHECK_EVERY_MS, RETRY_MS, UpdateError, UpdateService, type Clock } from "./update-service";

const clock: Clock = { now: () => Date.UTC(2026, 11, 21, 12), setTimeout: () => 0, clearTimeout: () => {} };
const EDGE_BUILD = "0.17.0-edge.383.ab12cd3";

function setup(o: { app: "stable" | "edge"; channel: UpdateChannel; current: string; toAxeEdge?: () => boolean }) {
  const gh = new FakeGithub();
  const opened: string[] = [];
  const svc = new UpdateService({
    mode: "unsigned",
    current: o.current,
    channel: o.channel,
    feed: new ReleaseFeed({ app: o.app, fetch: (u, i) => gh.fetch(u, i), now: clock.now, api: API }),
    localSchema: () => 60,
    toAxeEdge: o.toAxeEdge,
    clock,
    openExternal: (u) => void opened.push(u),
  });
  return { gh, svc, opened };
}

describe("Axe for someone who chose Edge", () => {
  it("Axe on edge with an Axe Edge-only edge release: moved, Download Axe Edge opens its DMG", async () => {
    const { gh, svc, opened } = setup({ app: "stable", channel: "edge", current: "0.16.0-edge.361.62b2996", toAxeEdge: () => true });
    gh.publish({ version: "0.15.0", channel: "beta", schema: 58 });
    gh.publish({ version: EDGE_BUILD, channel: "edge", schema: 60, asset: "Axe-Edge" });
    const s = await svc.check();
    expect(s.phase).toBe("moved");
    expect(s.release).toMatchObject({ version: EDGE_BUILD, channel: "edge" });
    await svc.download();
    expect(opened).toEqual([`${DL}/edge/Axe-Edge-${EDGE_BUILD}-arm64.dmg`]);
  });

  it("Axe on releases that chose Edge: a newer release is still offered first; then moved", async () => {
    const { gh, svc } = setup({ app: "stable", channel: "beta", current: "0.16.0", toAxeEdge: () => true });
    gh.publish({ version: EDGE_BUILD, channel: "edge", schema: 60, asset: "Axe-Edge" });
    gh.publish({ version: "0.16.1", channel: "beta", schema: 60 });
    expect(await svc.check()).toMatchObject({ phase: "available", release: { version: "0.16.1", channel: "beta" } });
    gh.unpublish("0.16.1");
    expect(await svc.check()).toMatchObject({ phase: "moved", release: { version: EDGE_BUILD } });
  });

  it("once Axe Edge has run (or the user never chose Edge), Axe is up to date as before", async () => {
    const ran = { v: false };
    const { gh, svc } = setup({ app: "stable", channel: "beta", current: "0.16.0", toAxeEdge: () => !ran.v });
    gh.publish({ version: EDGE_BUILD, channel: "edge", schema: 60, asset: "Axe-Edge" });
    expect((await svc.check()).phase).toBe("moved");
    ran.v = true;
    const s = await svc.check();
    expect(s).toMatchObject({ phase: "up_to_date", release: null });
    await expect(svc.download()).rejects.toBeInstanceOf(UpdateError);
    const plain = setup({ app: "stable", channel: "beta", current: "0.16.0" });
    plain.gh.publish({ version: EDGE_BUILD, channel: "edge", schema: 60, asset: "Axe-Edge" });
    expect((await plain.svc.check()).phase).toBe("up_to_date");
  });

  it("Axe on beta is unchanged: releases only, an older Axe Edge build points nowhere", async () => {
    const { gh, svc } = setup({ app: "stable", channel: "beta", current: "0.15.0", toAxeEdge: () => true });
    gh.publish({ version: "0.16.0", channel: "beta", schema: 60 });
    expect(await svc.check()).toMatchObject({ phase: "available", release: { version: "0.16.0", channel: "beta" } });
    // An Axe Edge build not above the running Axe is no reason to move.
    const old = setup({ app: "stable", channel: "beta", current: "0.18.0", toAxeEdge: () => true });
    old.gh.publish({ version: EDGE_BUILD, channel: "edge", schema: 60, asset: "Axe-Edge" });
    expect((await old.svc.check()).phase).toBe("up_to_date");
  });

  it("Axe Edge is unchanged: it updates to the next Axe Edge build", async () => {
    const { gh, svc } = setup({ app: "edge", channel: "edge", current: "0.17.0-edge.380.0f00ba4" });
    gh.publish({ version: EDGE_BUILD, channel: "edge", schema: 60, asset: "Axe-Edge" });
    expect(await svc.check()).toMatchObject({ phase: "available", release: { version: EDGE_BUILD, channel: "edge" } });
    gh.publish({ version: "0.17.0-edge.384.c0ffee1", channel: "edge", schema: 60, asset: "Axe-Edge" });
    const up = setup({ app: "edge", channel: "edge", current: "0.17.0-edge.384.c0ffee1", toAxeEdge: () => true });
    up.gh.publish({ version: "0.17.0-edge.384.c0ffee1", channel: "edge", schema: 60, asset: "Axe-Edge" });
    expect((await up.svc.check()).phase).toBe("up_to_date");
  });
});

describe("our host, asked before GitHub", () => {
  const H = 60 * 60_000;
  /** Axe 0.18.0 whose host answers `say`; `sixHours()` is the next timed check. */
  function timed(say: () => Promise<string | null>, o: { nodeSkew?: boolean } = {}) {
    const gh = new FakeGithub();
    gh.publish({ version: "0.18.0", channel: "beta", schema: 60 });
    let now = Date.UTC(2026, 11, 24);
    let due: (() => void) | null = null;
    const asked = { n: 0 };
    const svc = new UpdateService({
      mode: "unsigned",
      current: "0.18.0",
      channel: "beta",
      feed: new ReleaseFeed({ fetch: (u, i) => gh.fetch(u, i), now: () => now, api: API }),
      newestVersion: { ask: () => (asked.n++, say()) },
      localSchema: () => 60,
      clock: { now: () => now, setTimeout: (fn) => (due = fn), clearTimeout: () => (due = null) },
      openExternal: () => {},
    });
    if (o.nodeSkew) svc.setNodeSkew({ host: "a", need: 5, have: 4, version: "0.18.0" });
    const sixHours = async () => {
      now += CHECK_EVERY_MS;
      due!();
      await svc.whenIdle();
      return svc.state;
    };
    return { gh, svc, asked, sixHours };
  }

  it("saves the request to GitHub while nothing is newer, and asks GitHub at least once a day", async () => {
    const { gh, svc, asked, sixHours } = timed(async () => "0.18.0");
    expect((await svc.check()).phase).toBe("up_to_date");
    const lists: number[] = [];
    for (let i = 0; i < 8; i++) {
      const s = await sixHours();
      expect(s).toMatchObject({ phase: "up_to_date", error: null });
      expect(Date.parse(s.nextCheckAt!) - Date.parse(s.checkedAt!)).toBe(6 * H);
      lists.push(gh.requests.list);
    }
    expect(lists).toEqual([1, 1, 1, 2, 2, 2, 2, 3]);
    expect(asked.n).toBe(9);
  });

  it("names a newer version: GitHub is asked at once, and the offer is GitHub's", async () => {
    let latest = "0.18.0";
    const { gh, svc, sixHours } = timed(async () => latest);
    await svc.check();
    gh.publish({ version: "0.18.1", channel: "beta", schema: 60 });
    latest = "0.19.0";
    expect(await sixHours()).toMatchObject({ phase: "available", release: { version: "0.18.1" } });
  });

  it("names a version GitHub does not have: nothing is offered and nothing is said", async () => {
    const { gh, svc, sixHours } = timed(async () => "99.0.0");
    await svc.check();
    for (let i = 0; i < 3; i++) expect(await sixHours()).toMatchObject({ phase: "up_to_date", release: null, capped: null, error: null });
    expect(gh.requests.list).toBe(4);
  });

  it("names an older version: no downgrade, and an update is hidden for a day at most", async () => {
    const { gh, svc, sixHours } = timed(async () => "0.1.0");
    await svc.check();
    gh.publish({ version: "0.18.1", channel: "beta", schema: 60 });
    const phases = [];
    for (let i = 0; i < 4; i++) phases.push((await sixHours()).phase);
    expect(phases).toEqual(["up_to_date", "up_to_date", "up_to_date", "available"]);
  });

  it("cannot hide an update from Check for Updates, nor take back an offer", async () => {
    const { gh, svc, sixHours } = timed(async () => "0.18.0");
    await svc.check();
    gh.publish({ version: "0.18.1", channel: "beta", schema: 60 });
    expect(await svc.check()).toMatchObject({ phase: "available", release: { version: "0.18.1" } });
    gh.publish({ version: "0.18.2", channel: "beta", schema: 60 });
    expect(await sixHours()).toMatchObject({ phase: "available", release: { version: "0.18.2" } });
  });

  it("does not hold back a node that waits for an update", async () => {
    const { gh, svc, sixHours } = timed(async () => "0.18.0", { nodeSkew: true });
    await svc.whenIdle();
    gh.publish({ version: "0.18.1", channel: "beta", schema: 60 });
    expect((await sixHours()).phase).toBe("available");
  });

  it.each([
    ["Check for Updates", (svc: UpdateService) => void svc.check()],
    ["a node that starts to wait", (svc: UpdateService) => svc.setNodeSkew({ host: "a", need: 5, have: 4, version: "0.18.0" })],
  ])("does not settle a 6-hour check alone after %s", async (_, meanwhile) => {
    let answer!: (v: string) => void;
    let slow = false;
    const { gh, svc, sixHours } = timed(() => (slow ? new Promise((r) => (answer = r)) : Promise.resolve("0.18.0")));
    await svc.check();
    gh.publish({ version: "0.18.1", channel: "beta", schema: 60 });
    slow = true;
    const done = sixHours();
    expect(svc.state.phase).toBe("checking");
    meanwhile(svc);
    answer("0.18.0");
    expect(await done).toMatchObject({ phase: "available", release: { version: "0.18.1" } });
  });

  it.each([
    ["no answer", async () => null],
    ["a failure", () => Promise.reject(new Error("down"))],
  ])("%s: every check asks GitHub, as without a host", async (_, say) => {
    const { gh, svc, sixHours } = timed(say);
    await svc.check();
    for (let i = 0; i < 3; i++) expect(await sixHours()).toMatchObject({ phase: "up_to_date", error: null });
    expect(gh.requests.list).toBe(4);
  });

  it("is not waited for on launch and on Check for Updates", async () => {
    const { gh, svc } = timed(() => new Promise(() => {}));
    gh.publish({ version: "0.18.1", channel: "beta", schema: 60 });
    expect((await svc.check()).phase).toBe("available");
    expect((await svc.check()).phase).toBe("available");
  });
});

/** The server's range changes while a check waits on a slow GitHub: Axe
 * decides at once from the list it has, and again from the one that check
 * still brings. */
describe("A server range that changes during a check", () => {
  const cloud = (max: string): ServerRange => ({ profile: "cloud", host: "cloud.example", range: { min: "0.19.0", max, recommended: "0.20.0" } });

  async function switchMidCheck(o: { signed?: boolean; before: string[]; during: string[]; to: ServerRange }) {
    const gh = new FakeGithub();
    const downloads: string[] = [];
    let active: ServerRange | null = null;
    const svc = new UpdateService({
      mode: o.signed ? "signed" : "unsigned",
      current: "0.20.0",
      channel: "beta",
      feed: new ReleaseFeed({ fetch: (u, i) => gh.fetch(u, i), now: clock.now, api: API }),
      servers: () => ({ active, others: [] }),
      localSchema: () => 60,
      updater: {
        download: async (r) => {
          downloads.push(r.version);
          throw new Error("signature check failed");
        },
        quitAndInstall: () => {},
      },
      clock,
      openExternal: () => {},
    });
    await svc.check();
    for (const version of o.before) gh.publish({ version, channel: "beta", schema: 60 });
    if (o.before.length) await svc.check();
    for (const version of o.during) gh.publish({ version, channel: "beta", schema: 60 });
    const open = gh.hold();
    const asked = svc.check();
    active = o.to;
    svc.serverChanged();
    open();
    const answer = await asked;
    await svc.whenIdle();
    expect(answer).toEqual(svc.state);
    return { s: svc.state, gh, downloads };
  }

  it("names a new release that waits for the new server", async () => {
    const { s, gh } = await switchMidCheck({ before: [], during: ["0.22.0"], to: cloud("0.22.0") });
    expect(s).toMatchObject({ phase: "up_to_date", capped: { latest: "0.22.0", host: "cloud.example", max: "0.22.0" } });
    expect(gh.requests.list).toBe(2);
  });

  it("offers a new release inside the new server's range", async () => {
    const { s } = await switchMidCheck({ before: [], during: ["0.21.0"], to: cloud("0.22.0") });
    expect(s).toMatchObject({ phase: "available", release: { version: "0.21.0" }, capped: null });
  });

  it("decides once when the list did not change", async () => {
    const { s, downloads } = await switchMidCheck({ signed: true, before: ["0.21.0"], during: [], to: cloud("0.22.0") });
    expect(s).toMatchObject({ phase: "failed", release: { version: "0.21.0" }, failure: { count: 2 } });
    // The first offer's download, then the switch's.
    expect(downloads).toEqual(["0.21.0", "0.21.0"]);
  });
});

/** A signed build whose downloads wait for the test: `fail` or `finish` the running one. */
describe("A download that fails", () => {
  const RESET = new Error("net::ERR_CONNECTION_RESET");
  const cloud = (max: string): ServerRange => ({ profile: "cloud", host: "cloud.example", range: { min: "0.19.0", max, recommended: "0.20.0" } });

  async function signed(o: { mode?: "signed" | "unsigned" } = {}) {
    const gh = new FakeGithub();
    gh.publish({ version: "0.21.0", channel: "beta", schema: 60 });
    const at = { now: Date.UTC(2026, 11, 30, 22), schema: 60, active: null as ServerRange | null };
    let timer: { fn: () => void; at: number } | null = null;
    const running: { resolve: () => void; reject: (e: Error) => void }[] = [];
    const downloads: string[] = [];
    const failed: [string, number][] = [];
    const opened: string[] = [];
    const svc = new UpdateService({
      mode: o.mode ?? "signed",
      current: "0.20.0",
      channel: "beta",
      feed: new ReleaseFeed({ fetch: (u, i) => gh.fetch(u, i), now: () => at.now, api: API }),
      servers: () => ({ active: at.active, others: [] }),
      localSchema: () => at.schema,
      updater: {
        download: (r) => {
          downloads.push(r.version);
          return new Promise((resolve, reject) => running.push({ resolve, reject }));
        },
        quitAndInstall: () => {},
      },
      clock: { now: () => at.now, setTimeout: (fn, ms) => (timer = { fn, at: at.now + ms }), clearTimeout: () => (timer = null) },
      openExternal: (u) => void opened.push(u),
      onFailed: (version, _, count) => failed.push([version, count]),
    });
    const started = async (n: number) => {
      while (downloads.length < n) await new Promise((r) => setTimeout(r));
    };
    const fail = async (n: number, e = RESET) => {
      await started(n);
      running[n - 1].reject(e);
      await svc.whenIdle();
    };
    const finish = async (n: number) => {
      await started(n);
      running[n - 1].resolve();
      await svc.whenIdle();
    };
    const pass = async (ms: number) => {
      at.now += ms;
      const due = timer;
      if (due && due.at <= at.now) {
        timer = null;
        due.fn();
      }
      await new Promise((r) => setTimeout(r));
    };
    return { svc, gh, at, downloads, failed, opened, started, fail, finish, pass };
  }

  it("says why in plain words; Retry shows Downloading at once, then ready", async () => {
    const t = await signed();
    void t.svc.check();
    await t.fail(1);
    expect(t.svc.state).toMatchObject({ phase: "failed", release: { version: "0.21.0" }, failure: { count: 1, reason: "The connection was interrupted." }, error: null });
    void t.svc.check();
    expect(t.svc.state).toMatchObject({ phase: "downloading", failure: { count: 1 } });
    await t.finish(2);
    expect(t.svc.state).toMatchObject({ phase: "ready", failure: null, error: null });
    expect(t.opened).toEqual([]);
  });

  it("is tried again by itself after 30 minutes, no sooner, and 30 minutes after that", async () => {
    const t = await signed();
    void t.svc.check();
    await t.fail(1);
    await t.pass(RETRY_MS - 1);
    expect(t.downloads).toHaveLength(1);
    await t.pass(1);
    await t.fail(2);
    expect(t.svc.state.failure).toEqual({ count: 2, reason: "The connection was interrupted." });
    await t.pass(RETRY_MS - 1);
    expect(t.downloads).toHaveLength(2);
    await t.pass(1);
    await t.finish(3);
    expect(t.svc.state.phase).toBe("ready");
    expect(Date.parse(t.svc.state.nextCheckAt!)).toBe(t.at.now + CHECK_EVERY_MS);
    expect(t.failed).toEqual([["0.21.0", 1], ["0.21.0", 2]]);
  });

  it("Retry while the download runs does nothing twice", async () => {
    const t = await signed();
    void t.svc.check();
    await t.fail(1);
    void t.svc.check();
    void t.svc.check();
    await t.started(2);
    void t.svc.check();
    await t.finish(2);
    expect(t.downloads).toEqual(["0.21.0", "0.21.0"]);
    expect(t.gh.requests.list).toBe(2);
  });

  it("Retry takes the release that replaced it, and none that is held or gone", async () => {
    const newer = await signed();
    void newer.svc.check();
    await newer.fail(1);
    newer.gh.publish({ version: "0.22.0", channel: "beta", schema: 60 });
    void newer.svc.check();
    await newer.finish(2);
    expect(newer.downloads).toEqual(["0.21.0", "0.22.0"]);

    const gone = await signed();
    void gone.svc.check();
    await gone.fail(1);
    gone.gh.unpublish("0.21.0");
    expect(await gone.svc.check()).toMatchObject({ phase: "up_to_date", failure: null });

    // This Mac's data moved on, also while GitHub does not answer.
    for (const fault of ["ok", "network"] as const) {
      const held = await signed();
      void held.svc.check();
      await held.fail(1);
      held.at.schema = 61;
      held.gh.fault = fault;
      expect(await held.svc.check()).toMatchObject({ phase: "held", failure: null });
      expect(held.downloads).toEqual(["0.21.0"]);
    }
  });

  it("Retry does not need GitHub's list: at its rate limit the offered release still downloads", async () => {
    const t = await signed();
    void t.svc.check();
    await t.fail(1);
    t.gh.resetAt = t.at.now / 1000 + 3 * 3600;
    t.gh.fault = "rate_limited_403";
    void t.svc.check();
    await t.fail(2);
    expect(t.svc.state).toMatchObject({ phase: "failed", error: null, failure: { count: 2 } });
    expect(Date.parse(t.svc.state.nextCheckAt!)).toBe(t.at.now + RETRY_MS);
  });

  it("a download longer than the time to the next check does not end the checks", async () => {
    const t = await signed();
    void t.svc.check();
    await t.fail(1);
    t.gh.fault = "network";
    void t.svc.check();
    await t.started(2);
    await t.pass(RETRY_MS);
    await t.finish(2);
    expect(t.svc.state.phase).toBe("ready");
    expect(Date.parse(t.svc.state.nextCheckAt!)).toBe(t.at.now + CHECK_EVERY_MS);
  });

  it("a profile switch while Retry downloads: the new server's range decides, and it never hangs", async () => {
    for (const [max, phase] of [["0.22.0", "ready"], ["0.21.0", "up_to_date"]] as const) {
      const t = await signed();
      void t.svc.check();
      await t.fail(1);
      void t.svc.check();
      await t.started(2);
      t.at.active = cloud(max);
      t.svc.serverChanged();
      if (phase === "ready") await t.finish(3);
      await t.svc.whenIdle();
      expect(t.svc.state).toMatchObject({ phase, failure: null });
    }
  });

  it("opens the .dmg by hand; an unsigned build only ever does that", async () => {
    const t = await signed();
    void t.svc.check();
    await t.fail(1);
    await t.svc.download();
    expect(t.opened).toEqual([`${DL}/v0.21.0/Axe-Desktop-0.21.0-arm64.dmg`]);
    const plain = await signed({ mode: "unsigned" });
    expect(await plain.svc.check()).toMatchObject({ phase: "available", failure: null });
    expect(await plain.svc.check()).toMatchObject({ phase: "available", failure: null });
    expect(plain.downloads).toEqual([]);
  });
});
