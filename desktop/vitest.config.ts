import { configDefaults, defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    // tests/ holds the Playwright suites (test:browser, test:electron).
    exclude: [...configDefaults.exclude, "tests/**", "out/**", "test-results/**"],
    // Keep the Quiet token sheets Main serves to the component sandbox
    // (`?raw` imports in src/main/component-sandbox-tokens.ts) as real text.
    css: { include: [/styles\/(brand|accent)-tokens\.css/] },
  },
});
