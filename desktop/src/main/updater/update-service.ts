/**
 * UpdateService: Desktop's own updates (axe-desktop-app.md §3.7), one
 * interface for both modes.
 *
 * It checks the release feed (GitHub Releases, `release-feed.ts`) for the
 * app's channel (Axe: releases; Axe Edge: `edge`) on launch, every 6 hours
 * and on request, and picks the newest release above the running version
 * (never a lower one).
 *
 * A build with a telemetry destination asks that host for the newest
 * version first (`newest-version.ts`). All its answer can do is save the
 * request to GitHub, when a 6-hour check has nothing to tell: "nothing
 * newer", while Axe is up to date and GitHub said the same within the day.
 * Every other check asks GitHub at the same time and does not wait. What is
 * offered always comes from GitHub.
 *
 * Axe offers only a release inside the active profile's server range
 * (`desktop_compat`, `servers`): a newer one is `capped` until that server
 * updates. Another profile's server never holds an update back: when its
 * range stops below the offer, the offer names it (`elsewhere`). A profile
 * switch (`serverChanged`) decides again from the list already fetched, and
 * once more when a check it dropped brings a newer list.
 * Axe Edge ignores ranges (it follows `main`; `desktop-compat.ts`).
 *
 * - Unsigned (a dry run or a local build, and releases before v0.17): the offer
 *   is "Update available — Download DMG ↗" (`download()` opens the `.dmg`
 *   in the browser). It never touches the signed updater, so never
 *   `quitAndInstall()`.
 * - Signed (a Developer ID build): the update downloads in the background
 *   (`SignedUpdater`, electron-updater), then "Update ready — Restart to
 *   install" (`install()`: `quitAndInstall()`); Squirrel.Mac also installs
 *   a downloaded update on quit (never an older one: downgrades are off).
 *   A download that fails is `failed`, with the reason in plain words
 *   (`download-failure.ts`). Every check from there is the retry: Retry,
 *   Check for Updates, and one by itself after 30 minutes. It asks GitHub
 *   first, so a release that was replaced or is now held is not downloaded;
 *   when GitHub does not answer, it tries the offered release again.
 *
 * A newer release whose database schema is older than this Mac's data
 * (`localSchema`) is `held`, never offered: axe migrations run forward only.
 * A downloaded update stays ready across a profile switch: it was inside
 * the active range when it downloaded.
 *
 * A local node paused by its server's `min_node_protocol` (HTTP 426,
 * `setNodeSkew`) makes the update required: the banner says so and checks
 * at once, and keeps saying so until the skew is gone.
 *
 * Edge builds ship as their own app, Axe Edge, beside Axe. On Axe the
 * channel is always releases; someone who chose Edge in an earlier build
 * (`toAxeEdge`) and has nothing newer on releases is told so (`moved`):
 * "Edge builds now ship as Axe Edge" with Axe Edge's newest build
 * (`download()` opens its `.dmg`), never "Up to date". It stops once Axe
 * Edge has run on this Mac (index.ts).
 *
 * A failed check (offline, GitHub's rate limit, a bad feed) keeps an offer
 * already made, says what failed and tries again: after the rate limit
 * resets, or in 30 minutes.
 */
import { inRange, rangeFit, type DesktopRange } from "../../shared/desktop-compat";
import type { UpdateChannel } from "../../shared/profiles";
import { compareVersions } from "../../shared/semver";
import { UPDATE_IDLE, type ServerRange, type UpdateMode, type UpdateRelease, type UpdateState } from "../../shared/updates";
import { downloadFailure } from "./download-failure";
import { FeedError, type Candidate, type FeedRelease } from "./release-feed";

export const CHECK_EVERY_MS = 6 * 60 * 60_000;
export const RETRY_MS = 30 * 60_000;
/** GitHub is asked at least this often, whatever our host says. */
export const GITHUB_EVERY_MS = 24 * 60 * 60_000;
const MIN_RETRY_MS = 60_000;

/** The signed-mode installer (electron-updater in `signed-updater.ts`). */
export interface SignedUpdater {
  /** Downloads the release whose files live at `base` (its `<channel>-mac.yml`, then the `.zip`). */
  download(r: { base: string; channel: UpdateChannel; version: string }): Promise<void>;
  quitAndInstall(): void;
}

export type Timer = unknown;
export type Clock = { now(): number; setTimeout(fn: () => void, ms: number): Timer; clearTimeout(t: Timer): void };

