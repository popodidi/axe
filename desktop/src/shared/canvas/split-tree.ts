/**
 * Pure recursive binary split-tree model for the Desktop canvas workspace.
 * Zero React or Electron dependencies.
 */
import type { ComponentRegistry, PaneInstance } from "./contract";

export type SplitDirection = "horizontal" | "vertical";
export type SplitPosition = "right" | "bottom" | "left" | "top";
export type FocusDirection = "left" | "right" | "up" | "down";

export type LeafNode = {
  type: "leaf";
  paneId: string;
};

export type SplitNode = {
  type: "split";
  id: string;
  /** "horizontal" splits left/right; "vertical" splits top/bottom. */
  direction: SplitDirection;
  /** Fraction allocated to `first`, clamped to [MIN_SPLIT_RATIO, MAX_SPLIT_RATIO]. */
  ratio: number;
  first: LayoutNode;
  second: LayoutNode;
};

export type LayoutNode = LeafNode | SplitNode;

export const MIN_SPLIT_RATIO = 0.15;
export const MAX_SPLIT_RATIO = 0.85;
export const DEFAULT_SPLIT_RATIO = 0.5;
export const RESIZE_STEP = 0.05;

export function clampRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return DEFAULT_SPLIT_RATIO;
  return Math.round(Math.min(MAX_SPLIT_RATIO, Math.max(MIN_SPLIT_RATIO, ratio)) * 1000) / 1000;
}

export function collectPaneIds(root: LayoutNode | null): string[] {
  if (!root) return [];
  if (root.type === "leaf") return [root.paneId];
  return [...collectPaneIds(root.first), ...collectPaneIds(root.second)];
}

export function hasPane(root: LayoutNode | null, paneId: string): boolean {
  if (!root) return false;
  if (root.type === "leaf") return root.paneId === paneId;
  return hasPane(root.first, paneId) || hasPane(root.second, paneId);
}

/** Returns the direct parent split's direction for `paneId`, or `null` if `paneId` is the root leaf (or absent). */
export function findParentSplitDirection(root: LayoutNode | null, paneId: string): SplitDirection | null {
  if (!root || root.type === "leaf") return null;
  if (root.first.type === "leaf" && root.first.paneId === paneId) return root.direction;
  if (root.second.type === "leaf" && root.second.paneId === paneId) return root.direction;
  return findParentSplitDirection(root.first, paneId) ?? findParentSplitDirection(root.second, paneId);
}

/**
 * Computes the default alternating BSP/Fibonacci split position for `targetPaneId`:
 * - Single root leaf (no parent split) -> `"right"` (`horizontal`)
 * - Parent split is `"horizontal"` -> `"bottom"` (`vertical`)
 * - Parent split is `"vertical"` -> `"right"` (`horizontal`)
 */
export function defaultAutoSplitPosition(root: LayoutNode | null, targetPaneId: string): "right" | "bottom" {
  return findParentSplitDirection(root, targetPaneId) === "horizontal" ? "bottom" : "right";
}

/** Splits `targetPaneId` by inserting `newPaneId` at `position` (`right|bottom|left|top`). */
export function splitLeaf(
  root: LayoutNode | null,
  targetPaneId: string,
  newPaneId: string,
  position: SplitPosition,
  splitId: string,
  ratio = DEFAULT_SPLIT_RATIO,
): LayoutNode {
  if (!root) return { type: "leaf", paneId: newPaneId };
  const direction: SplitDirection = position === "left" || position === "right" ? "horizontal" : "vertical";
  const newFirst = position === "left" || position === "top";
  const clamped = clampRatio(ratio);

  const walk = (node: LayoutNode): LayoutNode => {
    if (node.type === "leaf") {
      if (node.paneId !== targetPaneId) return node;
      const newLeaf: LeafNode = { type: "leaf", paneId: newPaneId };
      return {
        type: "split",
        id: splitId,
        direction,
        ratio: clamped,
        first: newFirst ? newLeaf : node,
        second: newFirst ? node : newLeaf,
      };
    }
    const nextFirst = walk(node.first);
    const nextSecond = walk(node.second);
    if (nextFirst === node.first && nextSecond === node.second) return node;
    return { ...node, first: nextFirst, second: nextSecond };
  };
  return walk(root);
}

/** Removes `paneId` and collapses its parent split cleanly. */
export function removeLeaf(root: LayoutNode | null, paneId: string): LayoutNode | null {
  if (!root) return null;
  if (root.type === "leaf") return root.paneId === paneId ? null : root;
  const first = removeLeaf(root.first, paneId);
  const second = removeLeaf(root.second, paneId);
  if (!first) return second;
  if (!second) return first;
  if (first === root.first && second === root.second) return root;
  return { ...root, first, second };
}

/** Updates one split node's ratio. */
export function resizeSplit(root: LayoutNode | null, splitId: string, ratio: number): LayoutNode | null {
  if (!root) return null;
  const clamped = clampRatio(ratio);
  const walk = (node: LayoutNode): LayoutNode => {
    if (node.type === "leaf") return node;
    if (node.id === splitId) return { ...node, ratio: clamped };
    const first = walk(node.first);
    const second = walk(node.second);
    if (first === node.first && second === node.second) return node;
    return { ...node, first, second };
  };
  return walk(root);
}

