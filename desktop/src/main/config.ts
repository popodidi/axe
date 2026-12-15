/**
 * The server this window talks to, for PR 1 (profiles arrive in PR 2):
 * `AXE_SERVER` (default http://127.0.0.1:8790) and the bearer token from
 * `AXE_TOKEN` or the file at `AXE_TOKEN_FILE` (default ~/.config/axe/token
 * when it exists). Read in Main only.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { BridgeConfig } from "./client/client-bridge";

export const PROFILE_ID = "default";

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): BridgeConfig {
  const serverUrl = (env.AXE_SERVER || "http://127.0.0.1:8790").replace(/\/+$/, "");
  let bearerToken = env.AXE_TOKEN?.trim() || undefined;
  if (!bearerToken) {
    const file = env.AXE_TOKEN_FILE || join(homedir(), ".config", "axe", "token");
    if (existsSync(file)) bearerToken = readFileSync(file, "utf8").trim() || undefined;
  }
  return { serverUrl, bearerToken };
}
