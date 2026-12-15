import { defineConfig } from "vite";
// Serves the browser lab (tests/lab) for the Playwright MBT suite.
export default defineConfig({
  root: new URL("./lab", import.meta.url).pathname,
  logLevel: "warn",
  server: { strictPort: true },
});
