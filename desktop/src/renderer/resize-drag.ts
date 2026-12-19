/**
 * Lightweight coordination for active pointer-resize drags (side-chat, canvas
 * split, full-area rail, and thread dividers).
 *
 * - `beginResizeDrag` / `endResizeDrag`: ref-counted drag state so expensive
 *   per-message ResizeObservers defer collapse-height re-measurement until the
 *   drag settles, while live text reflow continues every frame.
 * - `emitWorkspaceWidthDelta`: notifies `CanvasWorkspace` synchronously before
 *   layout when the side-chat changes the workspace's width, collapsing the
 *   workspace + canvas-pane update into a single layout pass.
 */

let activeDrags = 0;
const dragEndListeners = new Set<() => void>();
const workspaceDeltaListeners = new Set<(deltaW: number) => void>();

export function isResizeDragging(): boolean {
  return activeDrags > 0;
}

export function beginResizeDrag(): void {
  activeDrags += 1;
}

export function endResizeDrag(): void {
  if (activeDrags <= 0) return;
  activeDrags -= 1;
  if (activeDrags === 0) {
    for (const cb of dragEndListeners) cb();
  }
}

export function onResizeDragEnd(cb: () => void): () => void {
  dragEndListeners.add(cb);
  return () => {
    dragEndListeners.delete(cb);
  };
}

export function emitWorkspaceWidthDelta(deltaW: number): void {
  if (deltaW === 0) return;
  for (const cb of workspaceDeltaListeners) cb(deltaW);
}

export function onWorkspaceWidthDelta(cb: (deltaW: number) => void): () => void {
  workspaceDeltaListeners.add(cb);
  return () => {
    workspaceDeltaListeners.delete(cb);
  };
}