export const realClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref?.();
    return t;
  },
  clearTimeout: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
};

export type UpdateDeps = {
  mode: UpdateMode;
  /** This app's version. */
  current: string;
  /** The app's channel (Axe `beta`, Axe Edge `edge`). */
  channel: UpdateChannel;
  feed: {
    newest(channel: UpdateChannel, current: string, range?: DesktopRange | null, opts?: { cached?: boolean }): Promise<Candidate | null>;
    /** How many release lists were read: a change means a new list. */
    readonly lists?: number;
    /** The newest version above `current` in any range, from the last fetch. */
    latest?(channel: UpdateChannel, current: string): string | null;
    /** Axe: Axe Edge's newest build above `current`, from the last fetch. */
    axeEdge?(current: string): FeedRelease | null;
  };
  /** Our host's word on the newest version; null for any answer but a clear one. */
  newestVersion?: { ask(): Promise<string | null> };
  /** Axe: whether to point at Axe Edge (the user chose Edge, and Axe Edge
   * has not run on this Mac). Axe Edge leaves it out. */
  toAxeEdge?: () => boolean;
  /** The active profile's server range and the other profiles' last seen
   * ones (a server with no `desktop_compat` is left out: unbounded). */
  servers?: () => { active: ServerRange | null; others: ServerRange[] };
  /** The newest axe database schema on this Mac, or null when unknown. */
  localSchema: () => number | null;
  /** Signed mode only. */
  updater?: SignedUpdater;
  clock?: Clock;
  openExternal: (url: string) => Promise<void> | void;
  /** Just before `quitAndInstall()`: Desktop is quitting. */
  beforeInstall?: () => void;
  /** An update to this version did not download, for the `count`th time in a row. */
  onFailed?: (version: string, error: unknown, count: number) => void;
};

export class UpdateError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

const release = (c: Candidate): UpdateRelease => ({ version: c.version, channel: c.channel, page: c.page, schema: c.schema });
/** Where a release's files are downloaded from (its `<channel>-mac.yml` names the `.zip`). */
const baseOf = (c: Candidate) => c.dmg.slice(0, c.dmg.lastIndexOf("/"));

export class UpdateService {
  private s: UpdateState;
  private offer: Candidate | null = null;
  private gen = 0;
  private inflight: Promise<UpdateState> | null = null;
  private timer: Timer | null = null;
  /** Somebody asked for a check while one was running. */
  private joined = false;
  /** When GitHub last answered a check. */
  private githubAt: number | null = null;
  private readonly clock: Clock;
  private readonly listeners = new Set<(s: UpdateState) => void>();

  constructor(private readonly d: UpdateDeps) {
    this.clock = d.clock ?? realClock;
    this.s = UPDATE_IDLE(d.mode, d.channel, d.current);
  }

  get state(): UpdateState {
    return structuredClone(this.s);
  }

  onChange(fn: (s: UpdateState) => void): () => void {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }

  private set(patch: Partial<UpdateState>) {
    this.s = { ...this.s, ...patch };
    const v = this.state;
    for (const fn of this.listeners) fn(v);
  }

  private signed() {
    return this.d.mode === "signed" && !!this.d.updater;
  }

  /** On launch: the first check now, then every 6 hours. */
  start() {
    if (this.d.mode === "off") return;
    void this.check();
  }

  stop() {
    if (this.timer !== null) this.clock.clearTimeout(this.timer);
    this.timer = null;
  }

  private schedule(at: number) {
    this.stop();
    const ms = Math.max(0, at - this.clock.now());
    this.timer = this.clock.setTimeout(() => {
      this.timer = null;
      void this.check(false, true);
    }, ms);
    this.set({ nextCheckAt: new Date(at).toISOString() });
  }

  /** The local node's 426 skew (null: none). A new skew checks now. */
  setNodeSkew(skew: UpdateState["nodeSkew"]) {
    const cur = this.s.nodeSkew;
    if (JSON.stringify(cur) === JSON.stringify(skew)) return;
    this.set({ nodeSkew: skew });
    if (skew && !cur && this.s.phase !== "checking" && this.s.phase !== "downloading" && this.s.phase !== "ready") void this.check();
  }

  /** Axe Edge follows `main`: no server range applies. */
  private ranged() {
    return this.d.channel === "beta";
  }

