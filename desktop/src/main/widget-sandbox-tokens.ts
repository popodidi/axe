/**
 * `axe-widget://sandbox/tokens.css`: the Quiet tokens Desktop itself uses
 * (`@axe-os/ui` brand + accent tokens and base styles, inlined at build time) plus a thin
 * sandbox base, so a Tier-2 widget inherits Desktop's surfaces, text
 * tones, radii and spacing in both themes without bundling its own CSS.
 * The bootstrap sets `data-theme` on `<html>`, which the tokens key on.
 */
import accentTokens from "@axe-os/ui/styles/accent-tokens.css?raw";
import baseStyles from "@axe-os/ui/styles/base.css?raw";
import brandTokens from "@axe-os/ui/styles/brand-tokens.css?raw";

// The native view sits inside the pane rim on the focused pane surface.
// `--card-bg` is a rounded inset surface that reads against it in both
// themes (in dark, --surface-2 equals the pane surface; in light, --surface-1 does).
const SANDBOX_BASE = `
:root {
  --card-bg: var(--surface-1);
  --card-radius: var(--radius-md);
}
:root[data-theme="light"] {
  --card-bg: var(--surface-2);
}
html, body, #root {
  width: 100%;
  height: 100%;
}
html, body {
  overflow: auto;
  background: var(--surface-overlay);
}
body {
  font-size: var(--text-control);
  line-height: var(--lh-control);
  font-variant-numeric: tabular-nums;
}
`;

export const SANDBOX_TOKENS_CSS = `${brandTokens}\n${baseStyles}\n${accentTokens}\n${SANDBOX_BASE}`;
