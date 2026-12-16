/**
 * Model-based test of `UpdateService` (axe-desktop-app.md §6.2 B), with the
 * real `ReleaseFeed` over a fake GitHub (`src/test/fake-github.ts`), the
 * real `AppSettingsStore` for the channel, a fake clock and a spy signed
 * updater. Each sequence is an unsigned or a signed build, installed from
 * beta or edge, maybe with `AXE_DESKTOP_CHANNEL` set.
 *
 * Generated: releases published on either channel (newer, or older than
 * the running build; their schema the same as this Mac's, newer, older or
 * unknown) and pulled again; checks meeting GitHub faults (rate limit as
 * 403 or 429, a 502, a dropped connection, an unreadable list, a channel
 * file for another version); time passing (the 6-hour timer, retries);
 * channel switches, also while a check is in flight; this Mac's database
 * migrating forward; background downloads failing; Download DMG and
 * Restart to install. After every step:
 *
 * - an unsigned build never touches the signed updater (never
 *   `quitAndInstall()`); `quitAndInstall()` runs only on Restart to
 *   install while an update is ready;
 * - an offer is above the running version (no downgrade) and on a feed
 *   the channel sees (beta never offers an edge build);
 * - a release whose schema is older than this Mac's is held, never
 *   offered;
 * - the state is the model's: phase, release, the channel and where it
 *   comes from; a fault keeps an offer already made, else shows an error;
 * - one timer at most; the next check is within 6 hours, after a rate
 *   limit when GitHub says it resets (at least a minute away);
 * - a signed download reads the release's own feed (`beta-mac.yml` for a
 *   beta release offered on Edge).
 */
import { describe, expect, it } from "vitest";
import { Coverage, fc, mbtCommands, mbtConfig, runMbt } from "@axe-os/ui/testing";
import type { UpdateChannel } from "../../shared/profiles";
import type { UpdatePhase, UpdateState } from "../../shared/updates";
import { API, DL, FakeGithub, tagOf, type FakeRelease, type GithubFault } from "../../test/fake-github";
import { AppSettingsStore } from "../settings";
import { ReleaseFeed } from "./release-feed";
import { compareVersions } from "./semver";
import { CHECK_EVERY_MS, RETRY_MS, UpdateError, UpdateService, type Clock, type SignedUpdater } from "./update-service";

const config = mbtConfig({ cases: 100, seed: 20261215 });
const COMMAND = "npm -w axe-desktop test";
const H = 60 * 60_000;
const T0 = Date.UTC(2026, 11, 15, 12);

type Fault = Exclude<GithubFault, "ok"> | "yml_mismatch";
type Model = {
  mode: "unsigned" | "signed";
  current: string;
  stored: UpdateChannel;
  env: UpdateChannel | null;
  published: FakeRelease[];
  local: number;
  now: number;
  next: number | null;
  phase: UpdatePhase;
  release: FakeRelease | null;
  downloadFails: boolean;
  installs: number;
  opened: string[];
  // Version counters (the model owns them, so a replay is the same).
  betaMinor: number;
  run: number;
  oldPatch: number;
};

