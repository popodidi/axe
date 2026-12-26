/**
 * Saved canvas layouts: named copies of the whole canvas (tabs, panes and
 * sizes), kept with the profile on this Mac. Opening one is a canvas change
 * like any other, so Undo brings the canvas before it back.
 */
import { useCallback, useEffect, useState } from "react";
import type { AxeApi } from "../shared/ipc";
import { rcError, type RcError } from "../shared/rc";
import { LAYOUT_NAME_MAX } from "../shared/workspace-rc";
import { useAxe } from "./api";
import type { PersistedWorkspace, WorkspaceStoreApi, WorkspaceTab } from "./workspace-store";

export type Layout = { name: string; at: string; canvas: PersistedWorkspace };
/** More are hard to tell apart by name. */
export const MAX_LAYOUTS = 30;

type LayoutApi = Pick<AxeApi, "getLayouts" | "setLayouts">;
type Done<T = null> = { ok: true; value: T } | { ok: false; error: RcError };

const no = (status: number, code: string, message: string, hint?: string): { ok: false; error: RcError } => ({ ok: false, error: rcError(status, code, message, hint) });
const changed = new Set<() => void>();
const key = (name: string) => name.trim().toLowerCase();

/** The profile's layouts, newest first. */
export async function readLayouts(api: LayoutApi): Promise<Layout[]> {
  const raw = (await api.getLayouts?.()) as { layouts?: unknown } | null | undefined;
  const list = Array.isArray(raw?.layouts) ? (raw.layouts as Partial<Layout>[]) : [];
  return list.filter((l): l is Layout => typeof l?.name === "string" && !!l.name.trim() && typeof l.at === "string" && !!l.canvas && typeof l.canvas === "object");
}

async function write(api: LayoutApi, layouts: Layout[]): Promise<Done> {
  if (!api.setLayouts) return no(409, "rc_unavailable", "layouts are not kept in this window");
  const r = await api.setLayouts({ version: 1, layouts });
  if (!r.ok) return no(409, "rc_unavailable", r.error);
  changed.forEach((f) => f());
  return { ok: true, value: null };
}

export const canvasIsEmpty = (ws: WorkspaceStoreApi) => ws.getState().tabs.every((t) => t.root === null);

/** Saves the canvas as `name`; one of that name is replaced only when `replace` says so. */
export async function saveLayout(api: LayoutApi, ws: WorkspaceStoreApi, name: string, replace = false): Promise<Done<{ name: string }>> {
  const called = name.trim();
  if (!called || called.length > LAYOUT_NAME_MAX) return no(400, "rc_invalid", `a layout's name has 1 to ${LAYOUT_NAME_MAX} characters`);
  if (canvasIsEmpty(ws)) return no(409, "rc_unavailable", "the canvas is empty");
  const list = await readLayouts(api);
  const old = list.find((l) => key(l.name) === key(called));
  if (old && !replace) return no(409, "rc_conflict", `there is a layout named ${old.name} already`, "save under another name; replacing one is the owner's");
  if (!old && list.length >= MAX_LAYOUTS) return no(409, "rc_unavailable", `${MAX_LAYOUTS} layouts are saved, the most there can be`, "the owner deletes one first");
  const r = await write(api, [{ name: called, at: new Date().toISOString(), canvas: ws.getState().serialize() }, ...list.filter((l) => l !== old)]);
  return r.ok ? { ok: true, value: { name: called } } : r;
}

/** `canvas` with new ids for its panes whose id is another pane's by now, which would keep that one's page. */
function besideOpen(canvas: PersistedWorkspace, open: readonly WorkspaceTab[]): PersistedWorkspace {
  const now = Object.assign({}, ...open.map((t) => t.panes)) as WorkspaceTab["panes"];
  let text = JSON.stringify(canvas);
  for (const [id, pane] of canvas.tabs.flatMap((t) => Object.entries(t.panes))) {
    const other = now[id];
    if (!other || (other.widgetId === pane.widgetId && JSON.stringify(other.bindings) === JSON.stringify(pane.bindings))) continue;
    text = text.replaceAll(JSON.stringify(id), JSON.stringify(`pane_${crypto.randomUUID().slice(0, 8)}`));
  }
  return JSON.parse(text) as PersistedWorkspace;
}

export async function openLayout(api: LayoutApi, ws: WorkspaceStoreApi, name: string): Promise<Done<{ name: string }>> {
  const list = await readLayouts(api);
  const to = list.find((l) => key(l.name) === key(name));
  if (!to) return no(400, "rc_invalid", `no layout named ${name}`, list.length ? `there are: ${list.map((l) => l.name).join(", ")}` : "none is saved yet");
  ws.getState().restore(besideOpen(to.canvas, ws.getState().tabs));
  return { ok: true, value: { name: to.name } };
}

export async function deleteLayout(api: LayoutApi, name: string): Promise<Done> {
  return write(api, (await readLayouts(api)).filter((l) => key(l.name) !== key(name)));
}

/** The layouts, read again when one is saved or deleted; null: not read yet. */
export function useLayouts(on: boolean): Layout[] | null {
  const api = useAxe();
  const [list, setList] = useState<Layout[] | null>(null);
  const read = useCallback(() => void readLayouts(api).then(setList, () => setList([])), [api]);
  useEffect(() => {
    if (!on) return;
    read();
    changed.add(read);
    return () => void changed.delete(read);
  }, [on, read]);
  return on ? list : null;
}
