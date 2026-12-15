/**
 * The stable active pointers (axe-desktop-app.md §3.5):
 * `<userData>/active/server.toml` when the active profile has a local
 * server, `active/node.toml` when it has a local node; each names the
 * profile and its allocated directory, and is removed otherwise. They hold
 * no keys. Written atomically (temp file, rename), mode 0600.
 */
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Pointers } from "./parts";
import { serverUrlOf } from "./profile-store";

const str = (v: string) => JSON.stringify(v); // a TOML basic string

function put(file: string, body: string | null) {
  if (body === null) return rmSync(file, { force: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, body, { mode: 0o600 });
  renameSync(tmp, file);
}

export function filePointers(dir: string): Pointers {
  return (p) => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    put(
      join(dir, "server.toml"),
      p?.server.mode === "local" ? `profile = ${str(p.id)}\ndir = ${str(p.server.dir)}\nlisten = ${str(p.server.listen)}\n` : null,
    );
    put(join(dir, "node.toml"), p?.node.enabled ? `profile = ${str(p.id)}\ndir = ${str(p.node.dir)}\nserver = ${str(serverUrlOf(p))}\n` : null);
  };
}
