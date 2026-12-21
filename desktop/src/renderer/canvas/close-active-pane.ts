/**
 * Canonical renderer handlers for canvas workspace tab/pane shortcuts:
 * - `closeActiveCanvasPane`: closes the focused/zoomed/target pane when the
 *   active tab has panes, or closes the empty active tab (selecting a neighbor
 *   and retaining a blank usable canvas when the last tab is removed) when the
 *   active tab is empty. Never closes the app window.
 * - `createCanvasTabCommand`: creates and selects a fresh blank canvas tab and
 *   reveals the canvas alongside chat (`full` -> `side`) if Full-area chat hid it.
 * - `selectCanvasTabCommand`: `Cmd/Ctrl+1..8` selects the Nth tab, `Cmd/Ctrl+9`
 *   the last; a number beyond the open tab count does nothing. Works from text
 *   inputs (composer) and focused child views, and reveals a canvas hidden by
 *   Full-area chat when it switches.
 *
 * Shared by:
 * - Main IPC (`window.axe.onCloseActivePane`, `window.axe.onNewTab`,
 *   `window.axe.onSelectTab`: native File menu, Main `before-input-event`
 *   Cmd/Ctrl-W, Cmd/Ctrl-T & Cmd/Ctrl+1..9, and focused child
 *   `WebContentsView`s)
 * - Renderer `keydown` fallback (when running outside Electron Main, e.g. browser lab)
 */
import type { CloseActivePaneCommand, NewTabCommand, SelectTabCommand } from "../../shared/ipc";
import { collectPaneIds, hasPane } from "../../shared/canvas/split-tree";
import type { Form, HudStore } from "../hud-store";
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

/**
 * Checks if a tab has unsaved work marked via `data-unsaved-work="true"` inside
 * its DOM subtree (e.g., an active inline edit or dirty editor pane) and prompts
 * via `confirmClose` if provided. Underlying axe resources are never deleted.
 */
export function confirmTabCloseIfDirty(
  tabId: string,
  doc: Document = document,
  confirmFn: ((message: string) => boolean) | undefined = typeof window !== "undefined" ? window.confirm : undefined,
): boolean {
  const tabEl = doc.querySelector(`[data-testid="canvas-tab-panel-${tabId}"]`);
  if (!tabEl) return true;
  const dirty = tabEl.querySelector('[data-unsaved-work="true"]');
  if (!dirty) return true;
  if (typeof confirmFn !== "function") return false;
  return confirmFn("This tab has unsaved changes. Close the tab anyway? Underlying resources are not deleted.");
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

  // Do not close hidden canvas panes/tabs while Full-area chat covers the canvas.
  if (hudForm === "full") return false;

  // Respect editable input focus for keyboard shortcuts (chat composer, URL bar, search, etc.).
  if (cmd.source === "shortcut" && isEditableElement(doc.activeElement)) return false;

  const s = store.getState();

  // Active tab is empty: close this empty tab, select neighbor, retain a blank usable canvas if last.
  if (!s.root) {
    // Reject stale child-view targets rather than closing an unrelated empty tab.
    if (cmd.targetPaneId !== undefined) return false;
    if (s.tabs.length <= 1) return false;
    return s.closeTab(s.activeTabId);
  }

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

export function createCanvasTabCommand(opts: {
  cmd: NewTabCommand;
  store: WorkspaceStoreApi;
  hudStore?: HudStore | null;
  activeProfileId: string | null;
  loading: boolean;
  doc?: Document;
}): boolean {
  const { cmd, store, hudStore, activeProfileId, loading, doc = document } = opts;

  if (loading) return false;
  if (cmd.profileId !== null && cmd.profileId !== activeProfileId) return false;

  // Modals keep intended focus/guards.
  if (hasBlockingModal(doc)) return false;

  store.getState().createTab({ activate: true });

  // Reveal canvas alongside chat if full-chat hid it.
  if (hudStore && hudStore.getState().form === "full") {
    hudStore.getState().setForm("side");
  }
  return true;
}

export function selectCanvasTabCommand(opts: {
  cmd: SelectTabCommand;
  store: WorkspaceStoreApi;
  hudStore?: HudStore | null;
  activeProfileId: string | null;
  loading: boolean;
  doc?: Document;
}): boolean {
  const { cmd, store, hudStore, activeProfileId, loading, doc = document } = opts;

  if (loading) return false;
  if (cmd.profileId !== null && cmd.profileId !== activeProfileId) return false;
  if (hasBlockingModal(doc)) return false;

  const s = store.getState();
  const target = cmd.tab === 9 ? s.tabs[s.tabs.length - 1] : s.tabs[cmd.tab - 1];
  if (!target) return false;
  if (target.id !== s.activeTabId) s.selectTab(target.id);

  // Reveal canvas alongside chat if full-chat hid it.
  if (hudStore && hudStore.getState().form === "full") {
    hudStore.getState().setForm("side");
  }
  return true;
}
