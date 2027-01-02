import type { Pin } from "@axe-os/api-types";
import { describe, expect, it } from "vitest";
import { addPin, defaultPinSize, isPinned, MAX_PINS, movePin, PIN_SIZES, pinSizes, pinSizeToTileSize, removePin, resizePin, TILE_SIZES, tileSizeToPinSize } from "./index";

const pulse: Pin = { item: "widget:axe.pulse", size: "wide" };
const sales: Pin = { item: "widget:sales", size: "small" };
const plan: Pin = { item: "doc:notes/plan.md", size: "small" };
const list = [pulse, sales, plan];
const items = (pins: readonly Pin[]) => pins.map((p) => p.item);

describe("pins", () => {
  it("pins last, or before another pin", () => {
    expect(addPin([], pulse)).toEqual([pulse]);
    expect(addPin([pulse, sales], plan)).toEqual(list);
    expect(addPin([pulse, plan], sales, plan.item)).toEqual(list);
    expect(isPinned(list, sales.item)).toBe(true);
    expect(isPinned([pulse], sales.item)).toBe(false);
  });

  it("moves, resizes and unpins one pin", () => {
    expect(items(movePin(list, plan.item, pulse.item))).toEqual([plan.item, pulse.item, sales.item]);
    expect(items(movePin(list, pulse.item, plan.item))).toEqual([sales.item, pulse.item, plan.item]);
    expect(items(movePin(list, pulse.item, null))).toEqual([sales.item, plan.item, pulse.item]);
    expect(resizePin(list, pulse.item, "2x1")).toEqual([{ ...pulse, size: "2x1" }, sales, plan]);
    expect(resizePin(list, pulse.item, "2x2")).toEqual([{ ...pulse, size: "2x2" }, sales, plan]);
    expect(resizePin(list, pulse.item, "large")).toEqual([{ ...pulse, size: "large" }, sales, plan]);
    expect(removePin([pulse], pulse.item)).toEqual([]);
    expect(list).toEqual([pulse, sales, plan]);
  });

  it("keeps the list when the server would refuse the change", () => {
    const full = Array.from({ length: MAX_PINS }, (_, i): Pin => ({ item: `widget:w${i}`, size: "small" }));
    expect(addPin(full, pulse)).toBe(full);
    expect(addPin(list, { ...sales, size: "wide" })).toBe(list);
    expect(addPin([pulse], plan, "widget:gone")).toEqual([pulse]);
    expect(movePin(list, "widget:gone", null)).toBe(list);
    expect(movePin(list, plan.item, "widget:gone")).toBe(list);
    expect(movePin(list, plan.item, plan.item)).toBe(list);
    expect(removePin(list, "widget:gone")).toBe(list);
    expect(resizePin(list, "widget:gone", "wide")).toBe(list);
  });

  it("offers the sizes an item has content for", () => {
    expect(PIN_SIZES).toEqual(["small", "2x1", "2x2", "wide", "large"]);
    expect(TILE_SIZES.map(tileSizeToPinSize)).toEqual(PIN_SIZES);
    expect(PIN_SIZES.map(pinSizeToTileSize)).toEqual(TILE_SIZES);
    expect(pinSizes("widget:axe.pulse")).toEqual(PIN_SIZES);
    expect(pinSizes("widget:axe.services")).toEqual(PIN_SIZES);
    expect(pinSizes("widget:sales")).toEqual(["small"]);
    expect(pinSizes("doc:notes/plan.md")).toEqual(["small"]);
    // They need an input, belong to a computer, or come and go.
    for (const item of ["widget:axe.task", "widget:axe.terminal", "widget:axe.unknown", "task:12", "chat:3", "pulse"]) {
      expect(pinSizes(item), item).toEqual([]);
    }
  });

  it("picks the first supported size when pinning an item", () => {
    expect(defaultPinSize("widget:axe.pulse")).toBe("small");
    expect(defaultPinSize("doc:notes/plan.md")).toBe("small");
    expect(defaultPinSize("widget:sales", ["2x1", "2x2"])).toBe("2x1");
    expect(defaultPinSize("widget:sales", ["2x2", "large"])).toBe("2x2");
    expect(defaultPinSize("widget:sales", [])).toBe("small");
  });
});
