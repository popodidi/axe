/**
 * The Desktop release feed on GitHub Releases (`popodidi/axe`, no other
 * host; axe-desktop-app.md §3.7), read with the public REST API. Each
 * release holds both products, Axe Core and Axe Desktop:
 *
 * - `beta`: a `v*` release (`.github/workflows/release.yml`) carrying Axe
 *   (`Axe.app`) as `Axe-Desktop-<version>-arm64.dmg` and `beta-mac.yml`;
 *   its version is the tag's.
 * - `edge`: the one rolling `edge` prerelease (`.github/workflows/image.yml`)
 *   carrying Axe Edge (`Axe Edge.app`) as `Axe-Edge-<version>-arm64.dmg`
 *   and `edge-mac.yml`; its version, `<next minor>-edge.<run>.<sha>`, is
 *   the `.dmg`'s. Older edge releases carried the one app as
 *   `Axe-Desktop-<version>-arm64.dmg`.
 *
 * Each app reads only its own files (`app`): Axe Edge only Axe Edge's on
 * `edge`; Axe the `Axe-Desktop-` (or `Axe-`) ones, so on its `beta`
 * channel it sees beta releases and on `edge` also the older edge builds
 * of the one app (a release outranks the edge builds before it). The newest one above the running
 * version is the candidate (never a lower one: no downgrades); its
 * `<channel>-mac.yml` gives the database schema it ships
 * (`axeSchemaVersion`, added by .github/workflows/build-desktop.yml).
 *
 * Axe also notes Axe Edge's build on `edge` (`axeEdge`), never as an
 * update: Axe tells someone who chose Edge that edge builds now ship as
 * Axe Edge (update-service.ts).
 *
 * Axe offers only a release inside the active profile's server range
 * (`desktop_compat`, `[min, max)`; `range` below): a newer one waits for
 * the server (`latest` names it).
 *
 * The list is fetched with `If-None-Match`, so an unchanged feed costs no
 * rate limit; a rate-limit refusal says when to try again. A profile
 * switch reads the list already fetched (`cached`): no request at all.
 */
import type { UpdateChannel } from "../../shared/profiles";
import { inRange, type DesktopRange } from "../../shared/desktop-compat";
import { compareVersions, parseSemver } from "../../shared/semver";

export const FEED_REPO = "popodidi/axe";
export const GITHUB_API = "https://api.github.com";

export type FeedRelease = {
  version: string;
  channel: UpdateChannel;
  tag: string;
  page: string;
  dmg: string;
  yml: string;
};

export type Candidate = FeedRelease & { schema: number | null };

export type FeedErrorKind = "rate_limited" | "network" | "http" | "malformed";

export class FeedError extends Error {
  constructor(
    message: string,
    readonly kind: FeedErrorKind,
    /** rate_limited: when GitHub takes requests again (ms since the epoch). */
    readonly retryAt?: number,
  ) {
    super(message);
  }
}

export type FeedOptions = {
  /** Which app reads the feed (default Axe, `stable`). */
  app?: "stable" | "edge";
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  now: () => number;
  /** The API base (tests point it at a fake). */
  api?: string;
  repo?: string;
};

type GhAsset = { name?: unknown; browser_download_url?: unknown };
type GhRelease = { tag_name?: unknown; draft?: unknown; html_url?: unknown; assets?: unknown };

const str = (v: unknown) => (typeof v === "string" ? v : "");

const EDGE_DMG_RE = { stable: /^Axe(?:-Desktop)?-(\d+\.\d+\.\d+-edge\..+)-arm64\.dmg$/, edge: /^Axe-Edge-(\d+\.\d+\.\d+-edge\..+)-arm64\.dmg$/ };
const dmgNames = (version: string, app: "stable" | "edge") => (app === "edge" ? [`Axe-Edge-${version}-arm64.dmg`] : [`Axe-${version}-arm64.dmg`, `Axe-Desktop-${version}-arm64.dmg`]);

/** The Desktop release a GitHub release is for `app` (default Axe), if any. */
export function classify(r: GhRelease, app: "stable" | "edge" = "stable"): FeedRelease | null {
  if (r.draft === true) return null;
  const tag = str(r.tag_name);
  const assets = Array.isArray(r.assets) ? (r.assets as GhAsset[]) : [];
  const url = (pred: (n: string) => boolean) => str(assets.find((a) => pred(str(a.name)))?.browser_download_url);
  let channel: UpdateChannel;
  let version: string;
  if (/^v\d/.test(tag) && app === "stable") {
    channel = "beta";
    version = tag.slice(1);
  } else if (tag === "edge") {
    channel = "edge";
    const dmgs = [...new Set(assets.map((a) => EDGE_DMG_RE[app].exec(str(a.name))?.[1]).filter((v): v is string => !!v))];
    if (dmgs.length !== 1) return null;
    version = dmgs[0];
  } else return null;
  if (!parseSemver(version)) return null;
  const names = dmgNames(version, app);
  const dmg = names.map((want) => url((n) => n === want)).find(Boolean) ?? "";
  const yml = url((n) => n === `${channel}-mac.yml`);
  if (!dmg || !yml) return null;
  return { version, channel, tag, page: str(r.html_url), dmg, yml };
}

