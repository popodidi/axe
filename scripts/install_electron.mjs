#!/usr/bin/env node
// Fetches the Electron binary before a job launches Electron, with a time
// limit and retries. The `electron` package downloads it lazily on first use
// through a synchronous child with no timeout, so a stalled download froze a
// gate job silently until its job timeout.
//
// Usage: node scripts/install_electron.mjs   (from the repo root, after npm ci)
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const ATTEMPTS = 3;
const TIMEOUT_MS = 5 * 60_000;
const require = createRequire(resolve("desktop/package.json"));
const installer = require.resolve("electron/install.js");

for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
  // The installer itself downloads (no grandchild), so the timeout stops it.
  const r = spawnSync(process.execPath, [installer], { stdio: "inherit", timeout: TIMEOUT_MS, killSignal: "SIGKILL" });
  if (r.status === 0) {
    // Now resolves without downloading.
    console.log(`electron binary: ${require("electron")}`);
    process.exit(0);
  }
  const why = r.error?.code === "ETIMEDOUT" ? `timed out after ${TIMEOUT_MS / 1000}s` : `exit ${r.status ?? r.signal}`;
  console.error(`electron download attempt ${attempt}/${ATTEMPTS} failed (${why})`);
}
process.exit(1);
