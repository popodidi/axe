/**
 * One temp folder per test run, for Vitest and the Electron suite. The
 * runner's config calls `enterTempRoot()`: `tmpdir()` is then a folder of this
 * run, also in its workers, and it is removed when the runner exits, whether
 * tests passed or not. So a test may `mkdtemp` and leave the folder. What must
 * outlive the run (traces, screenshots) goes to the runner's output folder.
 *
 * A killed runner cannot clean up: the next run removes the folder, but only
 * when its `owner.json` proves that its runner ran here and is gone.
 */
import { lstatSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";

const PREFIX = "axe-desktop-tests-";
const OWNER = "owner.json";
/** Set for the workers, which load the config again. */
const ENV = "AXE_DESKTOP_TEST_ROOT";

/** Where a process id means something: this machine and, on Linux, this container. */
function pidScope() {
  let namespace = "";
  try {
    namespace = readlinkSync("/proc/self/ns/pid");
  } catch {
    // Not Linux.
  }
  return `${hostname()} ${namespace}`;
}

function isGone(pid: unknown) {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ESRCH";
  }
}

function remove(root: string) {
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    // Still in use or not ours: a later run tries again.
  }
}

/** Removes the folders in `base` whose runner is proven gone. */
export function sweepTempRoots(base: string) {
  for (const name of readdirSync(base)) {
    if (!name.startsWith(PREFIX)) continue;
    const root = join(base, name);
    try {
      if (!lstatSync(root).isDirectory()) continue;
      const owner = JSON.parse(readFileSync(join(root, OWNER), "utf8")) as { pid?: unknown; scope?: unknown } | null;
      if (owner?.scope === pidScope() && isGone(owner.pid)) remove(root);
    } catch {
      // No readable owner: no proof.
    }
  }
}

export function makeTempRoot(base: string, pid = process.pid) {
  const root = mkdtempSync(join(base, PREFIX));
  writeFileSync(join(root, OWNER), JSON.stringify({ pid, scope: pidScope() }));
  return root;
}

export function enterTempRoot() {
  if (process.env[ENV]) return;
  const base = tmpdir();
  sweepTempRoots(base);
  const root = makeTempRoot(base);
  process.env[ENV] = root;
  // What `tmpdir()` reads: TMPDIR, or TEMP on Windows.
  process.env.TMPDIR = process.env.TEMP = root;
  process.on("exit", () => remove(root));
}