/** A top-level `key: value` scalar of a `<channel>-mac.yml` (no nesting needed). */
export function ymlScalar(text: string, key: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const m = /^([A-Za-z][\w]*):\s*(.*?)\s*$/.exec(line);
    if (m && m[1] === key) return m[2].replace(/^(['"])(.*)\1$/, "$2");
  }
  return null;
}

function rateLimited(res: Response, now: number): FeedError | null {
  const h = (k: string) => res.headers.get(k);
  const after = Number(h("retry-after"));
  const reset = Number(h("x-ratelimit-reset"));
  const out = h("x-ratelimit-remaining") === "0";
  if (res.status !== 429 && !(res.status === 403 && (out || h("retry-after")))) return null;
  const at = Number.isFinite(after) && after > 0 ? now + after * 1000 : Number.isFinite(reset) && reset > 0 ? reset * 1000 : now + 60 * 60_000;
  return new FeedError(`GitHub's rate limit (${res.status})`, "rate_limited", Math.max(at, now));
}

export class ReleaseFeed {
  private etag: string | null = null;
  private cached: FeedRelease[] = [];
  private edgeApp: FeedRelease[] = [];
  private fetched = false;
  private count = 0;
  private readonly api: string;
  private readonly repo: string;

  constructor(private readonly opts: FeedOptions) {
    this.api = (opts.api ?? GITHUB_API).replace(/\/+$/, "");
    this.repo = opts.repo ?? FEED_REPO;
  }

  private async get(url: string, headers: Record<string, string>): Promise<Response> {
    try {
      return await this.opts.fetch(url, { headers, redirect: "follow", cache: "no-store" });
    } catch (e) {
      throw new FeedError(`Could not reach GitHub (${e instanceof Error ? e.message : String(e)})`, "network");
    }
  }

  /** How many release lists were read (a 304 is not a new one). */
  get lists(): number {
    return this.count;
  }

  /** Every Desktop release on the feed, newest first as GitHub lists them;
   * `cached`: the list already fetched, when there is one. */
  async releases(cached = false): Promise<FeedRelease[]> {
    if (cached && this.fetched) return this.cached;
    const headers: Record<string, string> = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };
    if (this.etag) headers["If-None-Match"] = this.etag;
    const res = await this.get(`${this.api}/repos/${this.repo}/releases?per_page=50`, headers);
    if (res.status === 304) return this.cached;
    const limited = rateLimited(res, this.opts.now());
    if (limited) throw limited;
    if (!res.ok) throw new FeedError(`GitHub answered ${res.status}`, "http");
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      throw new FeedError("GitHub sent an unreadable release list", "malformed");
    }
    if (!Array.isArray(body)) throw new FeedError("GitHub sent an unreadable release list", "malformed");
    const list = body as GhRelease[];
    const of = (app: "stable" | "edge") => list.map((r) => classify(r, app)).filter((r): r is FeedRelease => r !== null);
    this.cached = of(this.opts.app ?? "stable");
    this.edgeApp = this.opts.app === "edge" ? [] : of("edge");
    this.etag = res.headers.get("etag");
    this.fetched = true;
    this.count++;
    return this.cached;
  }

  private above(all: FeedRelease[], channel: UpdateChannel, current: string, range: DesktopRange | null): FeedRelease | null {
    const seen = all.filter((r) => (channel === "edge" || r.channel === "beta") && compareVersions(r.version, current) > 0 && inRange(r.version, range));
    return seen.length ? seen.reduce((a, b) => (compareVersions(b.version, a.version) > 0 ? b : a)) : null;
  }

  /** The newest version above `current` that `channel` sees, in any range,
   * from the list already fetched (no request); null when none. */
  latest(channel: UpdateChannel, current: string): string | null {
    return this.above(this.cached, channel, current, null)?.version ?? null;
  }

  /** Axe only: Axe Edge's newest build above `current`, from the list
   * already fetched (no request); null when none, or for Axe Edge. */
  axeEdge(current: string): FeedRelease | null {
    return this.above(this.edgeApp, "edge", current, null);
  }

  /** The newest release above `current` that `channel` sees inside `range`
   * (none: any), with its schema; null when none. */
  async newest(channel: UpdateChannel, current: string, range: DesktopRange | null = null, opts: { cached?: boolean } = {}): Promise<Candidate | null> {
    const top = this.above(await this.releases(opts.cached), channel, current, range);
    if (!top) return null;
    const res = await this.get(top.yml, {});
    const limited = rateLimited(res, this.opts.now());
    if (limited) throw limited;
    if (!res.ok) throw new FeedError(`${top.tag}: ${top.channel}-mac.yml answered ${res.status}`, "http");
    const text = await res.text().catch(() => "");
    if (ymlScalar(text, "version") !== top.version) throw new FeedError(`${top.tag}: ${top.channel}-mac.yml does not describe ${top.version}`, "malformed");
    const raw = ymlScalar(text, "axeSchemaVersion");
    const schema = raw !== null && /^\d+$/.test(raw) ? Number(raw) : null;
    return { ...top, schema };
  }
}
