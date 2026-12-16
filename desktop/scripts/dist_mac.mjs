// `npm -w desktop run dist:mac [-- electron-builder args]`: the macOS arm64
// .dmg and .zip (electron-builder.yml). Signed only when the caller turns
// identity discovery on (CSC_IDENTITY_AUTO_DISCOVERY=true with CSC_LINK,
// build-desktop.yml); otherwise the whole bundle is ad-hoc signed
// (`mac.identity` "-"), so its resources are sealed and
// `codesign --verify --deep --strict` passes. The identity is set here, not
// in the config: with discovery on, "-" would quietly win over a
// Developer ID. An ad-hoc signature uses no secret, so a pull request build
// signs too (CSC_FOR_PULL_REQUEST).
import { spawnSync } from "node:child_process";

const signed = process.env.CSC_IDENTITY_AUTO_DISCOVERY === "true";
const env = signed ? process.env : { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: "false", CSC_FOR_PULL_REQUEST: "true" };
const args = ["electron-builder", "--mac", "--arm64", "--config", "electron-builder.yml", ...(signed ? [] : ["-c.mac.identity=-"]), ...process.argv.slice(2)];
const r = spawnSync("npx", args, { stdio: "inherit", env });
process.exit(r.status ?? 1);