  private servers(): { active: ServerRange | null; others: ServerRange[] } {
    const s = this.d.servers?.() ?? { active: null, others: [] };
    return this.ranged() ? s : { active: null, others: [] };
  }

  /** The active profile, or a server's range, changed: decide again from
   * the release list already fetched (no request to GitHub). */
  serverChanged() {
    if (this.d.mode === "off" || !this.ranged()) return;
    const active = this.servers().active;
    const cur = this.s.server;
    if (JSON.stringify(active) === JSON.stringify(cur && { profile: cur.profile, host: cur.host, range: cur.range })) return;
    this.gen++;
    this.inflight = null;
    // What waited for the old server says nothing about the new one.
    this.set({ capped: null });
    void this.check(true);
  }

  /** Checks now (launch, the 6-hour timer (`timed`), Check for Updates). A check already running is joined. */
  check(cached = false, timed = false): Promise<UpdateState> {
    if (this.d.mode === "off") return Promise.resolve(this.state);
    if (this.inflight) {
      if (!cached && !timed) this.joined = true;
      return this.inflight;
    }
    const gen = this.gen;
    const p = this.run(gen, cached, timed).finally(() => {
      if (this.inflight === p) this.inflight = null;
    });
    this.inflight = p;
    return p;
  }

  /** Whether "nothing newer" from our host is enough for a 6-hour check. */
  private hostWillDo(): boolean {
    const { phase, error, capped, nodeSkew } = this.s;
    if (phase !== "up_to_date" || error || capped || nodeSkew || this.d.toAxeEdge?.() || this.githubAt === null) return false;
    const age = this.clock.now() - this.githubAt;
    // The next check would be too late.
    return age >= 0 && age + CHECK_EVERY_MS <= GITHUB_EVERY_MS;
  }

