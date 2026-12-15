/**
 * "Copy shell env" (axe-desktop-app.md §3.4): the exports that point a
 * terminal's `axe` at one profile instead of the user's own
 * `~/.config/axe` (a manual CLI keeps its setup):
 *
 * - `AXE_SERVER`: the profile's server URL;
 * - `AXE_CONFIG`: the config in the profile's own directory (the local
 *   server's, else the local node's, else `<profile>/shell/config.toml`);
 * - `AXE_TOKEN_FILE`: the profile's API key, written on this request to
 *   `<profile>/shell/token` (mode 0600, folder 0700): the key itself never
 *   reaches the clipboard or the renderer. Without a stored key the line
 *   is left out.
 */
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { serverUrlOf, type Profile } from "../profile/profile-store";

const sq = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

export type ShellEnv = { vars: Record<string, string>; text: string };

/** `root` is where profile directories live (`<root>/<id>/…`). */
export function shellEnv(p: Profile, key: string | undefined, root: string): ShellEnv {
  const shell = join(root, p.id, "shell");
  const vars: Record<string, string> = { AXE_SERVER: serverUrlOf(p) };
  vars.AXE_CONFIG = p.server.mode === "local" ? join(p.server.dir, "config.toml") : p.node.enabled ? join(p.node.dir, "config.toml") : join(shell, "config.toml");
  if (key) {
    mkdirSync(shell, { recursive: true, mode: 0o700 });
    chmodSync(shell, 0o700);
    const file = join(shell, "token");
    writeFileSync(file, key + "\n", { mode: 0o600 });
    chmodSync(file, 0o600);
    vars.AXE_TOKEN_FILE = file;
  }
  const text = [`# axe: ${p.name}`, ...Object.entries(vars).map(([k, v]) => `export ${k}=${sq(v)}`)].join("\n") + "\n";
  return { vars, text };
}
