import { defineConfig } from "@playwright/test";
// The browser lab (tests/lab.spec.ts, tests/lab-*.spec.ts): the real renderer on a mock API in
// real Chromium, served by Vite from source (tests/vite.config.ts).
const port = process.env.PLAYWRIGHT_PORT || "18091";
export default defineConfig({
  testDir: "./tests",
  testMatch: /lab(-[a-z]+)?\.spec\.ts$/,
  use: { baseURL: `http://127.0.0.1:${port}`, viewport: { width: 1440, height: 900 } },
  webServer: {
    command: `vite --config tests/vite.config.ts --host 127.0.0.1 --port ${port}`,
    url: `http://127.0.0.1:${port}/`,
    reuseExistingServer: false,
  },
});
