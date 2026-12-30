// Writes what the clients read from src/source.ts: the CSS files Desktop and
// the portal load, and src/generated.ts, the same values resolved for a client
// without CSS variables, and src/widget-css.ts, the styles of a bot-made
// widget's page. `--check` writes nothing and fails on a difference.
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import * as source from "../src/source.ts";

const root = resolve(import.meta.dirname, "../../..");
const THEMES = ["dark", "light"];
const HEADER = "Generated from packages/tokens/src/source.ts by `npm -w @axe-os/tokens run generate`.\n * Do not edit: CI fails on a difference.";

// ---- CSS ---------------------------------------------------------------------

const px = (n) => `${n}px`;
const em = (n) => (n === 0 ? "0" : `${n}em`);
const cssColor = (c) => c.replace(/^\{(.+)\}$/, "var(--$1)");
const prefixed = (prefix, group, value) => Object.entries(group).map(([name, v]) => [`${prefix}${name}`, value(v)]);

/** A color group as [name, value] for `:root`, and what the light theme changes. */
const colorDecls = (group) => ({
  root: Object.entries(group).map(([name, c]) => [name, cssColor(typeof c === "string" ? c : c[0])]),
  light: Object.entries(group).flatMap(([name, c]) => (typeof c === "string" ? [] : [[name, cssColor(c[1])]])),
});
const shadowDecls = (theme) => prefixed("shadow-", source.shadow, (s) => `0 ${px(s.y)} ${px(s.blur)} ${s.color[theme]}`);

const block = (selector, decls, indent = "") =>
  `${indent}${selector} {\n${decls.map(([name, value]) => `${indent}  ${name === "color-scheme" ? name : `--${name}`}: ${value};\n`).join("")}${indent}}\n`;

const cssFile = (about, ...blocks) => `/* ${about}\n * ${HEADER}\n */\n${blocks.join("\n")}`;

function brandCss() {
  const { root: dark, light } = colorDecls(source.base);
  const { text, weight, tracking, strokeWordmark, fontStack, space, controlHeight, radius, duration, ease, motionDistance, pressScale } = source;
  return cssFile(
    'The neutral axe theme: dark by default, data-theme="light" on html selects light.',
    block(":root", [
      ["color-scheme", "dark"],
      ...dark,
      ...shadowDecls(0),
      ["border-subtle", "1px solid var(--border-color)"],
      ["border-control", "1px solid var(--border-control-color)"],
      ...prefixed("font-", fontStack, String),
      ...prefixed("text-", text, (t) => px(t.size)),
      ...prefixed("lh-", text, (t) => px(t.line)),
      ...prefixed("weight-", weight, String),
      ...prefixed("tracking-", tracking, em),
      ["stroke-wordmark", em(strokeWordmark)],
      ...prefixed("space-", space, px),
      ...prefixed("control-height-", controlHeight, px),
      ...prefixed("radius-", radius, px),
      ...prefixed("duration-", duration, (ms) => `${ms}ms`),
      ...prefixed("ease-", ease, (points) => `cubic-bezier(${points.join(", ")})`),
      ["motion-distance", px(motionDistance)],
      ["press-scale", String(pressScale)],
    ]),
    block(':root[data-theme="light"]', [["color-scheme", "light"], ...light, ...shadowDecls(1)]),
    `@media (prefers-reduced-motion: reduce) {\n${block(
      ":root",
      [...prefixed("duration-", duration, () => "0ms"), ["motion-distance", "0px"], ["press-scale", "1"]],
      "  ",
    )}}\n`,
  );
}

function colorCss(about, group) {
  const { root: dark, light } = colorDecls(group);
  return cssFile(about, block(":root", dark), ...(light.length ? [block(':root[data-theme="light"]', light)] : []));
}

const ACCENTS_ABOUT = "Restrained accents and chart series: color marks state and data only.";

// ---- TypeScript --------------------------------------------------------------

const camel = (name) => name.replace(/-(\w)/g, (_, c) => c.toUpperCase());
const allColors = { ...source.base, ...source.accents, ...source.roles, ...source.chat };

