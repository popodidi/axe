/** The screens that must show no CLI command are checked with this pattern, so it has to match one. */
import { expect, it } from "vitest";
import { CLI_TEXT } from "./cli-text";

it("matches commands, not prose", () => {
  for (const s of ["Message a bot with axe chat send <bot>.", "from axe token create", "start it with axe node", "Run axe upgrade on the server."])
    expect(s).toMatch(CLI_TEXT);
  for (const s of ['Install "axe" command in PATH', "Where does your axe server run?"]) expect(s).not.toMatch(CLI_TEXT);
});
