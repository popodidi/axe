import type { ServerVersion } from "./api";

/** Where the server's commit links: its page in the axe repository. */
export const COMMIT_BASE = "https://github.com/popodidi/axe/commit/";

/**
 * The footer's build line from `GET /api/version`: `axe --version`'s string
 * split around its short commit, so the commit can link to GitHub. `null`
 * when the body is not a version (an older server answers 404).
 */
export function buildLine(
  v: unknown,
): { release: string; short: string | null; href: string | null } | null {
  if (!v || typeof v !== "object") return null;
  const { version, commit } = v as Partial<ServerVersion>;
  if (typeof version !== "string" || !version) return null;
  const m = version.match(/^(.*) \(([0-9a-f]+)\)$/);
  const full =
    typeof commit === "string" && /^[0-9a-f]{7,40}$/.test(commit) ? commit : null;
  if (!m) return { release: version, short: null, href: null };
  const [, release, short] = m;
  return {
    release,
    short,
    href: full?.startsWith(short) ? COMMIT_BASE + full : null,
  };
}

const portalVersions = new Map<string, Promise<string | null>>();

/**
 * This portal's build version, sent as `client_version` beside its client
 * (`axe_control_plane`): the server's `GET /api/version` string, since the
 * server serves this bundle (and the dashboard reloads when its commit
 * changes). Read once per server; `null` when the server does not say.
 */
export function portalVersion(base: string): Promise<string | null> {
  let v = portalVersions.get(base);
  if (!v) {
    v = fetch(`${base}/api/version`)
      .then((r) => (r.ok ? r.json() : null))
      .then((b) => (typeof b?.version === "string" && b.version ? b.version : null))
      .catch(() => null);
    portalVersions.set(base, v);
  }
  return v;
}
