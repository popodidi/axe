/**
 * Pure pixel layout & single-boundary transition geometry for the canvas split-tree.
 *
 * - Computes exact pixel rects for every leaf pane and every split gutter in a
 *   flat coordinate space so panes keep stable React identities across splits,
 *   closes, swaps, and zoom toggles (never unmounting surviving panes).
 * - Computes single-boundary entering start rects so an existing pane stays
 *   anchored while the new pane reveals from the right/bottom/left/top edge as
 *   its sibling yields space, and unrelated branches stay completely still.
 * - Supports mid-flight retargeting from current presented rects.
 */
import { collectPaneIds, type LayoutNode, type SplitDirection, type SplitNode } from "../../shared/canvas/split-tree";

export type Rect = { x: number; y: number; w: number; h: number };

export type GutterLayout = {
  id: string;
  direction: SplitDirection;
  ratio: number;
  rect: Rect;
  splitRect: Rect;
};

export type PixelLayout = {
  panes: Map<string, Rect>;
  gutters: GutterLayout[];
};

/** Evaluates a CSS cubic-bezier(x1, y1, x2, y2) timing curve at progress t in [0, 1]. */
export function evaluateCubicBezier(x1: number, y1: number, x2: number, y2: number, t: number): number {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  const cx = 3 * x1;
  const bx = 3 * (x2 - x1) - cx;
  const ax = 1 - cx - bx;
  const cy = 3 * y1;
  const by = 3 * (y2 - y1) - cy;
  const ay = 1 - cy - by;

  const sampleX = (u: number) => ((ax * u + bx) * u + cx) * u;
  const sampleY = (u: number) => ((ay * u + by) * u + cy) * u;
  const sampleDerivX = (u: number) => (3 * ax * u + 2 * bx) * u + cx;

  // Newton-Raphson with bisection fallback for monotonic x(u).
  let u = t;
  for (let i = 0; i < 6; i++) {
    const err = sampleX(u) - t;
    if (Math.abs(err) < 1e-5) break;
    const d = sampleDerivX(u);
    if (Math.abs(d) < 1e-6) break;
    u -= err / d;
  }
  if (u < 0 || u > 1 || Math.abs(sampleX(u) - t) > 1e-4) {
    let lo = 0;
    let hi = 1;
    u = t;
    for (let i = 0; i < 12; i++) {
      const x = sampleX(u);
      if (Math.abs(x - t) < 1e-5) break;
      if (x < t) lo = u;
      else hi = u;
      u = (lo + hi) * 0.5;
    }
  }
  return sampleY(u);
}

/** Parses `cubic-bezier(x1, y1, x2, y2)` into an easing function; falls back to Quiet `--ease-layout`. */
export function parseEasing(cssValue: string): (t: number) => number {
  const m = /cubic-bezier\(\s*([-\d.]+)\s*,\s*([-\d.]+)\s*,\s*([-\d.]+)\s*,\s*([-\d.]+)\s*\)/i.exec(cssValue);
  if (m) {
    const x1 = parseFloat(m[1]);
    const y1 = parseFloat(m[2]);
    const x2 = parseFloat(m[3]);
    const y2 = parseFloat(m[4]);
    if ([x1, y1, x2, y2].every(Number.isFinite)) {
      return (t) => evaluateCubicBezier(x1, y1, x2, y2, t);
    }
  }
  // Quiet --ease-layout: cubic-bezier(0.2, 0.8, 0.2, 1)
  return (t) => evaluateCubicBezier(0.2, 0.8, 0.2, 1, t);
}

/** Computes exact pixel rects for every leaf pane and every split gutter. */
export function computePixelLayout(root: LayoutNode | null, width: number, height: number, gutterPx: number): PixelLayout {
  const panes = new Map<string, Rect>();
  const gutters: GutterLayout[] = [];
  if (!root || width <= 0 || height <= 0) return { panes, gutters };

  const walk = (node: LayoutNode, r: Rect) => {
    if (node.type === "leaf") {
      panes.set(node.paneId, r);
      return;
    }
    if (node.direction === "horizontal") {
      const usable = Math.max(0, r.w - gutterPx);
      const w1 = usable * node.ratio;
      const w2 = usable - w1;
      walk(node.first, { x: r.x, y: r.y, w: w1, h: r.h });
      gutters.push({
        id: node.id,
        direction: "horizontal",
        ratio: node.ratio,
        rect: { x: r.x + w1, y: r.y, w: gutterPx, h: r.h },
        splitRect: r,
      });
      walk(node.second, { x: r.x + w1 + gutterPx, y: r.y, w: w2, h: r.h });
    } else {
      const usable = Math.max(0, r.h - gutterPx);
      const h1 = usable * node.ratio;
      const h2 = usable - h1;
      walk(node.first, { x: r.x, y: r.y, w: r.w, h: h1 });
      gutters.push({
        id: node.id,
        direction: "vertical",
        ratio: node.ratio,
        rect: { x: r.x, y: r.y + h1, w: r.w, h: gutterPx },
        splitRect: r,
      });
      walk(node.second, { x: r.x, y: r.y + h1 + gutterPx, w: r.w, h: h2 });
    }
  };

  walk(root, { x: 0, y: 0, w: width, h: height });
  return { panes, gutters };
}

