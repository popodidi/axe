/**
 * The pinned widgets and docs above the chats: what a change makes of the
 * list, as the server does it (crates/axe-core/src/pin.rs), so a client can
 * show it before the answer is there. A change the server would refuse gives
 * the same list back.
 */
import type { Pin, PinSize } from "@axe-os/api-types";
import { parseRef } from "./refs";
import { isStoreWidgetId } from "./store-widgets";
import { tileSizeToPinSize } from "./widget-contract";
import { widgetOf } from "./widgets";

/** The most pins the server keeps. */
export const MAX_PINS = 50;

export const PIN_SIZES: readonly PinSize[] = ["small", "2x1", "2x2", "wide", "large"];

/**
 * The sizes an item has content for, in canonical order; none when it cannot be
 * pinned. Built-in overviews declare their supported `tileSizes`, a doc shows
 * only its icon and name (`small`), and a store widget too unless its tile has
 * content (`glanceSizes`).
 */
export function pinSizes(item: string): readonly PinSize[] {
  const ref = parseRef(item);
  if (ref?.kind === "doc") return ["small"];
  if (ref?.kind !== "widget") return [];
  if (isStoreWidgetId(ref.id)) return ["small"];
  const w = widgetOf(ref.id);
  if (!w) return [];
  if (w.tileSizes?.length) {
    const allowed = new Set(w.tileSizes.map(tileSizeToPinSize));
    return PIN_SIZES.filter((z) => allowed.has(z));
  }
  return w.overview ? PIN_SIZES : [];
}

/**
 * The initial size when pinning `item`: its first supported size instead of
 * forcing `"small"` when a widget does not support `1x1`.
 */
export function defaultPinSize(item: string, supported?: readonly PinSize[]): PinSize {
  const sizes = supported !== undefined ? supported : pinSizes(item);
  return sizes[0] ?? "small";
}

export const isPinned = (pins: readonly Pin[], item: string): boolean => pins.some((p) => p.item === item);

/** `pins` with `pin` before the pin `before`, or last. */
export function addPin(pins: readonly Pin[], pin: Pin, before: string | null = null): readonly Pin[] {
  if (isPinned(pins, pin.item) || pins.length >= MAX_PINS) return pins;
  return insert(pins, pin, before) ?? pins;
}

export function removePin(pins: readonly Pin[], item: string): readonly Pin[] {
  return isPinned(pins, item) ? pins.filter((p) => p.item !== item) : pins;
}

export function resizePin(pins: readonly Pin[], item: string, size: PinSize): readonly Pin[] {
  return pins.some((p) => p.item === item && p.size !== size) ? pins.map((p) => (p.item === item ? { ...p, size } : p)) : pins;
}

/** `pins` with `item` moved before the pin `before`, or to the end. */
export function movePin(pins: readonly Pin[], item: string, before: string | null): readonly Pin[] {
  const pin = pins.find((p) => p.item === item);
  if (!pin || before === item) return pins;
  return insert(removePin(pins, item), pin, before) ?? pins;
}

function insert(pins: readonly Pin[], pin: Pin, before: string | null): readonly Pin[] | null {
  const at = before === null ? pins.length : pins.findIndex((p) => p.item === before);
  return at < 0 ? null : [...pins.slice(0, at), pin, ...pins.slice(at)];
}
