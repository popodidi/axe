/**
 * Model-based test of `UpdateService` (axe-desktop-app.md §6.2 B), with the
 * real `ReleaseFeed` over a fake GitHub (`src/test/fake-github.ts`), the
 * a fake clock and a spy signed updater. Each sequence is an unsigned or
 * a signed build of Axe (`beta`, releases) or Axe Edge (`edge`), with
 * profiles whose servers publish a Desktop range (`desktop_compat`) or not,
 * and a host of our own that is asked for the newest version first: none,
 * one that knows, one that always says "nothing newer", one that is down.
 *
 * Generated: releases published on either channel (newer, or older than
 * the running build; their schema the same as this Mac's, newer, older or
 * unknown) and pulled again; checks meeting GitHub faults (rate limit as
 * 403 or 429, a 502, a dropped connection, an unreadable list, a channel
 * file for another version); time passing (the 6-hour timer, retries);
 * profile switches to a server with another range (none, around this
 * build, past it, below it), also while a check is in flight; this Mac's database
 * migrating forward; background downloads failing; Retry (pressed twice);
 * Download DMG and Restart to install. After every step:
 *
 * - an unsigned build never touches the signed updater (never
 *   `quitAndInstall()`); `quitAndInstall()` runs only on Restart to
 *   install while an update is ready;
 * - an offer is above the running version (no downgrade) and on a feed
 *   the channel sees (beta never offers an edge build); Axe offers only a
 *   release inside the active server's range, a newer one is `capped`,
 *   and another profile whose range stops below the offer is named;
 * - a release whose schema is older than this Mac's is held, never
 *   offered;
 * - the state is the model's: phase, release, channel and, when up to date,
 *   the version that waits for the server; a profile switch decides from the
 *   release list already fetched, and from the one a check it dropped still
 *   brings; a fault keeps an offer
 *   already made, else shows an error;
 * - a failed download is tried again by the next check, within 30 minutes,
 *   and also when GitHub does not answer, but never one replaced or held
 *   since; two presses of Retry download once;
 * - a 6-hour check leaves GitHub out only when our host says "nothing
 *   newer", Axe is up to date and GitHub is asked again within the day;
 * - one timer at most; the next check is within 6 hours, after a rate
 *   limit when GitHub says it resets (at least a minute away);
 * - a signed download reads the release's own feed (`beta-mac.yml` for a
 *   beta release offered on Edge).
 */
import { describe, expect, it } from "vitest";
import { Coverage, fc, mbtCommands, mbtConfig, runMbt } from "@axe-os/ui/testing";
import { inRange, type DesktopRange } from "../../shared/desktop-compat";
import type { UpdateChannel } from "../../shared/profiles";
import type { ServerRange, UpdatePhase, UpdateState } from "../../shared/updates";
import { API, DL, FakeGithub, tagOf, type FakeRelease, type GithubFault } from "../../test/fake-github";
import { ReleaseFeed } from "./release-feed";
import { compareVersions } from "../../shared/semver";
import { CHECK_EVERY_MS, GITHUB_EVERY_MS, RETRY_MS, UpdateError, UpdateService, type Clock, type SignedUpdater } from "./update-service";

const config = mbtConfig({ cases: 100, seed: 20261215 });
const COMMAND = "npm -w axe-desktop test";
const H = 60 * 60_000;
const T0 = Date.UTC(2026, 11, 15, 12);

