import { defineConfig, globalIgnores } from "eslint/config";
import next from "eslint-config-next/core-web-vitals";
import ts from "eslint-config-next/typescript";
import { apiTimers } from "./lint/no-api-timer.mjs";
// Same literal rule as the portal (web/eslint.config.mjs): components style
// with CSS Modules and tokens only.
const literal = "/#[0-9a-f]{3,8}\\b|\\b(rgba?|hsla?)\\(|\\d(e[+-]?\\d+)?px\\b/i";
const message = "Style with CSS modules and design tokens (src/styles), not literals.";
export default defineConfig([
  ...next,
  ...ts,
  apiTimers,
  {
    settings: { next: { rootDir: "." } },
    rules: {
      "@next/next/no-html-link-for-pages": "off",
      "@typescript-eslint/no-unused-vars": ["warn", { ignoreRestSiblings: true }],
    },
  },
  {
    files: ["src/components/**/*.tsx"],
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
    // Model-based test harnesses hand the test a bridge object (setters,
    // call logs) through props, which they fill in during render.
    files: ["src/**/*.mbt.test.tsx"],
    rules: { "react-hooks/immutability": "off" },
  },
  globalIgnores(["test-results/**"]),
]);