/** Swaps two leaves in place (drag header to move/swap). */
export function swapLeaves(root: LayoutNode | null, paneA: string, paneB: string): LayoutNode | null {
  if (!root || paneA === paneB) return root;
  if (!hasPane(root, paneA) || !hasPane(root, paneB)) return root;
  const walk = (node: LayoutNode): LayoutNode => {
    if (node.type === "leaf") {
      if (node.paneId === paneA) return { type: "leaf", paneId: paneB };
      if (node.paneId === paneB) return { type: "leaf", paneId: paneA };
      return node;
    }
    return { ...node, first: walk(node.first), second: walk(node.second) };
  };
  return walk(root);
}

export type NormRect = { x: number; y: number; w: number; h: number };

/** Projects every leaf onto normalized [0,1]x[0,1] rectangles for directional navigation. */
export function computeLeafRects(root: LayoutNode | null): Map<string, NormRect> {
  const out = new Map<string, NormRect>();
  if (!root) return out;
  const walk = (node: LayoutNode, r: NormRect) => {
    if (node.type === "leaf") {
      out.set(node.paneId, r);
      return;
    }
    if (node.direction === "horizontal") {
      const w1 = r.w * node.ratio;
      walk(node.first, { x: r.x, y: r.y, w: w1, h: r.h });
      walk(node.second, { x: r.x + w1, y: r.y, w: r.w - w1, h: r.h });
    } else {
      const h1 = r.h * node.ratio;
      walk(node.first, { x: r.x, y: r.y, w: r.w, h: h1 });
      walk(node.second, { x: r.x, y: r.y + h1, w: r.w, h: r.h - h1 });
    }
  };
  walk(root, { x: 0, y: 0, w: 1, h: 1 });
  return out;
}

/** Finds the closest pane in `dir` from `paneId` using normalized geometry. */
export function findDirectionalNeighbor(root: LayoutNode | null, paneId: string, dir: FocusDirection): string | null {
  const rects = computeLeafRects(root);
  const src = rects.get(paneId);
  if (!src) return null;
  const cx = src.x + src.w / 2;
  const cy = src.y + src.h / 2;
  let bestId: string | null = null;
  let bestScore = Infinity;

  for (const [id, r] of rects) {
    if (id === paneId) continue;
    const rx = r.x + r.w / 2;
    const ry = r.y + r.h / 2;
    const overlapY = Math.min(src.y + src.h, r.y + r.h) - Math.max(src.y, r.y);
    const overlapX = Math.min(src.x + src.w, r.x + r.w) - Math.max(src.x, r.x);
    let primaryDist = Infinity;
    let secondaryDist = 0;

    if (dir === "right" && r.x >= src.x + src.w - 0.001) {
      primaryDist = r.x - (src.x + src.w);
      secondaryDist = overlapY > 0 ? Math.abs(ry - cy) * 0.25 : Math.abs(ry - cy) + 1;
    } else if (dir === "left" && r.x + r.w <= src.x + 0.001) {
      primaryDist = src.x - (r.x + r.w);
      secondaryDist = overlapY > 0 ? Math.abs(ry - cy) * 0.25 : Math.abs(ry - cy) + 1;
    } else if (dir === "down" && r.y >= src.y + src.h - 0.001) {
      primaryDist = r.y - (src.y + src.h);
      secondaryDist = overlapX > 0 ? Math.abs(rx - cx) * 0.25 : Math.abs(rx - cx) + 1;
    } else if (dir === "up" && r.y + r.h <= src.y + 0.001) {
      primaryDist = src.y - (r.y + r.h);
      secondaryDist = overlapX > 0 ? Math.abs(rx - cx) * 0.25 : Math.abs(rx - cx) + 1;
    }
    const score = primaryDist * 4 + secondaryDist;
    if (score < bestScore) {
      bestScore = score;
      bestId = id;
    }
  }
  return bestId;
}

/** Finds the nearest enclosing split of `paneId` along `direction` (for keyboard resize). */
export function findEnclosingSplit(
  root: LayoutNode | null,
  paneId: string,
  direction: SplitDirection,
): { splitId: string; ratio: number; inFirst: boolean } | null {
  if (!root || root.type === "leaf") return null;
  let found: { splitId: string; ratio: number; inFirst: boolean } | null = null;
  const walk = (node: LayoutNode): boolean => {
    if (node.type === "leaf") return node.paneId === paneId;
    const inFirst = walk(node.first);
    const inSecond = !inFirst && walk(node.second);
    if ((inFirst || inSecond) && !found && node.direction === direction) {
      found = { splitId: node.id, ratio: node.ratio, inFirst };
    }
    return inFirst || inSecond;
  };
  walk(root);
  return found;
}

/** Computes the aggregate minimum width & height needed to display `root` without crushing splits. */
export function computeMinCanvasSize(
  root: LayoutNode | null,
  panes: Record<string, PaneInstance>,
  registry: ComponentRegistry,
  gutterPx = 6,
): { minWidth: number; minHeight: number } {
  if (!root) return { minWidth: 0, minHeight: 0 };
  if (root.type === "leaf") {
    const inst = panes[root.paneId];
    const sizing = inst ? registry.get(inst.componentId)?.manifest.sizing : undefined;
    return { minWidth: sizing?.minWidth ?? 280, minHeight: sizing?.minHeight ?? 200 };
  }
  const a = computeMinCanvasSize(root.first, panes, registry, gutterPx);
  const b = computeMinCanvasSize(root.second, panes, registry, gutterPx);
  if (root.direction === "horizontal") {
    return {
      minWidth: a.minWidth + b.minWidth + gutterPx,
      minHeight: Math.max(a.minHeight, b.minHeight),
    };
  }
  return {
    minWidth: Math.max(a.minWidth, b.minWidth),
    minHeight: a.minHeight + b.minHeight + gutterPx,
  };
}
