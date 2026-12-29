/**
 * Store widget convention (canvas widgets plan, PR 5): a Tier-2
 * widget lives in the axe store as a manifest doc at
 * `widgets/<id>/manifest.json` whose `entry.ref` names an immutable
 * `blob:<sha256>` bundle. Docs and blobs share the instance's doc permission;
 * there is no server registry, so Desktop discovers widgets by listing the
 * `widgets/` doc prefix.
 */

/** Doc prefix every store widget lives under. */
export const STORE_WIDGETS_PREFIX = "widgets";

const WIDGET_ID = "[a-z0-9][a-z0-9._-]{0,63}";
const MANIFEST_PATH_RE = new RegExp(`^${STORE_WIDGETS_PREFIX}/(${WIDGET_ID})/manifest\\.json$`);

/** A store widget id (`widget:<id>` refs): not a bundled `axe.*` preset. */
export function isStoreWidgetId(id: string): boolean {
  return new RegExp(`^${WIDGET_ID}$`).test(id) && !id.startsWith("axe.");
}

/** `widgets/<id>/manifest.json` for a widget id. */
export function storeWidgetManifestPath(id: string): string {
  return `${STORE_WIDGETS_PREFIX}/${id}/manifest.json`;
}

/** `doc:widgets/<id>/manifest.json`: the ref a pane mounts the widget from. */
export function storeWidgetRef(id: string): string {
  return `doc:${storeWidgetManifestPath(id)}`;
}

/**
 * The widget id of a store manifest doc path, or null when the path is
 * not `widgets/<id>/manifest.json` (or names a reserved bundled `axe.*` id).
 */
export function storeWidgetIdFromPath(path: string): string | null {
  const m = MANIFEST_PATH_RE.exec(path.trim().replace(/^\/+/, ""));
  const id = m?.[1];
  return id && !id.startsWith("axe.") ? id : null;
}

/** A store widget found in the `widgets/` doc listing. */
export type StoreWidgetSummary = {
  id: string;
  title: string;
  version: string;
  /** Manifest doc path (`widgets/<id>/manifest.json`). */
  path: string;
  /** `doc:` ref used as the pane's `manifestRef`. */
  ref: string;
  /** Manifest doc version (commit) and last change. */
  docVersion: string;
  updatedAt: string;
};

/** Case-insensitive match of a ⌘K term against a widget's title and id. */
export function matchesStoreWidget(c: Pick<StoreWidgetSummary, "id" | "title">, term: string): boolean {
  const q = term.trim().toLowerCase();
  if (!q) return true;
  const hay = `${c.title} ${c.id}`.toLowerCase();
  return q.split(/\s+/).every((tok) => hay.includes(tok));
}