class FakeClock implements Clock {
  private timers = new Map<number, { at: number; fn: () => void }>();
  private id = 0;
  constructor(public t: number) {}
  now() {
    return this.t;
  }
  setTimeout(fn: () => void, ms: number) {
    this.timers.set(++this.id, { at: this.t + ms, fn });
    return this.id;
  }
  clearTimeout(t: unknown) {
    this.timers.delete(t as number);
  }
  get pending() {
    return this.timers.size;
  }
  async advance(ms: number, idle: () => Promise<void>) {
    const end = this.t + ms;
    for (;;) {
      const due = [...this.timers.entries()].filter(([, v]) => v.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      this.timers.delete(due[0]);
      this.t = due[1].at;
      due[1].fn();
      await idle();
    }
    this.t = end;
  }
}

class SpyUpdater implements SignedUpdater {
  downloads: string[] = [];
  quits = 0;
  touched = 0;
  fail = false;
  async download(r: { base: string; channel: UpdateChannel; version: string }) {
    this.touched++;
    this.downloads.push(`${r.channel} ${r.version} ${r.base}`);
    if (this.fail) throw new Error("signature check failed");
  }
  quitAndInstall() {
    this.touched++;
    this.quits++;
  }
}

type Real = { gh: FakeGithub; clock: FakeClock; settings: AppSettingsStore; svc: UpdateService; updater: SpyUpdater; local: { v: number } };

const cov = new Coverage("update-service", {
  states: ["up_to_date", "available", "ready", "held", "error"],
  transitions: ["publish", "unpublish", "check", "tick", "switch", "switch_mid_check", "migrate", "download_dmg", "install", "download_fails"],
  guards: ["newer_release", "schema_guard", "env_lock", "install_ready"],
  invariants: ["unsigned_never_installs", "no_downgrade", "channel_feed", "schema_guard", "model_state", "one_timer", "next_check", "download_feed"],
  faults: ["rate_limited_403", "rate_limited_429", "server_error", "network", "malformed", "yml_mismatch", "download_failed"],
});

const channelOf = (m: Model) => m.env ?? m.stored;
const offering = (p: UpdatePhase) => p === "available" || p === "downloading" || p === "ready";

/** The model's side of one successful check. */
function checkOk(m: Model) {
  m.next = m.now + CHECK_EVERY_MS;
  const ch = channelOf(m);
  const seen = m.published.filter((r) => (ch === "edge" || r.channel === "beta") && compareVersions(r.version, m.current) > 0);
  cov.guard("newer_release", seen.length > 0);
  const top = seen.reduce<FakeRelease | null>((a, b) => (!a || compareVersions(b.version, a.version) > 0 ? b : a), null);
  if (!top) {
    if (m.phase !== "ready") {
      m.phase = "up_to_date";
      m.release = null;
    }
    return;
  }
  const held = top.schema !== null && top.schema < m.local;
  cov.guard("schema_guard", !held);
  if (held) {
    if (m.phase !== "ready") {
      m.phase = "held";
      m.release = top;
    }
    return;
  }
  if (m.phase === "ready" && m.release?.version === top.version) return;
  m.release = top;
  if (m.mode === "unsigned") m.phase = "available";
  else if (m.downloadFails) {
    m.phase = "available";
    cov.fault("download_failed", true);
  } else m.phase = "ready";
}

/** A check that met a fault: an offer stays, else an error; the retry is scheduled. */
function checkFailed(m: Model, f: Fault, gh: FakeGithub) {
  if (!offering(m.phase)) {
    m.phase = "error";
    m.release = null;
  }
  const at = f === "rate_limited_403" ? gh.resetAt * 1000 : f === "rate_limited_429" ? m.now + gh.retryAfter * 1000 : null;
  m.next = at === null ? m.now + RETRY_MS : Math.min(Math.max(at, m.now + 60_000), m.now + CHECK_EVERY_MS);
}

function reset(m: Model) {
  m.phase = "idle";
  m.release = null;
}

async function check(m: Model, r: Real) {
  const s: UpdateState = r.svc.state;
  const u = r.updater;
  if (m.mode === "unsigned") expect(u.touched).toBe(0);
  expect(u.quits).toBe(m.installs);
  cov.invariant("unsigned_never_installs");
  if (s.release && offering(s.phase)) {
    expect(compareVersions(s.release.version, m.current)).toBeGreaterThan(0);
    cov.invariant("no_downgrade");
    if (s.channel === "beta") expect(s.release.channel).toBe("beta");
    cov.invariant("channel_feed");
  }
  if (s.phase === "held") expect(s.held!.remote).toBeLessThan(s.held!.local);
  cov.invariant("schema_guard");
  expect({ phase: s.phase, version: s.release?.version ?? null, channel: s.channel, from: s.channelFrom }).toEqual({
    phase: m.phase,
    version: m.release?.version ?? null,
    channel: channelOf(m),
    from: m.env ? "env" : "settings",
  });
  if (s.phase === "error") expect(s.error).toBeTruthy();
  cov.invariant("model_state");
  expect(r.clock.pending).toBeLessThanOrEqual(1);
  cov.invariant("one_timer");
  if (m.next !== null) {
    expect(s.nextCheckAt && Date.parse(s.nextCheckAt)).toBe(m.next);
    expect(m.next).toBeGreaterThanOrEqual(m.now);
    expect(m.next).toBeLessThanOrEqual(m.now + CHECK_EVERY_MS);
    cov.invariant("next_check");
  }
  // A download reads the release's own feed file (an edge user offered a beta reads beta-mac.yml).
  if (m.mode === "signed" && s.phase === "ready") expect(u.downloads.at(-1)).toMatch(new RegExp(`^${s.release!.channel} ${s.release!.version.replace(/\./g, "\\.")} .*/${tagOf(m.release!)}$`));
  cov.invariant("download_feed");
  cov.state(s.phase);
}

type Cmd = fc.AsyncCommand<Model, Real>;

class Publish implements Cmd {
  constructor(
    readonly channel: UpdateChannel,
    readonly older: boolean,
    readonly schema: "same" | "higher" | "lower" | "unknown",
  ) {}
  check() {
    return true;
  }
  async run(m: Model, r: Real) {
    let version: string;
    if (this.older) version = `0.19.${m.oldPatch++}`;
    else if (this.channel === "beta") version = `0.${++m.betaMinor}.0`;
    else {
      const run = m.run++;
      version = `0.${m.betaMinor + 1}.0-edge.${run}.c${(run * 7919).toString(16).padStart(6, "0")}`;
    }
    const schema = this.schema === "unknown" ? null : m.local + (this.schema === "higher" ? 1 : this.schema === "lower" ? -1 : 0);
    const rel: FakeRelease = { version, channel: this.older ? "beta" : this.channel, schema };
    // A new edge build replaces the `edge` prerelease.
    if (rel.channel === "edge") m.published = m.published.filter((x) => x.channel !== "edge");
    m.published.unshift(rel);
    r.gh.publish(rel);
    cov.transition(m.phase, "publish", m.phase);
    await check(m, r);
  }
  toString() {
    return `Publish(${this.channel}, ${this.older ? "older" : "newer"}, schema ${this.schema})`;
  }
}

class Unpublish implements Cmd {
  check(m: Readonly<Model>) {
    return m.published.length > 0;
  }
  async run(m: Model, r: Real) {
    const gone = m.published.shift()!;
    r.gh.unpublish(gone.version);
    cov.transition(m.phase, "unpublish", m.phase);
    await check(m, r);
  }
  toString() {
    return "Unpublish(newest)";
  }
}

class Check implements Cmd {
  constructor(readonly fault: Fault | "ok") {}
  check() {
    return true;
  }
  async run(m: Model, r: Real) {
    const from = m.phase;
    r.gh.resetAt = Math.floor(m.now / 1000) + 1800;
    if (this.fault === "yml_mismatch") r.gh.ymlMismatch = true;
    else if (this.fault !== "ok") r.gh.fault = this.fault;
    const st = await r.svc.check();
    // A channel file only matters when there is a candidate to read it for.
    const ch = channelOf(m);
    const candidate = m.published.some((x) => (ch === "edge" || x.channel === "beta") && compareVersions(x.version, m.current) > 0);
    const failed = this.fault !== "ok" && (this.fault !== "yml_mismatch" || candidate);
    if (failed) {
      checkFailed(m, this.fault as Fault, r.gh);
      cov.fault(this.fault, st.error !== null);
    } else checkOk(m);
    r.gh.ymlMismatch = false;
    cov.transition(from, "check", m.phase);
    await check(m, r);
  }
  toString() {
    return `Check(${this.fault})`;
  }
}

class Tick implements Cmd {
  constructor(readonly ms: number) {}
  check() {
    return true;
  }
  async run(m: Model, r: Real) {
    const from = m.phase;
    const end = m.now + this.ms;
    while (m.next !== null && m.next <= end) {
      m.now = m.next;
      checkOk(m);
    }
    m.now = end;
    await r.clock.advance(this.ms, () => r.svc.whenIdle());
    cov.transition(from, "tick", m.phase);
    await check(m, r);
  }
  toString() {
    return `Tick(${this.ms / H}h)`;
  }
}

function switchModel(m: Model, to: UpdateChannel): boolean {
  const before = channelOf(m);
  m.stored = to;
  cov.guard("env_lock", !m.env);
  if (channelOf(m) === before) return false;
  reset(m);
  return true;
}

class Switch implements Cmd {
  constructor(readonly to: UpdateChannel) {}
  check() {
    return true;
  }
  async run(m: Model, r: Real) {
    const from = m.phase;
    if (switchModel(m, this.to)) checkOk(m);
    r.settings.set({ updateChannel: this.to });
    r.svc.channelChanged();
    await r.svc.whenIdle();
    cov.transition(from, "switch", m.phase);
    await check(m, r);
  }
  toString() {
    return `Switch(${this.to})`;
  }
}

/** A switch while a check of the old channel waits on a slow GitHub: its result is dropped. */
class SwitchMidCheck implements Cmd {
  check(m: Readonly<Model>) {
    return !offering(m.phase);
  }
  async run(m: Model, r: Real) {
    const from = m.phase;
    const to: UpdateChannel = channelOf(m) === "beta" ? "edge" : "beta";
    const open = r.gh.hold();
    const old = r.svc.check();
    r.settings.set({ updateChannel: to });
    r.svc.channelChanged();
    // Switched: the old check is dropped and the new channel is checked;
    // locked by the environment: the old check is the one that counts.
    switchModel(m, to);
    checkOk(m);
    open();
    await old;
    await r.svc.whenIdle();
    cov.transition(from, "switch_mid_check", m.phase);
    await check(m, r);
  }
  toString() {
    return "SwitchMidCheck";
  }
}

class Migrate implements Cmd {
  constructor(readonly by: number) {}
  check() {
    return true;
  }
  async run(m: Model, r: Real) {
    m.local += this.by;
    r.local.v = m.local;
    cov.transition(m.phase, "migrate", m.phase);
    await check(m, r);
  }
  toString() {
    return `Migrate(+${this.by})`;
  }
}

class DownloadFails implements Cmd {
  constructor(readonly fails: boolean) {}
  check(m: Readonly<Model>) {
    return m.mode === "signed";
  }
  async run(m: Model, r: Real) {
    m.downloadFails = this.fails;
    r.updater.fail = this.fails;
    cov.transition(m.phase, "download_fails", m.phase);
    await check(m, r);
  }
  toString() {
    return `DownloadFails(${this.fails})`;
  }
}

class DownloadDmg implements Cmd {
  check() {
    return true;
  }
  async run(m: Model, r: Real) {
    const ok = m.phase === "available";
    if (ok) {
      await r.svc.download();
      const v = m.release!.version;
      m.opened.push(`${DL}/${tagOf(m.release!)}/Axe-Desktop-${v}-arm64.dmg`);
    } else await expect(r.svc.download()).rejects.toMatchObject({ status: 409 });
    expect(openedLog.get(r)).toEqual(m.opened);
    cov.transition(m.phase, "download_dmg", m.phase);
    await check(m, r);
  }
  toString() {
    return "DownloadDmg";
  }
}

class Install implements Cmd {
  check() {
    return true;
  }
  async run(m: Model, r: Real) {
    const ok = m.mode === "signed" && m.phase === "ready";
    cov.guard("install_ready", ok);
    if (ok) {
      r.svc.install();
      m.installs++;
    } else expect(() => r.svc.install()).toThrow(UpdateError);
    cov.transition(m.phase, "install", m.phase);
    await check(m, r);
  }
  toString() {
    return "Install";
  }
}

const openedLog = new WeakMap<Real, string[]>();

const channel = fc.constantFrom<UpdateChannel>("beta", "edge");
const commands = [
  fc
    .tuple(channel, fc.constantFrom(false, false, false, true), fc.constantFrom<"same" | "higher" | "lower" | "unknown">("same", "same", "higher", "lower", "unknown"))
    .map(([c, o, s]) => new Publish(c, o, s)),
  fc.constant(new Unpublish()),
  fc
    .constantFrom<Fault | "ok">("ok", "ok", "ok", "rate_limited_403", "rate_limited_429", "server_error", "network", "malformed", "yml_mismatch")
    .map((f) => new Check(f)),
  fc.constantFrom(H, 6 * H, 7 * H, 13 * H).map((ms) => new Tick(ms)),
  channel.map((c) => new Switch(c)),
  fc.constant(new SwitchMidCheck()),
  fc.integer({ min: 1, max: 3 }).map((n) => new Migrate(n)),
  fc.boolean().map((b) => new DownloadFails(b)),
  fc.constant(new DownloadDmg()),
  fc.constant(new Install()),
];

type Setup = { mode: "unsigned" | "signed"; from: UpdateChannel; env: UpdateChannel | null };

async function build(p: Setup): Promise<{ model: Model; real: Real }> {
  const current = p.from === "beta" ? "0.20.0" : "0.21.0-edge.5.c00abcd";
  const gh = new FakeGithub();
  const clock = new FakeClock(T0);
  const settings = new AppSettingsStore(null, { env: p.env ? { AXE_DESKTOP_CHANNEL: p.env } : {} });
  settings.set({ updateChannel: p.from });
  const updater = new SpyUpdater();
  const local = { v: 52 };
  const opened: string[] = [];
  const svc = new UpdateService({
    mode: p.mode,
    current,
    channel: () => settings.channel(),
    feed: new ReleaseFeed({ fetch: (u, i) => gh.fetch(u, i), now: () => clock.now(), api: API }),
    localSchema: () => local.v,
    // Given in both modes: an unsigned build must leave it alone.
    updater,
    clock,
    openExternal: (u) => void opened.push(u),
  });
  const real: Real = { gh, clock, settings, svc, updater, local };
  openedLog.set(real, opened);
  const model: Model = {
    mode: p.mode,
    current,
    stored: p.from,
    env: p.env,
    published: [],
    local: 52,
    now: T0,
    next: null,
    phase: "idle",
    release: null,
    downloadFails: false,
    installs: 0,
    opened: [],
    betaMinor: 20,
    run: 6,
    oldPatch: 0,
  };
  // An installed build checks on launch: an empty feed.
  svc.start();
  await svc.whenIdle();
  checkOk(model);
  return { model, real };
}

describe("UpdateService (MBT)", () => {
  it("prompts unsigned, installs signed, follows the channel, holds older schemas, rides out GitHub faults", async () => {
    await runMbt(
      fc.asyncProperty(
        fc.record<Setup>({ mode: fc.constantFrom("unsigned", "signed"), from: channel, env: fc.constantFrom<UpdateChannel | null>(null, null, null, "beta", "edge") }),
        mbtCommands(config, commands, { maxCommands: 30, size: "+2" }),
        async (setup, cmds) => {
          cov.sequence();
          const { model, real } = await build(setup);
          await check(model, real);
          // Seed: something on the feed, so most sequences have an offer to work with.
          const seed = [new Publish(channelOf(model), false, "same"), new Check("ok")];
          await fc.asyncModelRun(() => ({ model, real }), [...seed, ...cmds]);
          real.svc.stop();
        },
      ),
      config,
      COMMAND,
    );
    cov.write(config, COMMAND);
    const missing = cov.missing();
    expect(missing.invariants).toEqual([]);
    expect(missing.transitions).toEqual([]);
    expect(missing.faults).toEqual([]);
    expect(missing.guards).toEqual([]);
    expect(missing.states).toEqual([]);
  }, 240_000);
});