type Fault = Exclude<GithubFault, "ok"> | "yml_mismatch";
type Host = "none" | "knows" | "stale" | "down";
type Model = {
  host: Host;
  /** When GitHub last answered. */
  githubAt: number;
  mode: "unsigned" | "signed";
  current: string;
  channel: UpdateChannel;
  /** The active profile's server range (null: none, unbounded). */
  range: DesktopRange | null;
  published: FakeRelease[];
  /** The release list as last fetched: a profile switch decides from it. */
  fetched: FakeRelease[];
  /** Changes to the published list, and how many the last fetch saw. */
  changes: number;
  seen: number;
  local: number;
  now: number;
  next: number | null;
  phase: UpdatePhase;
  release: FakeRelease | null;
  /** Downloads that failed in a row. */
  failures: number;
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

type Real = { gh: FakeGithub; clock: FakeClock; svc: UpdateService; updater: SpyUpdater; local: { v: number }; active: { v: ServerRange | null } };

/** Another profile's server, inactive throughout: it stops below 0.21.0. */
const OTHER: ServerRange = { profile: "pilot", host: "pilot.example", range: { min: "0.19.0", max: "0.21.0", recommended: "0.20.3" } };

const cov = new Coverage("update-service", {
  states: ["up_to_date", "available", "failed", "ready", "held", "error"],
  transitions: ["publish", "unpublish", "check", "tick", "switch", "switch_mid_check", "migrate", "retry", "download_dmg", "install", "download_fails"],
  guards: ["host_will_do", "newer_release", "schema_guard", "range_changed", "capped", "install_ready"],
  invariants: ["unsigned_never_installs", "no_downgrade", "channel_feed", "server_range", "elsewhere", "schema_guard", "model_state", "one_timer", "next_check", "retry_once", "download_feed", "github_asked"],
  faults: ["rate_limited_403", "rate_limited_429", "server_error", "network", "malformed", "yml_mismatch", "download_failed"],
});

/** What the app's channel sees above its version, inside the active range (Axe only). */
const seenOf = (m: Readonly<Model>, list: FakeRelease[]) =>
  list.filter((r) => (m.channel === "edge" || r.channel === "beta") && compareVersions(r.version, m.current) > 0 && (m.channel === "edge" || inRange(r.version, m.range)));
const offering = (p: UpdatePhase) => p === "available" || p === "downloading" || p === "failed" || p === "ready";

/** What our host names as the newest version of the channel. */
function hostSays(m: Readonly<Model>): string | null {
  if (m.host === "none" || m.host === "down") return null;
  const all = m.host === "knows" ? m.published.filter((r) => r.channel === m.channel) : [];
  return all.reduce((a, r) => (compareVersions(r.version, a) > 0 ? r.version : a), m.current);
}

/** A 6-hour check that our host answers alone: up to date, nothing waits for the server, and GitHub's turn is not due. */
function hostWillDo(m: Readonly<Model>): boolean {
  const waits = m.channel === "beta" && m.range !== null && m.fetched.some((r) => r.channel === "beta" && compareVersions(r.version, m.current) > 0);
  const yes = hostSays(m) === m.current && m.phase === "up_to_date" && !waits && m.now + CHECK_EVERY_MS - m.githubAt <= GITHUB_EVERY_MS;
  cov.guard("host_will_do", yes);
  return yes;
}

function fetchList(m: Model) {
  m.fetched = [...m.published];
  m.seen = m.changes;
}

/** The model's side of one successful check; `cached`: a profile switch,
 * deciding from the list last fetched with the 6-hour timer as it was. */
function checkOk(m: Model, cached = false) {
  if (!cached) {
    m.next = m.now + CHECK_EVERY_MS;
    m.githubAt = m.now;
    fetchList(m);
  }
  const seen = seenOf(m, m.fetched);
  cov.guard("newer_release", seen.length > 0);
  const top = seen.reduce<FakeRelease | null>((a, b) => (!a || compareVersions(b.version, a.version) > 0 ? b : a), null);
  if (!top) {
    if (m.phase !== "ready") {
      m.phase = "up_to_date";
      m.release = null;
      m.failures = 0;
    }
    return;
  }
  offer(m, top);
}

/** The newest release seen: held, offered or downloaded. */
function offer(m: Model, top: FakeRelease) {
  const held = top.schema !== null && top.schema < m.local;
  cov.guard("schema_guard", !held);
  if (held) {
    if (m.phase !== "ready") {
      m.phase = "held";
      m.release = top;
      m.failures = 0;
    }
    return;
  }
  if (m.phase === "ready" && m.release?.version === top.version) return;
  m.release = top;
  if (m.mode === "unsigned") m.phase = "available";
  else if (m.downloadFails) {
    m.phase = "failed";
    m.failures++;
    m.next = m.now + RETRY_MS;
    cov.fault("download_failed", true);
  } else {
    m.phase = "ready";
    m.failures = 0;
  }
}

/** A check that met a fault: an offer stays, else an error; the retry is scheduled. */
function checkFailed(m: Model, f: Fault, gh: FakeGithub) {
  // The list was read; its channel file was not.
  if (f === "yml_mismatch") fetchList(m);
  const outOfRange = m.channel === "beta" && m.phase !== "ready" && m.release !== null && !inRange(m.release.version, m.range);
  if (!offering(m.phase) || outOfRange) {
    m.phase = "error";
    m.release = null;
    m.failures = 0;
  }
  const at = f === "rate_limited_403" ? gh.resetAt * 1000 : f === "rate_limited_429" ? m.now + gh.retryAfter * 1000 : null;
  m.next = at === null ? m.now + RETRY_MS : Math.min(Math.max(at, m.now + 60_000), m.now + CHECK_EVERY_MS);
  // A failed download is tried again without GitHub's answer.
  if (m.phase === "failed") offer(m, m.release!);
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
    // A downloaded update stays ready across a profile switch.
    if (s.channel === "beta" && s.phase !== "ready") expect(inRange(s.release.version, m.range)).toBe(true);
    const offered = s.release.version;
    if (s.channel === "beta") expect(s.elsewhere).toEqual(compareVersions(offered, OTHER.range.max) >= 0 ? [OTHER] : []);
    cov.invariant("elsewhere");
  }
  if (s.channel === "edge") expect({ server: s.server, capped: s.capped }).toEqual({ server: null, capped: null });
  else if (s.phase !== "error" && s.phase !== "checking" && s.phase !== "idle") {
    expect(s.server ? { profile: s.server.profile, host: s.server.host, range: s.server.range } : null).toEqual(m.range ? { profile: "cloud", host: "cloud.example", range: m.range } : null);
    if (s.capped) {
      expect(m.range && !inRange(s.capped.latest, m.range)).toBe(true);
      expect(compareVersions(s.capped.latest, m.current)).toBeGreaterThan(0);
      if (s.release && s.phase !== "held") expect(compareVersions(s.capped.latest, s.release.version)).toBeGreaterThan(0);
    }
    // Up to date: whatever is newer on the list last read waits for the server.
    if (s.phase === "up_to_date") {
      const newer = m.range ? m.fetched.filter((x) => x.channel === "beta" && compareVersions(x.version, m.current) > 0).map((x) => x.version) : [];
      expect(s.capped?.latest ?? null).toBe(newer.sort(compareVersions).at(-1) ?? null);
    }
    cov.guard("capped", !!s.capped);
  }
  cov.invariant("server_range");
  if (s.phase === "held") expect(s.held!.remote).toBeLessThan(s.held!.local);
  cov.invariant("schema_guard");
  expect({ phase: s.phase, version: s.release?.version ?? null, channel: s.channel }).toEqual({
    phase: m.phase,
    version: m.release?.version ?? null,
    channel: m.channel,
  });
  if (s.phase === "error") expect(s.error).toBeTruthy();
  expect(s.failure).toEqual(m.failures ? { count: m.failures, reason: "The update did not pass its signature check." } : null);
  if (s.phase === "failed") expect(m.next! - m.now).toBeLessThanOrEqual(RETRY_MS);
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
    m.changes++;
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
    m.changes++;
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
    const candidate = seenOf(m, m.published).length > 0;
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
    const lists = r.gh.requests.list;
    let asks = 0;
    while (m.next !== null && m.next <= end) {
      m.now = m.next;
      if (hostWillDo(m)) m.next = m.now + CHECK_EVERY_MS;
      else {
        checkOk(m);
        asks++;
      }
    }
    m.now = end;
    await r.clock.advance(this.ms, () => r.svc.whenIdle());
    expect(r.gh.requests.list - lists).toBe(asks);
    cov.invariant("github_asked");
    cov.transition(from, "tick", m.phase);
    await check(m, r);
  }
  toString() {
    return `Tick(${this.ms / H}h)`;
  }
}

