/**
 * Runs engine/check.ts in the Hermes that React Native ships (engine/hermes.sh
 * builds it): node engine/run.mjs <hermes binary>. Bundled by the app's Metro
 * configuration for iOS and for Android, and compiled by its Hermes compiler.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const hermes = process.argv[2];
if (!hermes) throw new Error("usage: node engine/run.mjs <hermes binary>");

process.chdir(root);
const shipped = readFileSync("node_modules/react-native/sdks/.hermesv1version", "utf8").trim();
if (!readFileSync("engine/hermes.sh", "utf8").includes(`\nTAG=${shipped}\n`)) throw new Error(`React Native ships ${shipped}: update engine/hermes.sh`);
const Metro = require("metro");
const config = require("../metro.config.js");
const compiler = path.join(path.dirname(require.resolve("hermes-compiler/package.json")), process.platform === "darwin" ? "hermesc/osx-bin/hermesc" : "hermesc/linux64-bin/hermesc");
const out = mkdtempSync(path.join(tmpdir(), "axe-engine-"));
try {
  for (const platform of ["ios", "android"]) {
    const file = path.join(out, `${platform}.js`);
    await Metro.runBuild(
      // No React Native around it: only the shared code, on the bare engine.
      { ...config, watchFolders: [root, ...config.watchFolders], reporter: { update() {} }, serializer: { ...config.serializer, getModulesRunBeforeMainModule: () => [], getPolyfills: () => [], customSerializer: null } },
      { entry: "engine/check.ts", platform, dev: false, minify: true, out: file },
    );
    execFileSync(compiler, ["-w", "-emit-binary", "-O", "-out", `${file}.hbc`, file], { stdio: "inherit" });
    const said = execFileSync(hermes, ["-b", `${file}.hbc`], { encoding: "utf8", timeout: 60_000 });
    process.stdout.write(`${platform} (${statSync(file).size} bytes): ${said}`);
    if (!said.includes("ENGINE_OK")) process.exitCode = 1;
  }
} finally {
  rmSync(out, { recursive: true, force: true });
}
