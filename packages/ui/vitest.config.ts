import { configDefaults, defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    // tests/ holds the Playwright suite (npm run test:browser).
    exclude: [...configDefaults.exclude, "tests/**", "test-results/**"],
  },
});