  private async run(gen: number, cached: boolean, timed: boolean): Promise<UpdateState> {
    const hostWillDo = timed && this.hostWillDo();
    this.joined = false;
    const newest = cached ? null : this.d.newestVersion?.ask().catch(() => null);
    const offering = this.s.phase === "available" || this.s.phase === "ready";
    // The download failed, or a profile switch dropped it: this check starts it again.
    const again = this.s.phase === "failed" || this.s.phase === "downloading" ? this.offer : null;
    if (again) this.set({ phase: "downloading", error: null });
    else if (!offering) this.set({ phase: "checking" });
    const { channel, current } = { channel: this.s.channel, current: this.d.current };
    const { active, others } = this.servers();
    const range = active?.range ?? null;
    this.set({ server: active ? { ...active, fit: rangeFit(current, active.range) } : null });
    let found: Candidate | null;
    let checkedAt = this.s.checkedAt;
    const lists = this.d.feed.lists;
    try {
      let known = cached;
      if (hostWillDo) {
        const latest = await newest;
        // Meanwhile somebody may have asked, or a node may wait for an update.
        known = !!latest && compareVersions(latest, current) <= 0 && !this.joined && !this.s.nodeSkew;
      }
      found = await this.d.feed.newest(channel, current, range, { cached: known });
      const now = this.clock.now();
      if (!known) this.githubAt = now;
      if (gen === this.gen) {
        // A profile switch decides from the last fetch: the 6-hour timer stands.
        if (!cached || this.timer === null) this.schedule(now + CHECK_EVERY_MS);
        checkedAt = new Date(now).toISOString();
      }
    } catch (e) {
      if (gen !== this.gen) return this.dropped(lists);
      const now = this.clock.now();
      const fe = e instanceof FeedError ? e : null;
      const message = fe?.kind === "rate_limited" ? "GitHub's rate limit: checking again when it resets" : e instanceof Error ? e.message : String(e);
      const retry = fe?.kind === "rate_limited" && fe.retryAt ? Math.min(Math.max(fe.retryAt, now + MIN_RETRY_MS), now + CHECK_EVERY_MS) : now + RETRY_MS;
      // An offer outlives a failed check only inside the active server's range
      // (a profile switch may have moved it); a downloaded update always stays.
      const kept = this.s.phase === "ready" || !range || !this.s.release || inRange(this.s.release.version, range);
      this.schedule(retry);
      if (!again || !kept) {
        if (offering && kept) this.set({ error: message, checkedAt: new Date(now).toISOString() });
        else {
          this.offer = null;
          this.set({ phase: "error", release: null, held: null, failure: null, error: message, checkedAt: new Date(now).toISOString() });
        }
        return this.state;
      }
      found = again;
    }
    if (gen !== this.gen) return this.dropped(lists);
    const latest = range ? (this.d.feed.latest?.(channel, current) ?? null) : null;
    const local = this.d.localSchema();
    const held = found !== null && found.schema !== null && local !== null && found.schema < local;
    // A ready update stays unless a found, unheld release replaces it.
    const offered = this.s.phase === "ready" && (!found || held) ? this.s.release?.version : found?.version;
    const capped =
      active && latest && !inRange(latest, active.range) && (!offered || compareVersions(latest, offered) > 0)
        ? { latest, host: active.host, max: active.range.max }
        : null;
    this.set({
      capped,
      elsewhere: offered ? others.filter((o) => compareVersions(offered, o.range.max) >= 0) : [],
    });
    if (!found) {
      const edge = this.movedTo(current);
      // A downloaded update stays ready (it was verified) even if the feed lost it.
      if (this.s.phase === "ready") this.set({ checkedAt, error: null });
      else if (edge) {
        this.offer = { ...edge, schema: null };
        this.set({ phase: "moved", release: release(this.offer), held: null, failure: null, error: null, checkedAt });
      } else {
        this.offer = null;
        this.set({ phase: "up_to_date", release: null, held: null, failure: null, error: null, checkedAt });
      }
      return this.state;
    }
    if (held && found.schema !== null && local !== null) {
      if (this.s.phase !== "ready") {
        this.offer = null;
        this.set({ phase: "held", release: release(found), held: { local, remote: found.schema }, failure: null, error: null, checkedAt });
      }
      return this.state;
    }
    if (this.s.phase === "ready" && this.offer?.version === found.version) {
      this.set({ checkedAt, error: null });
      return this.state;
    }
    this.offer = found;
    if (!this.signed()) {
      this.set({ phase: "available", release: release(found), held: null, error: null, checkedAt });
      return this.state;
    }
    this.set({ phase: "downloading", release: release(found), held: null, error: null, checkedAt });
    try {
      // The release's own feed file: an edge user offered a beta release reads beta-mac.yml.
      await this.d.updater!.download({ base: baseOf(found), channel: found.channel, version: found.version });
    } catch (e) {
      if (gen !== this.gen || this.offer !== found) return this.state;
      const count = (this.s.failure?.count ?? 0) + 1;
      this.d.onFailed?.(found.version, e, count);
      this.set({ phase: "failed", failure: { count, reason: downloadFailure(e) } });
      this.schedule(this.clock.now() + RETRY_MS);
      return this.state;
    }
    if (gen !== this.gen || this.offer !== found) return this.state;
    this.set({ phase: "ready", failure: null });
    // The timer may have gone off during a long download.
    if (this.timer === null) this.schedule(this.clock.now() + CHECK_EVERY_MS);
    return this.state;
  }

  /** A check that a profile switch dropped. The switch decided from the list
   * of that moment; when a new one was read since (`lists`: the count before),
   * decide from it too, else what it brought is missed until a later check. */
  private async dropped(lists: number | undefined): Promise<UpdateState> {
    if (this.d.feed.lists === lists) return this.state;
    await this.inflight;
    return this.check(true);
  }

  /** Axe Edge's newer build when Axe points at it (`toAxeEdge`), else null. */
  private movedTo(current: string): FeedRelease | null {
    return this.d.toAxeEdge?.() ? (this.d.feed.axeEdge?.(current) ?? null) : null;
  }

  /** Resolves once no check is running (tests). */
  async whenIdle(): Promise<void> {
    while (this.inflight) await this.inflight.catch(() => {});
  }

  /** "Download DMG ↗" ("Download Axe Edge ↗" when `moved`, "Download manually ↗" when `failed`): opens the offered `.dmg` in the browser. */
  async download(): Promise<void> {
    if ((this.s.phase !== "available" && this.s.phase !== "moved" && this.s.phase !== "failed") || !this.offer) throw new UpdateError("No update to download", 409);
    await this.d.openExternal(this.offer.dmg);
  }

  /** "Restart to install" (signed, downloaded): quits and installs. */
  install() {
    if (!this.signed()) throw new UpdateError("This build cannot install updates itself: download the DMG", 409);
    if (this.s.phase !== "ready") throw new UpdateError("No update is ready to install", 409);
    this.d.beforeInstall?.();
    this.d.updater!.quitAndInstall();
  }
}
