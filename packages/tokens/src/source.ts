// The one source of the look every Axe client shares. After an edit run
//   npm -w @axe-os/tokens run generate
// which writes the CSS Desktop and the portal load and `generated.ts`, the
// same values resolved for a client without CSS. CI fails when they differ.
//
// Names are the CSS custom properties without `--` ("text-primary" is
// `--text-primary`, and `textPrimary` in TypeScript).
//
// A color is a hex literal or "{name}", another color here; a pair is
// [dark, light]; a single value holds in both themes. A color that one client
// alone uses stays with that client (Desktop: renderer/styles/desktop-tokens.css).

export type Color = `#${string}` | `{${string}}`;
export type ThemedColor = Color | readonly [dark: Color, light: Color];
export type ColorGroup = Record<string, ThemedColor>;

/** The neutral theme. */
export const base = {
  // Surfaces describe purpose, not nested card elevations. The base surface,
  // primary and secondary text and the primary action are the Graphite
  // identity's; the layered surfaces keep their steps.
  bg: ["#090a0b", "#fafafa"],
  "surface-nav": ["#141414", "#f8f8f8"],
  "surface-1": ["#1b1b1b", "#ffffff"],
  "surface-2": ["#242424", "#f4f4f4"],
  "surface-3": ["#303030", "#e8e8e8"],
  "surface-hover": ["#222222", "#f5f5f5"],
  "surface-selected": ["#2b2b2b", "#ededed"],
  "surface-overlay": ["#242424", "#ffffff"],

  "text-primary": ["#f5f6f8", "#161719"],
  "text-secondary": ["#b9bbc0", "#494c52"],
  "text-tertiary": ["#a0a0a0", "#666666"],
  "text-disabled": ["#777777", "#929292"],
  "action-bg": ["#f5f6f8", "#161719"],
  "action-fg": ["#090a0b", "#fafafa"],
  "action-hover": ["#d6d6d6", "#3a3a3a"],
  link: "{text-primary}",
  "focus-color": "{text-primary}",
  "border-color": ["#383838", "#e5e5e5"],
  "border-control-color": "#858585",
  "selection-bg": ["#414141", "#d9d9d9"],
  "selection-fg": ["#ffffff", "#202020"],
  /** Behind a dialog. */
  backdrop: ["#00000066", "#00000033"],

  // Reserved semantic colors. Never use these as the brand accent.
  "status-warning": ["#e2bd7e", "#775616"],
  "status-danger": ["#eda5a0", "#a23f38"],
  "status-success": ["#9bc6ac", "#35664b"],
  "status-info": ["#a6bfe1", "#405f89"],
  "status-warning-bg": ["#30291f", "#f6f0e4"],
  "status-danger-bg": ["#352322", "#f9eeec"],
  "status-success-bg": ["#233027", "#edf4ef"],
  "status-info-bg": ["#242d39", "#edf1f7"],

  // Color names older components use for the semantic colors. New ones use the
  // purpose-based names; gold is never a primary action.
  gold: "{status-warning}",
  blue: "{status-info}",
  red: "{status-danger}",
  green: "{status-success}",
  "gold-bg": "{status-warning-bg}",
  "blue-bg": "{status-info-bg}",
  "red-bg": "{status-danger-bg}",
  "green-bg": "{status-success-bg}",

  // Code is neutral by default. Diffs keep their own semantic meaning.
  "syntax-keyword": "{text-primary}",
  "syntax-string": "{text-secondary}",
  "syntax-number": "{text-primary}",
  "syntax-comment": "{text-tertiary}",
  "syntax-function": "{text-primary}",
} as const satisfies ColorGroup;

/**
 * Restrained accents on the neutral theme. Color marks state and data only:
 * status labels, live dot, chart bars and the selected menu option. Chrome,
 * cards, navigation and focus stay neutral.
 */
export const accents = {
  "accent-teal": ["#67d4ba", "#147762"],
  "accent-blue": ["#8bb8ff", "#315fba"],
  "accent-purple": ["#c4a4f5", "#7950af"],
  "accent-amber": ["#edbf79", "#95600c"],
  "accent-teal-bg": ["#19352f", "#e5f4ee"],
  "accent-blue-bg": ["#203149", "#e9f0fc"],
  "accent-purple-bg": ["#30283f", "#f1ebfa"],
  "accent-amber-bg": ["#3b301f", "#fcf2df"],

  // Chart series: the four accents (teal, blue, purple, amber) first, then
  // soft rose, coral, sky and green, stepped in lightness so each stays apart
  // from the accents and from each other under color-vision deficiency (checked
  // on #1b1b1b and #ffffff); then two greys: muted for "No owner"/"none"
  // buckets, stronger for "Other".
  "series-0": ["#67d4ba", "#147762"],
  "series-1": ["#8bb8ff", "#315fba"],
  "series-2": ["#c4a4f5", "#7950af"],
  "series-3": ["#edbf79", "#95600c"],
  "series-4": ["#a25290", "#c46aac"],
  "series-5": ["#b55d29", "#d8773d"],
  "series-6": ["#2f8bcd", "#179cdd"],
  "series-7": ["#5c9f6e", "#5ca373"],
  "series-none": ["#6e6e6e", "#858585"],
  "series-other": ["#cfcfcf", "#4d4d4d"],
} as const satisfies ColorGroup;

