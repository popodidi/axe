/**
 * Canonical renderer handler for closing the active canvas pane.
 *
 * Shared by:
 * - Main IPC (`window.axe.onCloseActivePane`: native `File -> Close Pane` menu,
 *   Main `before-input-event` `Cmd/Ctrl+W`, and focused child `WebContentsView`s)
 * - Renderer `keydown` fallback (when running outside Electron Main, e.g. browser lab)
 */
import type { CloseActivePaneCommand } from "../../shared/ipc";
import { collectPaneIds, hasPane } from "../../shared/canvas/split-tree";
import type { Form } from "../hud-store";
import type { WorkspaceStoreApi } from "../workspace-store";

export const MODAL_GUARD_SELECTOR =
  '[data-axe-layer]:not([data-hud-layer]), [data-axe-layer][data-scrim], [data-axe-layer][role="dialog"], [data-axe-layer][role="alertdialog"], [data-base-ui-backdrop]';

export function isEditableElement(el: Element | null): boolean {
  if (!el || !(el instanceof HTMLElement)) return false;
  if (el.isContentEditable) return true;
  const tag = el.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return !!el.closest?.('[contenteditable="true"], [contenteditable=""]');
}

export function hasBlockingModal(doc: Document = document): boolean {
  return !!doc.querySelector(MODAL_GUARD_SELECTOR);
}

export function closeActiveCanvasPane(opts: {
  cmd: CloseActivePaneCommand;
  store: WorkspaceStoreApi;
  activeProfileId: string | null;
  loading: boolean;
  hudForm: Form | null;
  doc?: Document;
}): boolean {
  const { cmd, store, activeProfileId, loading, hudForm, doc = document } = opts;

  // Never act while workspace is loading/switching or if command belongs to another profile.
  if (loading) return false;
  if (cmd.profileId !== null && cmd.profileId !== activeProfileId) return false;

  // Respect modal/unsaved-edit/dialog/overlay guards.
  if (hasBlockingModal(doc)) return false;

  // Do not close hidden canvas panes while Full-area chat covers the canvas.
  if (hudForm === "full") return false;

  // Respect editable input focus for keyboard shortcuts (chat composer, URL bar, search, etc.).
  if (cmd.source === "shortcut" && isEditableElement(doc.activeElement)) return false;

  const s = store.getState();
  if (!s.root) return false;

  // Explicit child-view target: reject stale targets rather than closing an unrelated pane.
  if (cmd.targetPaneId !== undefined) {
    if (!hasPane(s.root, cmd.targetPaneId)) return false;
    if (s.zoomedPaneId && hasPane(s.root, s.zoomedPaneId) && s.zoomedPaneId !== cmd.targetPaneId) {
      return false;
    }
    return s.closePane(cmd.targetPaneId);
  }

  // Canonical active pane resolution: zoomed pane > focused pane > lastActive > first pane.
  const target =
    (s.zoomedPaneId && hasPane(s.root, s.zoomedPaneId) ? s.zoomedPaneId : null) ??
    (s.focusedPaneId && hasPane(s.root, s.focusedPaneId) ? s.focusedPaneId : null) ??
    (s.lastActivePaneId && hasPane(s.root, s.lastActivePaneId) ? s.lastActivePaneId : null) ??
    collectPaneIds(s.root)[0] ??
    null;

  if (!target) return false;
  return s.closePane(target);
}
