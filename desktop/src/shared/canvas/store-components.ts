/**
 * Store component convention (canvas components plan, PR 5): a Tier-2
 * component lives in the axe store as a manifest doc at
 * `components/<id>/manifest.json` whose `entry.ref` names an immutable
 * `blob:<sha256>` bundle. Docs and blobs share the instance's doc permission;
 * there is no server registry, so Desktop discovers components by listing the
 * `components/` doc prefix.
 */

/** Doc prefix every store component lives under. */
export const STORE_COMPONENTS_PREFIX = "components";

const COMPONENT_ID = "[a-z0-9][a-z0-9._-]{0,63}";
const MANIFEST_PATH_RE = new RegExp(`^${STORE_COMPONENTS_PREFIX}/(${COMPONENT_ID})/manifest\\.json$`);

/** `components/<id>/manifest.json` for a component id. */
export function storeComponentManifestPath(id: string): string {
  return `${STORE_COMPONENTS_PREFIX}/${id}/manifest.json`;
}

/** `doc:components/<id>/manifest.json`: the ref a pane mounts the component from. */
export function storeComponentRef(id: string): string {
  return `doc:${storeComponentManifestPath(id)}`;
}

/**
 * The component id of a store manifest doc path, or null when the path is
 * not `components/<id>/manifest.json` (or names a reserved bundled `axe.*` id).
 */
export function storeComponentIdFromPath(path: string): string | null {
  const m = MANIFEST_PATH_RE.exec(path.trim().replace(/^\/+/, ""));
  if (!m || m[1].startsWith("axe.")) return null;
  return m[1];
}

/** A store component found in the `components/` doc listing. */
export type StoreComponentSummary = {
  id: string;
  title: string;
  version: string;
  /** Manifest doc path (`components/<id>/manifest.json`). */
  path: string;
  /** `doc:` ref used as the pane's `manifestRef`. */
  ref: string;
  /** Manifest doc version (commit) and last change. */
  docVersion: string;
  updatedAt: string;
};

/** Case-insensitive match of a ⌘K term against a component's title and id. */
export function matchesStoreComponent(c: Pick<StoreComponentSummary, "id" | "title">, term: string): boolean {
  const q = term.trim().toLowerCase();
  if (!q) return true;
  const hay = `${c.title} ${c.id}`.toLowerCase();
  return q.split(/\s+/).every((tok) => hay.includes(tok));
}