/** The hex value of color `name` in theme `theme` (0 dark, 1 light). */
function resolveColor(name, theme, seen = []) {
  const themed = allColors[name];
  if (!themed) throw new Error(`no color "${name}" (from ${seen.join(" > ")})`);
  if (seen.includes(name)) throw new Error(`color "${name}" refers to itself: ${seen.join(" > ")}`);
  const value = typeof themed === "string" ? themed : themed[theme];
  const ref = /^\{(.+)\}$/.exec(value)?.[1];
  if (ref) return resolveColor(ref, theme, [...seen, name]);
  if (!/^#([0-9a-f]{6}|[0-9a-f]{8})$/.test(value)) throw new Error(`color "${name}" is not #rrggbb or #rrggbbaa: ${value}`);
  return value;
}

/** `value` as a TypeScript literal: short lists and objects on one line. */
function literal(value, indent = "") {
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => literal(v)).join(", ")}]`;
  const entries = Object.entries(value).map(([k, v]) => [/^([a-z_]\w*|\d+)$/i.test(k) ? k : JSON.stringify(k), v]);
  if (indent && entries.every(([, v]) => typeof v !== "object")) {
    const line = `{ ${entries.map(([k, v]) => `${k}: ${literal(v)}`).join(", ")} }`;
    if (line.length <= 100) return line;
  }
  return `{\n${entries.map(([k, v]) => `${indent}  ${k}: ${literal(v, `${indent}  `)},\n`).join("")}${indent}}`;
}

const perTheme = (of) => Object.fromEntries(THEMES.map((name, i) => [name, of(i)]));
const map = (group, of) => Object.fromEntries(Object.entries(group).map(([name, v]) => [name, of(v)]));
/** Letter spacing in px, without floating-point noise. */
const spacing = (t) => Number((source.tracking[t.tracking] * t.size).toFixed(4));

function typescript() {
  const values = [
    [
      "Every shared color, resolved for each theme, as #rrggbb or #rrggbbaa.",
      "colors",
      perTheme((i) => Object.fromEntries(Object.keys(allColors).map((name) => [camel(name), resolveColor(name, i)]))),
    ],
    [
      "Shadows per theme: offsets and blur in px.",
      "shadows",
      perTheme((i) => map(source.shadow, (s) => ({ x: 0, y: s.y, blur: s.blur, color: s.color[i] }))),
    ],
    [
      "Text styles: sizes, line heights and letter spacing in px.",
      "text",
      map(source.text, (t) => ({ fontSize: t.size, lineHeight: t.line, fontWeight: source.weight[t.weight], letterSpacing: spacing(t) })),
    ],
    ["Font weights.", "weight", source.weight],
    ['Spacing in px: `space[2]` is `--space-2`, `space["6px"]` is `--space-6px`.', "space", source.space],
    ["Control heights in px.", "controlHeight", source.controlHeight],
    ["Corner radii in px.", "radius", source.radius],
    ["Durations in ms. Use 0 when the user asks for reduced motion.", "duration", source.duration],
    ["Easing curves: the four numbers of a cubic Bezier.", "ease", source.ease],
    ["How far (px) something moves as it enters. Use 0 under reduced motion.", "motionDistance", source.motionDistance],
    ["The scale of a pressed control. Use 1 under reduced motion.", "pressScale", source.pressScale],
  ];
  return `/**\n * ${HEADER}\n */\n\n${values.map(([doc, name, value]) => `/** ${doc} */\nexport const ${name} = ${literal(value)} as const;\n`).join("\n")}`;
}

// ---- the page of a bot-made widget ---------------------------------------------

// A widget's page sits inside the pane rim on the focused pane surface.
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

/** The tokens and base styles Axe itself uses, as one stylesheet for that page. */
function widgetCss() {
  const accents = colorCss(ACCENTS_ABOUT, source.accents);
  const css = `${brandCss()}\n${readFileSync(resolve(root, "packages/ui/src/styles/base.css"), "utf8")}\n${accents}\n${SANDBOX_BASE}`;
  return `/**\n * ${HEADER}\n */\n\n/** The stylesheet of a bot-made widget's page, for both themes (\`data-theme\` on html). */\nexport const SANDBOX_TOKENS_CSS = ${JSON.stringify(css)};\n`;
}

// ---- files -------------------------------------------------------------------

/** Every generated file, by its path from the repository root. */
export const files = () => ({
  "packages/ui/src/styles/brand-tokens.css": brandCss(),
  "packages/ui/src/styles/accent-tokens.css": colorCss(ACCENTS_ABOUT, source.accents),
  "packages/ui/src/styles/role-tokens.css": colorCss("What the shared colors mean: states, data, liveness and diffs.", source.roles),
  "desktop/src/renderer/styles/chat-tokens.css": colorCss("The chat and source-code colors Desktop shares with a phone app.", source.chat),
  "packages/tokens/src/generated.ts": typescript(),
  "packages/tokens/src/widget-css.ts": widgetCss(),
});

function main(args) {
  if (args.some((a) => a !== "--check")) {
    console.error("usage: generate.mjs [--check]");
    return 2;
  }
  const check = args.includes("--check");
  let differ = 0;
  for (const [path, want] of Object.entries(files())) {
    const file = resolve(root, path);
    let have = null;
    try {
      have = readFileSync(file, "utf8");
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
    if (have === want) continue;
    differ += 1;
    if (!check) {
      writeFileSync(file, want);
      console.log(`wrote ${path}`);
      continue;
    }
    const a = (have ?? "").split("\n");
    const b = want.split("\n");
    const line = b.findIndex((text, i) => text !== a[i]);
    const at = line < 0 ? b.length : line;
    console.error(`${path}:${at + 1} is not what packages/tokens/src/source.ts gives\n  is:        ${a[at] ?? "(no line)"}\n  should be: ${b[at] ?? "(no line)"}`);
  }
  if (check && differ) {
    console.error("\nEdit packages/tokens/src/source.ts, never a generated file, then run: npm -w @axe-os/tokens run generate");
    return 1;
  }
  if (!differ) console.log("tokens: every generated file is current");
  return 0;
}

if (process.argv[1] === import.meta.filename) process.exitCode = main(process.argv.slice(2));
