import { defineConfig } from "@playwright/test";
import { enterTempRoot } from "./src/test/temp-root.ts";

enterTempRoot();

// The narrow Electron end-to-end check (tests/electron): the built app
// against a real local `axe mono` (server and node) in a scratch home.
export default defineConfig({
  testDir: "./tests/electron",
  timeout: 120_000,
  workers: 1,
});
