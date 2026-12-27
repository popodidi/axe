/** What a local daemon (the server or the node) wrote to its logs since a start: why it stopped. */
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { join } from "node:path";

/** Where a daemon's two logs end now (bytes), so a failure reads only what
 * this start wrote: `node` its own log (the server's for the server). */
export type LogMarks = { node: number; launchd: number };

const size = (f: string) => {
  try {
    return statSync(f).size;
  } catch {
    return 0;
  }
};

/** The lines of `file` from byte `from` (at most its last 64 KiB). */
export function linesFrom(file: string, from = 0): string[] {
  const end = size(file);
  const start = Math.max(from > end ? 0 : from, end - 64 * 1024);
  if (end <= start) return [];
  const buf = Buffer.alloc(end - start);
  const fd = openSync(file, "r");
  try {
    readSync(fd, buf, 0, buf.length, start);
  } finally {
    closeSync(fd);
  }
  return buf.toString("utf8").split("\n").map((l) => l.trim()).filter(Boolean);
}

/** What to show in the file manager for the log of the server or node in
 * `dir`: its own log, else what it printed before that opened, so the folder
 * that opens is `log`; `dir` itself when nothing was written. */
export function logPlace(dir: string, own: "node" | "server"): string {
  return [`${own}.log`, "launchd.log"].map((f) => join(dir, "log", f)).find((f) => existsSync(f)) ?? dir;
}

export function logMarks(dir: string, own: "node" | "server" = "node"): LogMarks {
  return { node: size(join(dir, "log", `${own}.log`)), launchd: size(join(dir, "log", "launchd.log")) };
}

/** Why the node (or the server, `own`) in `dir` stopped, from what it wrote since `since`: the
 * last error in its own log (`axe node: stopped: <cause>`, a panic), else
 * the last error it printed before its log opened (`Error: <cause>` in
 * launchd.log, its stderr), else stderr's last line. */
export function lastError(dir: string, since?: LogMarks, own: "node" | "server" = "node"): string | undefined {
  const logged = linesFrom(join(dir, "log", `${own}.log`), since?.node)
    .map((l) => / ERROR [^ ]+: (.*)$/.exec(l)?.[1])
    .filter((m): m is string => !!m);
  const said = logged.at(-1);
  if (said) return said.replace(/^axe node: stopped: /, "");
  const printed = linesFrom(join(dir, "log", "launchd.log"), since?.launchd);
  const at = printed.findLastIndex((l) => l.startsWith("Error: ") || l.startsWith("axe: "));
  if (at < 0) return printed.at(-1);
  // anyhow's report: `Error: <context>`, then `Caused by:` and the cause.
  const cause = printed[at + 1] === "Caused by:" ? printed[at + 2] : undefined;
  return `${printed[at].replace(/^Error: /, "")}${cause ? `: ${cause.replace(/^\d+: /, "")}` : ""}`;
}
