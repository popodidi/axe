import { describe, expect, it } from "vitest";
import { SERIES_HUES, seriesSlots } from "./series";

describe("seriesSlots", () => {
  it("gives every hued group its own hue and neutrals a grey", () => {
    // The owner's #8818 chart: ten owners used to wrap six colors.
    const owners = [
      "No owner",
      "bot:agy-trial",
      "bot:axe-os",
      "bot:cc-trial",
      "bot:hlab-admin",
      "bot:pi-trial",
      "bot:rake-quant",
      "bot:tn-cos",
      "bot:tt-ceo",
    ];
    const slots = seriesSlots(owners);
    expect(slots[0]).toBe("None");
    const hues = slots.slice(1);
    expect(new Set(hues).size).toBe(hues.length);
    expect(hues.every((s) => typeof s === "number" && s < SERIES_HUES)).toBe(true);
  });
  it("keeps No owner, none and Other apart from each other", () => {
    expect(seriesSlots(["a", "none", "Other (2 groups)", "other"])).toEqual([
      0,
      "None",
      "Other",
      "Other",
    ]);
  });
});
