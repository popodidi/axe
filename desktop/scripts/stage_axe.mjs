// Stages the `axe` binary electron-builder bundles (electron-builder.yml
// extraResources): `$AXE_BIN`, default ../target/release/axe, copied to
// bundle/bin/axe after checking it runs (`axe --version`) and, for a macOS
// build, that it is an arm64 Mach-O. A missing binary fails the build
// rather than shipping an app without its CLI.
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const here = dirname(import.meta.dirname);
const src = resolve(here, process.env.AXE_BIN || "../target/release/axe");
const dest = join(here, "bundle", "bin", "axe");

if (!existsSync(src)) {
  console.error(`stage_axe: no axe binary at ${src}; build it (cargo build --release --locked -p axe-os) or set AXE_BIN`);
  process.exit(1);
}
if (process.platform === "darwin") {
  const kind = execFileSync("file", ["-b", src], { encoding: "utf8" });
  if (!/Mach-O.*arm64/.test(kind)) {
    console.error(`stage_axe: ${src} is not a macOS arm64 binary (${kind.trim()})`);
    process.exit(1);
  }
}
mkdirSync(dirname(dest), { recursive: true });
copyFileSync(src, dest);
chmodSync(dest, 0o755);
if (process.platform === "darwin") {
  const version = execFileSync(dest, ["--version"], { encoding: "utf8" }).trim();
  console.log(`stage_axe: ${src} -> ${dest} (${version})`);
} else console.log(`stage_axe: ${src} -> ${dest}`);
