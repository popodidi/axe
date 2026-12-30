/**
 * The pinned widgets and docs above the chats: what a change makes of the
 * list, as the server does it (crates/axe-core/src/pin.rs), so a client can
 * show it before the answer is there. A change the server would refuse gives
 * the same list back.
 */
import type { Pin, PinSize } from "@axe-os/api-types";
import { parseRef } from "./refs";
import { isStoreWidgetId } from "./store-widgets";
import { widgetOf } from "./widgets";

/** The most pins the server keeps. */
export const MAX_PINS = 50;

export const PIN_SIZES: readonly PinSize[] = ["small", "wide", "large"];

/**
 * The sizes an item has content for, smallest first; none when it cannot be
 * pinned. A built-in overview fills all three, a doc shows only its icon and
 * name, and a store widget too unless its tile has content (`glanceSizes`).
 */
export function pinSizes(item: string): readonly PinSize[] {
  const ref = parseRef(item);
  if (ref?.kind === "doc") return ["small"];
  if (ref?.kind !== "widget") return [];
  if (isStoreWidgetId(ref.id)) return ["small"];
  return widgetOf(ref.id)?.overview ? PIN_SIZES : [];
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
