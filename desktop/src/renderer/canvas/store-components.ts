/**
 * Discovers store components for ⌘K (canvas components plan, PR 5): lists the
 * `components/` doc prefix through the data hub (`docs.list`, refreshed on
 * `Topic::Docs`), reads each `components/<id>/manifest.json` (`doc.detail`)
 * and keeps the valid `canvas.component.v1` store manifests whose id matches
 * their folder. Client-side only: the server has no component registry.
 */
import { useMemo, useSyncExternalStore } from "react";
import type { DocDetailSnapshot } from "@axe-os/data-hub";
import { validateManifest } from "../../shared/canvas/contract";
import {
  STORE_COMPONENTS_PREFIX,
  storeComponentIdFromPath,
  storeComponentRef,
  type StoreComponentSummary,
} from "../../shared/canvas/store-components";
import type { AxeApi } from "../../shared/ipc";
import { useAxe } from "../api";
import { hubClientFor, useHubDocsList } from "../hub-client";

/** The store component a manifest doc describes, or null when it is not a valid one. */
export function storeComponentFromDoc(
  path: string,
  content: string | undefined,
  docVersion: string,
  updatedAt: string,
): StoreComponentSummary | null {
  const id = storeComponentIdFromPath(path);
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
    ref: storeComponentRef(id),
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

export type StoreComponentsState = {
  /** True once the listing and every manifest read have settled. */
  loaded: boolean;
  error: string | null;
  components: StoreComponentSummary[];
};

/** Store components (sorted by title), while `enabled`. */
export function useStoreComponents(enabled: boolean): StoreComponentsState {
  const api = useAxe();
  const list = useHubDocsList(enabled ? STORE_COMPONENTS_PREFIX : null);
  const entries = useMemo(
    () => (list?.docs ?? []).filter((d) => storeComponentIdFromPath(d.path) !== null),
    [list?.docs],
  );
  const pathsKey = entries.map((e) => e.path).join("\n");
  const manifests = useMemo(() => docDetailsStore(api, enabled && pathsKey ? pathsKey.split("\n") : []), [api, enabled, pathsKey]);
  const docs = useSyncExternalStore(manifests.subscribe, manifests.getSnapshot, manifests.getSnapshot);

  return useMemo(() => {
    if (!enabled || !list) return { loaded: false, error: null, components: [] };
    const listSettled = list.status === "ready" || list.status === "error";
    const components: StoreComponentSummary[] = [];
    let pending = false;
    for (const e of entries) {
      const snap = docs[e.path];
      if (!snap || snap.status === "idle" || snap.status === "loading") {
        pending = true;
        continue;
      }
      const c = storeComponentFromDoc(e.path, snap.doc?.content, e.version, e.updated_at);
      if (c) components.push(c);
    }
    components.sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
    return { loaded: listSettled && !pending, error: list.status === "error" ? list.error : null, components };
  }, [docs, enabled, entries, list]);
}
