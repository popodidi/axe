/**
 * The chat rail precomputes its compositor motion (row slides, the selection
 * pill's chase) from the CSS easing tokens, so its easing evaluation must match
 * the browser's own. Reference values are Chromium's (WAAPI opacity sampled at
 * each progress) for the motion tokens and a keyword.
 */
import { describe, expect, it } from "vitest";
import { cssEasing } from "./components/chat-rail";

const progress = [0.05, 0.1, 0.25, 0.5, 0.75, 0.9];
const chromium: Record<string, number[]> = {
  "cubic-bezier(0.2, 0.8, 0.2, 1)": [0.2022, 0.3967, 0.7673, 0.9461, 0.9911, 0.9988],
  "cubic-bezier(0.2, 0, 0, 1)": [0.0285, 0.1563, 0.6072, 0.8778, 0.9755, 0.9965],
  ease: [0.033, 0.0948, 0.4085, 0.8024, 0.9605, 0.9943],
};

describe("cssEasing", () => {
  for (const [spec, want] of Object.entries(chromium)) {
    it(`matches Chromium for ${spec}`, () => {
      const f = cssEasing(spec);
      progress.forEach((p, i) => expect(f(p)).toBeCloseTo(want[i], 3));
    });
  }

  it("clamps the ends, handles linear, and falls back on unknown input", () => {
    const f = cssEasing("cubic-bezier(0.2, 0.8, 0.2, 1)");
    expect(f(0)).toBe(0);
    expect(f(1)).toBe(1);
    expect(f(-1)).toBe(0);
    expect(f(2)).toBe(1);
    expect(cssEasing("linear")(0.37)).toBeCloseTo(0.37, 6);
    expect(cssEasing("steps(4)")(0.5)).toBeCloseTo(chromium["cubic-bezier(0.2, 0.8, 0.2, 1)"][3], 3);
  });
});
