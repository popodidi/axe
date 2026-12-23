import { defineConfig } from "@playwright/test";
// Rendered checks of the shared primitives (tests/*.mbt.spec.ts) on the lab
// page, served by Vite from source (tests/vite.config.ts).
const port = process.env.PLAYWRIGHT_PORT || "18090";
export default defineConfig({
  testDir: "./tests",
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    // A failure keeps its trace (DOM snapshots included); CI uploads it.
    trace: "retain-on-failure",
    viewport: { width: 1440, height: 900 },
  },
  webServer: {
    command: `vite --config tests/vite.config.ts --host 127.0.0.1 --port ${port}`,
    url: `http://127.0.0.1:${port}/`,
    reuseExistingServer: false,
  },
});