/** The ranges a profile's server may publish: none; around this build;
 * past it (Axe too old); below it (the server too old). */
const RANGES: (DesktopRange | null)[] = [
  null,
  { min: "0.19.0", max: "0.22.0", recommended: "0.21.0" },
  { min: "0.21.0", max: "0.24.0", recommended: "0.23.0" },
  { min: "0.18.0", max: "0.20.0", recommended: "0.19.3" },
];

/** Axe deciding again after a profile switch, from the list last fetched:
 * a candidate pulled since then fails on its channel file. */
function recheck(m: Model, gh: FakeGithub) {
  const seen = seenOf(m, m.fetched);
  const top = seen.reduce<FakeRelease | null>((a, b) => (!a || compareVersions(b.version, a.version) > 0 ? b : a), null);
  if (top && !m.published.some((x) => x.version === top.version)) checkFailed(m, "server_error", gh);
  else checkOk(m, true);
}

/** Switches to the profile `cloud` on a server publishing `range`; true
 * when Axe decides again (the range changed). */
function switchModel(m: Model, r: Real, range: DesktopRange | null): boolean {
  r.active.v = range ? { profile: "cloud", host: "cloud.example", range } : null;
  const changed = m.channel === "beta" && JSON.stringify(range) !== JSON.stringify(m.range);
  m.range = range;
  cov.guard("range_changed", changed);
  return changed;
}

