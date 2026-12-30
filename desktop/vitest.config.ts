import { configDefaults, defineConfig } from "vitest/config";
import { enterTempRoot } from "./src/test/temp-root.ts";

enterTempRoot();

export default defineConfig({
  test: {
    // tests/ holds the Playwright suites (test:browser, test:electron).
    exclude: [...configDefaults.exclude, "tests/**", "out/**", "test-results/**"],
  },
});
