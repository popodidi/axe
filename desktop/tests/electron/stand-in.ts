import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LocalAxe } from "./axe-server";

/**
 * A signed-in runtime `claude-1` whose CLI writes the log a test gives it:
 * `pick` (shell) sets `$f` to a file, followed until `$f.end` is there, or exits.
 */
export function standIn(axe: LocalAxe, pick: string) {
  const home = join(axe.dir, "home");
  const login = join(axe.dir, "runtimes", "claude-1");
  const config = join(home, ".config", "axe");
  for (const d of [join(login, "home"), config, join(axe.dir, "ws")]) mkdirSync(d, { recursive: true });
  const cli = join(axe.dir, "claude");
  writeFileSync(
    cli,
    `#!/bin/sh
${pick}
tail -n +1 -f "$f" & t=$!
while [ ! -e "$f.end" ]; do sleep 0.2; done
sleep 1.5; kill $t; exit 0
`,
    { mode: 0o755 },
  );
  writeFileSync(join(login, "runtime.toml"), `harness = "claude-code"\nagent = "claude"\nlogin_dir = "${join(login, "home")}"\nprobe = []\n`);
  writeFileSync(join(login, "state.json"), JSON.stringify({ state: "ok" }));
  writeFileSync(
    join(config, "config.toml"),
    `workspace_root = "${join(axe.dir, "ws")}"
log_dir = "${join(axe.dir, "logs")}"
poll_seconds = 1

[runtimes]
dir = "${join(axe.dir, "runtimes")}"

[agents.claude]
cmd = ["${cli}", "-p", "--session-id", "{session_id}", "{prompt}"]
resume_cmd = ["${cli}", "-p", "--resume", "{session_id}", "{prompt}"]
session = "preset"
harness = "claude-code"
`,
  );
}
