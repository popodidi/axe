import { configDefaults, defineConfig } from "vitest/config";
import { enterTempRoot } from "./src/test/temp-root.ts";

enterTempRoot();

export default defineConfig({
  test: {
    // tests/ holds the Playwright suites (test:browser, test:electron).
    exclude: [...configDefaults.exclude, "tests/**", "out/**", "test-results/**"],
    // Keep the Quiet token sheets Main serves to the widget sandbox
    // (`?raw` imports in src/main/widget-sandbox-tokens.ts) as real text.
    css: { include: [/styles\/(base|(brand|accent)-tokens)\.css/] },
  },
});
