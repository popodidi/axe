import { configDefaults, defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    exclude: [...configDefaults.exclude, "tests/**", ".playwright/**"],
    // Charts use the viewer's zone; fixtures are written for UTC unless a
    // test file sets its own zone (lib/local-time.test.ts).
    env: { TZ: "UTC" },
  },
});