/** What the colors above mean: states, data, liveness and diffs. */
export const roles = {
  // Destructive confirm button: the danger role with the action foreground.
  "action-danger-bg": "{status-danger}",
  "action-danger-fg": "{action-fg}",

  // Task states: restrained tinted labels; escalated keeps the danger role.
  // Symbol and text always carry the meaning.
  "state-pending-fg": "{accent-purple}",
  "state-pending-bg": "{accent-purple-bg}",
  "state-in-progress-fg": "{accent-blue}",
  "state-in-progress-bg": "{accent-blue-bg}",
  "state-blocked-fg": "{accent-amber}",
  "state-blocked-bg": "{accent-amber-bg}",
  "state-escalated-fg": "{status-danger}",
  "state-escalated-bg": "{status-danger-bg}",
  "state-done-fg": "{accent-teal}",
  "state-done-bg": "{accent-teal-bg}",

  // Data and selection accents.
  "chart-fill": "{accent-teal}",
  "option-selected-fg": "{accent-blue}",
  "option-selected-bg": "{accent-blue-bg}",

  // Connection, run liveness, and diffs: live is teal, stale warns amber.
  live: "{accent-teal}",
  idle: "{text-disabled}",
  warn: "{accent-amber}",
  "diff-add": "{status-success}",
  "diff-remove": "{status-danger}",
} as const satisfies ColorGroup;

/** Chat and source code, in Desktop and a phone app; the portal has neither. */
export const chat = {
  // Message bubbles: solid, one step off the card in either theme.
  "bubble-own": "{surface-3}",
  "bubble-bot": ["{surface-1}", "{surface-2}"],
  // Reply preview: a smaller, dimmer bubble sitting just above its message.
  "reply-bubble-bg": ["#1e1e1e", "{surface-nav}"],
  "reply-bubble-hover": "{surface-selected}",
  "reply-bubble-border-color": ["#ffffff0f", "#0000000d"],

  // The read-only source viewer: a restrained WCAG-AA palette on an inset
  // code surface.
  "code-bg": ["#181818", "#f6f6f7"],
  "code-bar-bg": ["#1c1c1c", "#efefef"],
  "code-gutter-fg": ["#6f7681", "#767d87"],
  "code-syntax-keyword": ["#c9a0ff", "#7c3aed"],
  "code-syntax-string": ["#8fd19e", "#1a7f37"],
  "code-syntax-number": ["#f2b880", "#9a5000"],
  "code-syntax-comment": ["#8b949e", "#656d76"],
  "code-syntax-function": ["#79c0ff", "#0550ae"],
  "code-syntax-type": ["#e5c07b", "#953800"],
  "code-syntax-attr": ["#9cdcfe", "#0a3069"],
  "code-syntax-meta": ["#a5b4fc", "#4f46e5"],
} as const satisfies ColorGroup;

/** Shadows straight down: offset and blur in px, color as [dark, light]. */
export const shadow = {
  overlay: { y: 8, blur: 32, color: ["#00000040", "#00000014"] },
  popover: { y: 4, blur: 16, color: ["#00000033", "#00000012"] },
} as const;

export const weight = { regular: 400, medium: 500, semibold: 600, bold: 700 } as const;

/** Letter spacing in em. */
export const tracking = {
  heading: -0.025,
  label: 0,
  // The Axe OS wordmark, as axe-os.io's header: Inter Regular at tight
  // tracking, thickened with a hairline stroke (`stroke-wordmark`).
  wordmark: -0.07,
} as const;

/** The wordmark's stroke in em. */
export const strokeWordmark = 0.034;

/** Type sizes and line heights in px. */
export const text = {
  h1: { size: 24, line: 32, weight: "semibold", tracking: "heading" },
  h2: { size: 18, line: 24, weight: "semibold", tracking: "heading" },
  h3: { size: 16, line: 22, weight: "semibold", tracking: "label" },
  body: { size: 14, line: 21, weight: "regular", tracking: "label" },
  control: { size: 13, line: 20, weight: "regular", tracking: "label" },
  label: { size: 12, line: 16, weight: "regular", tracking: "label" },
  caption: { size: 11, line: 15, weight: "regular", tracking: "label" },
} as const;

/**
 * CSS font stacks, for the CSS alone: a phone app names its fonts itself.
 * Inter (--font-inter) and DM Mono (--font-dm-mono) come from fonts.css, which
 * the portal loads; without it (Axe Desktop) both stay on the system stacks.
 */
export const fontStack = {
  body: "var(--font-inter, -apple-system), -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
  mono: "var(--font-dm-mono, ui-monospace), ui-monospace, 'SFMono-Regular', Consolas, 'Liberation Mono', monospace",
} as const;

/** Spacing in px: explicit micro-spacing, then the numbered scale. */
export const space = {
  "2px": 2,
  "4px": 4,
  "6px": 6,
  "10px": 10,
  "12px": 12,
  1: 8,
  2: 16,
  3: 24,
  4: 32,
  5: 48,
  6: 64,
  7: 80,
  8: 120,
} as const;

/** Control heights in px. */
export const controlHeight = { compact: 28, default: 32, touch: 44 } as const;

/**
 * Corner radii in px, a soft rounded scale: inline marks (xs), controls
 * (buttons, chips, menu items, selected rows: sm), inputs and wells (fields,
 * code blocks, alerts, toasts: md), cards and floating menus (lg), dialogs
 * and modals (xl), then pill badges.
 */
export const radius = { xs: 6, sm: 10, md: 12, lg: 16, xl: 20, pill: 99 } as const;

/** Durations in ms. Under reduced motion all are 0. */
export const duration = { instant: 0, fast: 120, feedback: 160, disclosure: 200, layout: 275 } as const;

/** Easing curves, as the two control points of a cubic Bezier. */
export const ease = { standard: [0.2, 0, 0, 1], layout: [0.2, 0.8, 0.2, 1] } as const;

/** How far (px) something moves as it enters. Under reduced motion 0. */
export const motionDistance = 4;

/** The scale of a pressed control. Under reduced motion 1. */
export const pressScale = 0.98;
