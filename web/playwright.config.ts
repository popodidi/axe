import { defineConfig } from "@playwright/test";
const port = process.env.PLAYWRIGHT_PORT || "18080";
export default defineConfig({
  testDir: "./tests",
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    // A failure keeps its trace (DOM snapshots included); CI uploads it.
    trace: "retain-on-failure",
    viewport: { width: 1440, height: 1000 },
    // Charts use the browser's zone; fixtures are written for UTC unless a
    // test sets its own (`test.use({ timezoneId })`).
    timezoneId: "UTC",
  },
  webServer: {
    command: "npm start",
    url: `http://127.0.0.1:${port}/healthz`,
    env: { PORT: port },
    reuseExistingServer: false,
  },
});
