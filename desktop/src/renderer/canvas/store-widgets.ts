/**
 * Discovers store widgets for ⌘K (canvas widgets plan, PR 5): lists the
 * `widgets/` doc prefix through the data hub (`docs.list`, refreshed on
 * `Topic::Docs`), reads each `widgets/<id>/manifest.json` (`doc.detail`)
 * and keeps the valid `canvas.widget.v1` store manifests whose id matches
 * their folder. Client-side only: the server has no widget registry.
 */
import { useMemo, useSyncExternalStore } from "react";
import type { DocDetailSnapshot } from "@axe-os/data-hub";
import { validateManifest, type PaneInstance, type WidgetManifest, type WidgetRegistry } from "../../shared/canvas/contract";
import {
  STORE_WIDGETS_PREFIX,
  storeWidgetIdFromPath,
  storeWidgetRef,
  type StoreWidgetSummary,
} from "@axe-os/client-core";
import type { AxeApi } from "../../shared/ipc";
import { useAxe } from "../api";
import { hubClientFor, useHubDocsList } from "../hub-client";
import type { WorkspaceStoreApi } from "../workspace-store";

/** The store widget a manifest doc describes, or null when it is not a valid one. */
export function storeWidgetFromDoc(
  path: string,
  content: string | undefined,
  docVersion: string,
  updatedAt: string,
): StoreWidgetSummary | null {
  const id = storeWidgetIdFromPath(path);
  if (!id || typeof content !== "string") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return null;
  }
  const checked = validateManifest(parsed);
  if (!checked.ok || checked.value.source !== "store" || checked.value.id !== id) return null;
  return {
    id,
    title: checked.value.title,
    version: checked.value.version,
    path,
    ref: storeWidgetRef(id),
    docVersion,
    updatedAt,
  };
}

/** One `doc.detail` hub view per path, read as a single external store. */
function docDetailsStore(api: AxeApi, paths: string[]) {
  const client = hubClientFor(api);
  const specs = paths.map((path) => ({ kind: "doc.detail" as const, path }));
  let last: Record<string, DocDetailSnapshot> = {};
  return {
    subscribe(onChange: () => void) {
      const unsubs = specs.map((spec) => client.subscribe(spec, onChange));
      return () => unsubs.forEach((u) => u());
    },
    getSnapshot(): Record<string, DocDetailSnapshot> {
      let changed = Object.keys(last).length !== specs.length;
      const next: Record<string, DocDetailSnapshot> = {};
      for (const spec of specs) {
        next[spec.path] = client.getSnapshot(spec) as DocDetailSnapshot;
        if (last[spec.path] !== next[spec.path]) changed = true;
      }
      if (changed) last = next;
      return last;
    },
  };
}

export type StoreWidgetsState = {
  /** True once the listing and every manifest read have settled. */
  loaded: boolean;
  error: string | null;
  widgets: StoreWidgetSummary[];
};

/** Store widgets (sorted by title), while `enabled`. */
export function useStoreWidgets(enabled: boolean): StoreWidgetsState {
  const api = useAxe();
  const list = useHubDocsList(enabled ? STORE_WIDGETS_PREFIX : null);
  const entries = useMemo(
    () => (list?.docs ?? []).filter((d) => storeWidgetIdFromPath(d.path) !== null),
    [list?.docs],
  );
  const pathsKey = entries.map((e) => e.path).join("\n");
  const manifests = useMemo(() => docDetailsStore(api, enabled && pathsKey ? pathsKey.split("\n") : []), [api, enabled, pathsKey]);
  const docs = useSyncExternalStore(manifests.subscribe, manifests.getSnapshot, manifests.getSnapshot);

  return useMemo(() => {
    if (!enabled || !list) return { loaded: false, error: null, widgets: [] };
    const listSettled = list.status === "ready" || list.status === "error";
    const widgets: StoreWidgetSummary[] = [];
    let pending = false;
    for (const e of entries) {
      const snap = docs[e.path];
      if (!snap || snap.status === "idle" || snap.status === "loading") {
        pending = true;
        continue;
      }
      const c = storeWidgetFromDoc(e.path, snap.doc?.content, e.version, e.updated_at);
      if (c) widgets.push(c);
    }
    widgets.sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
    return { loaded: listSettled && !pending, error: list.status === "error" ? list.error : null, widgets };
  }, [docs, enabled, entries, list]);
}

/**
 * Loads store widget `id` from `ref`, or `widgets/<id>/manifest.json`
 * (validated in Main) and registers it at Tier 2 in `registry`. `null` when Main cannot
 * load manifests (the browser lab).
 */
export async function loadStoreWidget(
  api: Pick<AxeApi, "widgetLoadManifest">,
  registry: WidgetRegistry,
  id: string,
  ref = storeWidgetRef(id),
): Promise<{ ok: true; value: WidgetManifest } | { ok: false; message: string } | null> {
  if (!api.widgetLoadManifest) return null;
  const loaded = await api.widgetLoadManifest(ref);
  if (!loaded.ok) return { ok: false, message: loaded.error };
  if (loaded.value.id !== id) return { ok: false, message: `manifest id ${loaded.value.id} does not match widget ${id}` };
  const registered = registry.registerStore(loaded.value);
  if (!registered.ok) return { ok: false, message: registered.error.message };
  return { ok: true, value: registered.value.manifest };
}

/**
 * After `hydrate(saved)`: a pane saved with the version of one manifest and
 * the bundle of another came back with the saved manifest, the old one. Such
 * a pane gets the store's. A manifest that does not load leaves it as it is.
 */
export async function reloadMismatchedPanes(
  api: Pick<AxeApi, "widgetLoadManifest">,
  workspace: WorkspaceStoreApi,
  saved: unknown,
  live: () => boolean,
): Promise<void> {
  const tabs = (saved as { tabs?: unknown } | null)?.tabs;
  const was = Object.assign({}, ...(Array.isArray(tabs) ? tabs : []).map((t) => t?.panes)) as Record<string, Partial<PaneInstance> | undefined>;
  const { registry, tabs: now } = workspace.getState();
  const refs = new Map<string, { paneId: string; ref: string }>();
  for (const p of now.flatMap((t) => Object.values(t.panes))) {
    const old = was[p.paneId];
    if (p.manifestRef && old && (old.version !== p.version || old.entryRef !== p.entryRef)) refs.set(p.widgetId, { paneId: p.paneId, ref: p.manifestRef });
  }
  for (const [widgetId, { paneId, ref }] of refs) {
    const guarded = {
      // Another profile's canvas by now: its registry is not this manifest's place.
      widgetLoadManifest: async (r: string) => {
        const loaded = await api.widgetLoadManifest?.(r);
        return loaded && live() ? loaded : { ok: false as const, status: 0, error: "gone" };
      },
    };
    const loaded = await loadStoreWidget(guarded, registry, widgetId, ref).catch(() => null);
    if (!loaded?.ok) continue;
    const { version, entry } = loaded.value;
    workspace.getState().configurePane(paneId, { mode: "patch", version, ...(entry.kind === "blob" ? { entryRef: entry.ref } : {}) });
  }
}