export function rectsEqual(a: Rect | undefined, b: Rect | undefined, eps = 0.5): boolean {
  if (!a || !b) return false;
  return (
    Math.abs(a.x - b.x) <= eps &&
    Math.abs(a.y - b.y) <= eps &&
    Math.abs(a.w - b.w) <= eps &&
    Math.abs(a.h - b.h) <= eps
  );
}

export function lerpRect(from: Rect, to: Rect, p: number): Rect {
  return {
    x: from.x + (to.x - from.x) * p,
    y: from.y + (to.y - from.y) * p,
    w: from.w + (to.w - from.w) * p,
    h: from.h + (to.h - from.h) * p,
  };
}

/** Finds the direct parent SplitNode of `paneId` and whether `paneId` is `first` or `second`. */
function findParentSplit(root: LayoutNode | null, paneId: string): { parent: SplitNode; side: "first" | "second" } | null {
  if (!root || root.type === "leaf") return null;
  if (root.first.type === "leaf" && root.first.paneId === paneId) {
    return { parent: root, side: "first" };
  }
  if (root.second.type === "leaf" && root.second.paneId === paneId) {
    return { parent: root, side: "second" };
  }
  return findParentSplit(root.first, paneId) ?? findParentSplit(root.second, paneId);
}

/** Computes the union bounding box of a set of leaf IDs from a rect map. */
function unionRects(ids: string[], rects: Map<string, Rect>): Rect | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const id of ids) {
    const r = rects.get(id);
    if (!r) continue;
    minX = Math.min(minX, r.x);
    minY = Math.min(minY, r.y);
    maxX = Math.max(maxX, r.x + r.w);
    maxY = Math.max(maxY, r.y + r.h);
  }
  if (!Number.isFinite(minX)) return null;
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

/**
 * Computes the starting rect for a newly opened pane so it reveals continuously
 * from the single shared boundary against its sibling's previous (or current
 * mid-flight) rect, keeping the outer edge pinned and the gutter exact on every frame.
 */
export function computeEnteringStartRect(
  paneId: string,
  root: LayoutNode | null,
  prevPresented: Map<string, Rect>,
  targetPanes: Map<string, Rect>,
  gutterPx: number,
): Rect | null {
  const target = targetPanes.get(paneId);
  if (!target) return null;
  const info = findParentSplit(root, paneId);
  if (!info) return null;

  const siblingNode = info.side === "first" ? info.parent.second : info.parent.first;
  const siblingIds = collectPaneIds(siblingNode);
  const siblingPrev = unionRects(siblingIds, prevPresented);
  if (!siblingPrev) return null;

  if (info.parent.direction === "horizontal") {
    if (info.side === "second") {
      // Split right: sibling stays anchored on left; new pane reveals from right edge.
      const rightEdge = siblingPrev.x + siblingPrev.w;
      return { x: rightEdge + gutterPx, y: target.y, w: -gutterPx, h: target.h };
    }
    // Split left: sibling yields rightward; new pane reveals from left edge.
    return { x: siblingPrev.x, y: target.y, w: -gutterPx, h: target.h };
  }

  if (info.side === "second") {
    // Split down: sibling stays anchored on top; new pane reveals from bottom edge.
    const bottomEdge = siblingPrev.y + siblingPrev.h;
    return { x: target.x, y: bottomEdge + gutterPx, w: target.w, h: -gutterPx };
  }
  // Split up: sibling yields downward; new pane reveals from top edge.
  return { x: target.x, y: siblingPrev.y, w: target.w, h: -gutterPx };
}

/**
 * Computes the starting rect for a split gutter so it rides the single shared
 * boundary between its `first` and `second` subtrees on every animation frame.
 */
export function computeGutterStartRect(
  gutter: GutterLayout,
  root: LayoutNode | null,
  fromPanes: Map<string, Rect>,
  gutterPx: number,
): Rect {
  const findSplit = (node: LayoutNode | null): SplitNode | null => {
    if (!node || node.type === "leaf") return null;
    if (node.id === gutter.id) return node;
    return findSplit(node.first) ?? findSplit(node.second);
  };
  const split = findSplit(root);
  if (!split) return gutter.rect;
  const firstUnion = unionRects(collectPaneIds(split.first), fromPanes);
  if (!firstUnion) return gutter.rect;
  if (gutter.direction === "horizontal") {
    return { x: firstUnion.x + firstUnion.w, y: gutter.rect.y, w: gutterPx, h: gutter.rect.h };
  }
  return { x: gutter.rect.x, y: firstUnion.y + firstUnion.h, w: gutter.rect.w, h: gutterPx };
}
