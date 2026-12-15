import { defineConfig } from "@playwright/test";
// The macOS host check of the local daemons (tests/macos): the app under
// launchd with a release `axe`. Only on a throwaway Mac or CI runner: it
// uses the real ~/Library/LaunchAgents (desktop/README.md).
export default defineConfig({
  testDir: "./tests/macos",
  timeout: 240_000,
  workers: 1,
});
