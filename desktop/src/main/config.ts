/**
 * The development profile from the environment: with `AXE_SERVER` set,
 * Desktop talks to that server alone (a profile kept in memory, never
 * saved) with the key from `AXE_TOKEN` or the file at `AXE_TOKEN_FILE`
 * (default ~/.config/axe/token when it exists). Read in Main only. Without
 * it, saved profiles and the first-run picker apply.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { NewProfile } from "../shared/profiles";

export function envProfile(env: NodeJS.ProcessEnv = process.env): NewProfile | null {
  if (!env.AXE_SERVER) return null;
  const url = env.AXE_SERVER.replace(/\/+$/, "");
  let key = env.AXE_TOKEN?.trim() || undefined;
  if (!key) {
    const file = env.AXE_TOKEN_FILE || join(homedir(), ".config", "axe", "token");
    if (existsSync(file)) key = readFileSync(file, "utf8").trim() || undefined;
  }
  return { name: "Environment", server: { mode: "remote", url, apiKey: key }, node: { enabled: false } };
}
