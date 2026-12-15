import { configDefaults, defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    // tests/ holds the Playwright suites (test:browser, test:electron).
    exclude: [...configDefaults.exclude, "tests/**", "out/**", "test-results/**"],
  },
});
