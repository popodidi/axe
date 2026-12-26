/**
 * No CLI command text in the first run, nor in the five places that used to show one (onboarding
 * §4): the HUD's empty state, the API key placeholder, Settings' daemon
 * status and both "server too old" details. Comments may name commands;
 * code may not.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CLI_TEXT } from "../test/cli-text";

const code = (rel: string) =>
  readFileSync(join(import.meta.dirname, "..", rel), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");

describe("CLI-free copy", () => {
  it.each([
    "renderer/components/hud.tsx",
    "renderer/components/profile-setup.tsx",
    "renderer/components/first-run.tsx",
    "renderer/components/first-chat.tsx",
    "renderer/components/rename-bot.tsx",
    "renderer/first-run-words.ts",
    "renderer/components/settings-dialog.tsx",
    "main/client/probe.ts",
    "main/client/client-bridge.ts",
  ])("%s shows no CLI command", (file) => {
    expect(code(file).split("\n").filter((l) => CLI_TEXT.test(l))).toEqual([]);
  });

  it("matches the commands it guards against, not prose", () => {
    for (const s of ["Message a bot with axe chat send <bot>.", "from axe token create", "start it with axe node", "Run axe upgrade on the server."])
      expect(s).toMatch(CLI_TEXT);
    for (const s of ['Install "axe" command in PATH', "Where does your axe server run?"]) expect(s).not.toMatch(CLI_TEXT);
  });
});
