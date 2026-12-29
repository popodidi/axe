import { expect, test } from "vitest";
import { files } from "../scripts/generate.mjs";
import * as tokens from "./index";
import { base } from "./source";

const { colors, shadows, text } = tokens;

test("both themes give every color as a plain hex value", () => {
  expect(Object.keys(colors.light)).toEqual(Object.keys(colors.dark));
  for (const theme of [colors.dark, colors.light]) for (const value of Object.values(theme)) expect(value).toMatch(/^#([0-9a-f]{6}|[0-9a-f]{8})$/);
});

test("a color that names another one follows it in each theme", () => {
  expect(colors.dark.stateDoneFg).toBe(colors.dark.accentTeal);
  expect(colors.light.stateDoneFg).toBe(colors.light.accentTeal);
  // Two names deep, and another name per theme.
  expect(colors.light.actionDangerFg).toBe(base["action-fg"][1]);
  expect([colors.dark.bubbleBot, colors.light.bubbleBot]).toEqual([colors.dark.surface1, colors.light.surface2]);
});

test("nothing a client without CSS cannot read is left", () => {
  const leaves = (v: unknown): unknown[] => (typeof v === "object" && v ? Object.values(v).flatMap(leaves) : [v]);
  const { space, radius, controlHeight, duration, ease, weight, motionDistance, pressScale } = tokens;
  for (const v of leaves([text, space, radius, controlHeight, duration, ease, weight, motionDistance, pressScale])) expect(v).toBeTypeOf("number");
  for (const { color } of [shadows.dark, shadows.light].flatMap((s) => Object.values(s))) expect(color).toMatch(/^#[0-9a-f]{8}$/);
  expect(text.h1).toEqual({ fontSize: 24, lineHeight: 32, fontWeight: 600, letterSpacing: -0.6 });
});

test("the CSS keeps the names, so a theme or a page can still change one", () => {
  const css = files();
  expect(css["packages/ui/src/styles/brand-tokens.css"]).toContain("--link: var(--text-primary);");
  expect(css["packages/ui/src/styles/role-tokens.css"]).toContain("--state-done-fg: var(--accent-teal);");
});

test("every icon has shapes inside its 16 by 16 grid", () => {
  for (const group of [tokens.refIcons, tokens.stateIcons, tokens.kindIcons, tokens.stepIcons, tokens.actionIcons, tokens.headerIcons])
    for (const [name, icon] of Object.entries(group) as [string, tokens.Icon][]) {
      expect(icon.length, name).toBeGreaterThan(0);
      for (const shape of icon) {
        if (shape[0] === "circle") expect(shape[1].cx + shape[1].r, name).toBeLessThanOrEqual(16);
        if (shape[0] === "rect") expect(shape[1].x + shape[1].width, name).toBeLessThanOrEqual(16);
      }
    }
});
