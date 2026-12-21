/**
 * A fake GitHub for the release feed: `GET /repos/popodidi/axe/releases`
 * (with ETags and 304s) and each release's `<channel>-mac.yml` download,
 * with injectable faults: GitHub's rate limit (403 with
 * `x-ratelimit-remaining: 0`, or 429 with `retry-after`), a server error,
 * a dropped connection, an unreadable list (`fault`), and a
 * `<channel>-mac.yml` for another version (`ymlMismatch`). The releases look like the workflows publish them
 * (.github/workflows/release.yml, image.yml): one `edge` prerelease at a
 * time, replaced by the next edge build.
 */
import type { UpdateChannel } from "../shared/profiles";

export const API = "https://api.github.test";
export const DL = "https://github.test/popodidi/axe/releases/download";

/** `asset`: the app files' prefix (default `Axe-Desktop`; Axe Edge's builds `Axe-Edge`). */
export type FakeRelease = { version: string; channel: UpdateChannel; schema: number | null; draft?: boolean; asset?: string };
export type GithubFault = "ok" | "rate_limited_403" | "rate_limited_429" | "server_error" | "network" | "malformed";

export const tagOf = (r: Pick<FakeRelease, "version" | "channel">) => (r.channel === "beta" ? `v${r.version}` : "edge");

export class FakeGithub {
  releases: FakeRelease[] = [];
  /** The fault the next request meets (then back to ok). */
  fault: GithubFault = "ok";
  /** The next `<channel>-mac.yml` describes another version. */
  ymlMismatch = false;
  /** Requests answered, by kind. */
  requests = { list: 0, notModified: 0, yml: 0 };
  /** What a rate-limit refusal says (seconds since the epoch / seconds). */
  resetAt = 0;
  retryAfter = 120;
  private rev = 0;

  constructor(
    /** The API base and the download base (an end-to-end check serves both on loopback). */
    readonly api = API,
    readonly dl = DL,
  ) {}

  private gate: Promise<void> | null = null;

  /** Requests wait until the returned function is called (a slow GitHub). */
  hold(): () => void {
    let open!: () => void;
    this.gate = new Promise((r) => (open = r));
    return () => {
      this.gate = null;
      open();
    };
  }

  /** A new edge build replaces the `edge` prerelease. */
  publish(r: FakeRelease) {
    if (r.channel === "edge") this.releases = this.releases.filter((x) => x.channel !== "edge");
    this.releases.unshift(r);
    this.rev++;
  }

  unpublish(version: string) {
    this.releases = this.releases.filter((r) => r.version !== version);
    this.rev++;
  }

  private take(): GithubFault {
    const f = this.fault;
    this.fault = "ok";
    return f;
  }

  private json() {
    return this.releases.map((r) => {
      const tag = tagOf(r);
      const base = `${this.dl}/${tag}`;
      const app = r.asset ?? "Axe-Desktop";
      return {
        tag_name: tag,
        draft: r.draft ?? false,
        prerelease: r.channel === "edge",
        html_url: `${this.dl.replace(/\/download$/, "")}/tag/${tag}`,
        assets: [
          { name: `${app}-${r.version}-arm64.dmg`, browser_download_url: `${base}/${app}-${r.version}-arm64.dmg` },
          { name: `${app}-${r.version}-arm64-mac.zip`, browser_download_url: `${base}/${app}-${r.version}-arm64-mac.zip` },
          { name: `${r.channel}-mac.yml`, browser_download_url: `${base}/${r.channel}-mac.yml` },
          // Axe Core's assets ride along on every release.
          { name: `axe-${tag}-macos-aarch64.tar.gz`, browser_download_url: `${base}/axe-${tag}-macos-aarch64.tar.gz` },
        ],
      };
    });
  }

  fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    if (this.gate) await this.gate;
    const f = this.take();
    if (f === "network") throw new TypeError("fetch failed");
    if (f === "rate_limited_403")
      return new Response('{"message":"API rate limit exceeded"}', { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(this.resetAt) } });
    if (f === "rate_limited_429") return new Response('{"message":"secondary rate limit"}', { status: 429, headers: { "retry-after": String(this.retryAfter) } });
    if (f === "server_error") return new Response('{"message":"boom"}', { status: 502 });
    if (url.startsWith(`${this.api}/repos/popodidi/axe/releases`)) {
      this.requests.list++;
      const etag = `"r${this.rev}"`;
      const h = new Headers(init?.headers);
      if (h.get("if-none-match") === etag && f === "ok") {
        this.requests.notModified++;
        return new Response(null, { status: 304, headers: { etag } });
      }
      return new Response(f === "malformed" ? "[{not json" : JSON.stringify(this.json()), { status: 200, headers: { etag, "content-type": "application/json" } });
    }
    const m = /\/download\/([^/]+)\/(beta|edge)-mac\.yml$/.exec(url);
    const r = m && this.releases.find((x) => tagOf(x) === m[1] && x.channel === m[2]);
    if (!r) return new Response("Not Found", { status: 404 });
    this.requests.yml++;
    const version = this.ymlMismatch ? "0.0.1" : r.version;
    this.ymlMismatch = false;
    const lines = [
      `version: ${version}`,
      "files:",
      `  - url: Axe-Desktop-${version}-arm64-mac.zip`,
      "    sha512: AAAA",
      "    size: 1",
      `path: Axe-Desktop-${version}-arm64-mac.zip`,
      "sha512: AAAA",
      "releaseDate: '2026-12-15T00:00:00.000Z'",
      ...(r.schema !== null ? [`axeSchemaVersion: ${r.schema}`] : []),
    ];
    return new Response(lines.join("\n") + "\n", { status: 200 });
  };
}