class Switch implements Cmd {
  constructor(readonly to: number) {}
  check() {
    return true;
  }
  async run(m: Model, r: Real) {
    const from = m.phase;
    if (switchModel(m, r, RANGES[this.to])) recheck(m, r.gh);
    r.svc.serverChanged();
    await r.svc.whenIdle();
    cov.transition(from, "switch", m.phase);
    await check(m, r);
  }
  toString() {
    return `Switch(${JSON.stringify(RANGES[this.to])})`;
  }
}

/** A profile switch while a check waits on a slow GitHub: Axe drops that
 * check and decides from the list it already has, then from the list that
 * check still brings; the same range (or Axe Edge) keeps the check that was
 * running. */
class SwitchMidCheck implements Cmd {
  constructor(readonly to: number) {}
  check(m: Readonly<Model>) {
    return !offering(m.phase);
  }
  async run(m: Model, r: Real) {
    const from = m.phase;
    const open = r.gh.hold();
    const old = r.svc.check();
    const changed = switchModel(m, r, RANGES[this.to]);
    r.svc.serverChanged();
    if (changed) {
      recheck(m, r.gh);
      // The dropped check still read the list, and Axe decides from it when it changed; the 6-hour timer stands.
      const news = m.seen !== m.changes;
      fetchList(m);
      m.githubAt = m.now;
      if (news) checkOk(m, true);
    } else checkOk(m);
    open();
    await old;
    await r.svc.whenIdle();
    cov.transition(from, "switch_mid_check", m.phase);
    await check(m, r);
  }
  toString() {
    return `SwitchMidCheck(${JSON.stringify(RANGES[this.to])})`;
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

/** Retry, pressed twice; `fault`: GitHub does not answer. */
class Retry implements Cmd {
  constructor(readonly fault: "ok" | "network") {}
  check(m: Readonly<Model>) {
    return m.phase === "failed";
  }
  async run(m: Model, r: Real) {
    const from = m.phase;
    const before = r.updater.downloads.length;
    r.gh.fault = this.fault;
    const first = r.svc.check();
    expect(r.svc.state.phase).toBe("downloading");
    await Promise.all([first, r.svc.check()]);
    if (this.fault === "ok") checkOk(m);
    else checkFailed(m, this.fault, r.gh);
    expect(r.updater.downloads.length - before).toBe(m.phase === "failed" || m.phase === "ready" ? 1 : 0);
    cov.invariant("retry_once");
    cov.transition(from, "retry", m.phase);
    await check(m, r);
  }
  toString() {
    return `Retry(${this.fault})`;
  }
}

class DownloadDmg implements Cmd {
  check() {
    return true;
  }
  async run(m: Model, r: Real) {
    const ok = m.phase === "available" || m.phase === "failed";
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
  fc.integer({ min: 0, max: RANGES.length - 1 }).map((i) => new Switch(i)),
  fc.integer({ min: 0, max: RANGES.length - 1 }).map((i) => new SwitchMidCheck(i)),
  fc.integer({ min: 1, max: 3 }).map((n) => new Migrate(n)),
  fc.boolean().map((b) => new DownloadFails(b)),
  fc.constantFrom<"ok" | "network">("ok", "network").map((f) => new Retry(f)),
  fc.constant(new DownloadDmg()),
  fc.constant(new Install()),
];

type Setup = { mode: "unsigned" | "signed"; from: UpdateChannel; range: number; host: Host; fails: boolean };

async function build(p: Setup): Promise<{ model: Model; real: Real }> {
  const current = p.from === "beta" ? "0.20.0" : "0.21.0-edge.5.c00abcd";
  const gh = new FakeGithub();
  const clock = new FakeClock(T0);
  const range = RANGES[p.range];
  const active = { v: range ? { profile: "cloud", host: "cloud.example", range } : null };
  const updater = new SpyUpdater();
  updater.fail = p.fails;
  const local = { v: 52 };
  const opened: string[] = [];
  const svc = new UpdateService({
    mode: p.mode,
    current,
    channel: p.from,
    servers: () => ({ active: active.v, others: [OTHER] }),
    feed: new ReleaseFeed({ fetch: (u, i) => gh.fetch(u, i), now: () => clock.now(), api: API }),
    newestVersion: p.host === "none" ? undefined : { ask: async () => hostSays(model) },
    localSchema: () => local.v,
    // Given in both modes: an unsigned build must leave it alone.
    updater,
    clock,
    openExternal: (u) => void opened.push(u),
  });
  const real: Real = { gh, clock, svc, updater, local, active };
  openedLog.set(real, opened);
  const model: Model = {
    host: p.host,
    githubAt: T0,
    mode: p.mode,
    current,
    channel: p.from,
    range,
    published: [],
    fetched: [],
    changes: 0,
    seen: 0,
    local: 52,
    now: T0,
    next: null,
    phase: "idle",
    release: null,
    failures: 0,
    downloadFails: p.fails,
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
  it("prompts unsigned, installs signed, follows the channel and the server range, holds older schemas, rides out GitHub faults", async () => {
    await runMbt(
      fc.asyncProperty(
        fc.record<Setup>({ mode: fc.constantFrom("unsigned", "signed"), from: channel, range: fc.integer({ min: 0, max: RANGES.length - 1 }), host: fc.constantFrom<Host>("none", "knows", "stale", "down"), fails: fc.boolean() }),
        mbtCommands(config, commands, { maxCommands: 30, size: "+2" }),
        async (setup, cmds) => {
          cov.sequence();
          const { model, real } = await build(setup);
          await check(model, real);
          // Seed: something on the feed, so most sequences have an offer to work with.
          const seed = [new Publish(model.channel, false, "same"), new Check("ok")];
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
