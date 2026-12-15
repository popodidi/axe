// Shared Quiet style lint (plan D4): colors and lengths come from tokens.
// Only the token files in @axe-os/ui (src/styles) hold literal values; every
// consumer (portal, cloud console, desktop) extends this config:
//
//   import { quietStylelint } from "@axe-os/ui/lint";
//   export default quietStylelint({ ignoreFiles: ["out/**"] });
import offTokenPx from "./no-off-token-px.mjs";

export const literalFunctions = [
  "rgb",
  "rgba",
  "hsl",
  "hsla",
  "hwb",
  "lab",
  "lch",
  "oklab",
  "oklch",
  "color",
  "color-mix",
];

/**
 * The stylelint config. `ignoreFiles` adds the consumer's build output;
 * `breakpointFiles` (path suffixes) may define `@value` media queries in px.
 */
export function quietStylelint({ ignoreFiles = [], breakpointFiles = [] } = {}) {
  return {
    plugins: [offTokenPx],
    ignoreFiles: ["**/node_modules/**", ...ignoreFiles],
    rules: {
      "color-no-hex": true,
      "color-named": "never",
      "function-disallowed-list": literalFunctions,
      "axe/no-off-token-px": [
        true,
        { breakpointFiles: ["styles/breakpoints.module.css", ...breakpointFiles] },
      ],
    },
  };
}

export { offTokenPx };
export default quietStylelint;
