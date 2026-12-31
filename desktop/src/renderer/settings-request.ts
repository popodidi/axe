/**
 * "Open this in Settings" from anywhere in the window: the shell opens it on
 * the page asked for. A runtime to fix (the chat's banner, the tour, a
 * notification, Pulse), or a node or runtime of the Fleet widget.
 */
import { useEffect } from "react";
import type { NodesPage, RuntimesPage, SettingsPage } from "../shared/settings-sections";

const wanted = new Set<(at: SettingsPage) => void>();
export function requestSettings(at: SettingsPage) {
  wanted.forEach((f) => f(at));
}
export const requestRuntimes = (page: RuntimesPage = { k: "list" }) => requestSettings({ section: "runtimes", page });
export const requestNodes = (page: NodesPage = { k: "list" }) => requestSettings({ section: "nodes", page });

export function useSettingsRequest(open: (at: SettingsPage) => void) {
  useEffect(() => {
    wanted.add(open);
    return () => void wanted.delete(open);
  }, [open]);
}
