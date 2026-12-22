import { defineConfig, globalIgnores } from "eslint/config";
import next from "eslint-config-next/core-web-vitals";
import ts from "eslint-config-next/typescript";
import { apiTimers } from "@axe-os/ui/lint/no-api-timer";
// Same literal rule as the portal and @axe-os/ui: components style with CSS
// Modules and tokens only.
const literal = "/#[0-9a-f]{3,8}\\b|\\b(rgba?|hsla?)\\(|\\d(e[+-]?\\d+)?px\\b/i";
const message = "Style with CSS modules and design tokens (src/renderer/styles), not literals.";
// The three-part boundary (axe-desktop-app.md §3.2): the client layer never
// knows whether its server is local or remote, and the renderer reaches Main
// only through the preload's API.
export const boundaries = {
  client: ["**/main/server/**", "**/main/node/**", "**/main/supervisor/**", "../server/*", "../node/*", "../supervisor/*"],
  renderer: ["electron", "node:*", "ws", "**/main/**", "**/preload/**"],
  server: ["**/main/node/**", "**/main/client/**", "../node/*", "../client/*"],
  node: ["**/main/server/**", "**/main/client/**", "../server/*", "../client/*"],
};
export default defineConfig([
  ...next,
  ...ts,
  apiTimers,
  {
    settings: { next: { rootDir: "." } },
    rules: {
      "@next/next/no-html-link-for-pages": "off",
      "@next/next/no-img-element": "off",
      "@typescript-eslint/no-unused-vars": ["warn", { ignoreRestSiblings: true }],
    },
  },
  {
    files: ["src/main/client/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        { patterns: [{ group: boundaries.client, message: "main/client must not import main/server, main/node or main/supervisor." }] },
      ],
    },
  },
  {
    files: ["src/main/server/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        { patterns: [{ group: boundaries.server, message: "main/server must not import main/node or main/client: main/profile coordinates them." }] },
      ],
    },
  },
  {
    files: ["src/main/node/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        { patterns: [{ group: boundaries.node, message: "main/node must not import main/server or main/client: main/profile coordinates them." }] },
      ],
    },
  },
  {
    files: ["src/renderer/**/*.ts", "src/renderer/**/*.tsx"],
    rules: {
      "no-restricted-imports": [
        "error",
        { patterns: [{ group: boundaries.renderer, message: "The renderer reaches Main only through window.axe (shared/ipc.ts)." }] },
      ],
    },
  },
  {
    files: ["src/renderer/components/**/*.tsx"],
    rules: {
      "no-restricted-syntax": [
        "error",
        { selector: `Literal[value=${literal}]`, message },
        { selector: `TemplateElement[value.raw=${literal}]`, message },
        { selector: `JSXText[value=${literal}]`, message },
        { selector: "JSXAttribute[name.name='style']", message },
      ],
    },
  },
  {
    files: ["**/*.test.ts", "**/*.test.tsx"],
    rules: { "no-restricted-syntax": "off", "react-hooks/immutability": "off" },
  },
  globalIgnores(["out/**", "dist/**", "test-results/**", "playwright-report/**"]),
]);
