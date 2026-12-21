// `npm -w desktop run dist:mac [-- [--edge] electron-builder args]`: the
// macOS arm64 .dmg and .zip of Axe (electron-builder.yml) or, with
// `--edge`, of Axe Edge (electron-builder.edge.yml); the build info says
// which (`axeBuild.app`, src/main/app-identity.ts). Signed only when the
// caller turns identity discovery on (CSC_IDENTITY_AUTO_DISCOVERY=true with
// CSC_LINK, build-desktop.yml); otherwise the whole bundle is ad-hoc signed
// (`mac.identity` "-"), so its resources are sealed and
// `codesign --verify --deep --strict` passes. The identity is set here, not
// in the config: with discovery on, "-" would quietly win over a
// Developer ID. An ad-hoc signature uses no secret, so a pull request build
// signs too (CSC_FOR_PULL_REQUEST).
import { spawnSync } from "node:child_process";

const rest = process.argv.slice(2);
const edge = rest.includes("--edge");
const signed = process.env.CSC_IDENTITY_AUTO_DISCOVERY === "true";
const env = signed ? process.env : { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: "false", CSC_FOR_PULL_REQUEST: "true" };
const args = [
  "electron-builder",
  "--mac",
  "--arm64",
  "--config",
  edge ? "electron-builder.edge.yml" : "electron-builder.yml",
  `-c.extraMetadata.axeBuild.app=${edge ? "edge" : "stable"}`,
  ...(signed ? [] : ["-c.mac.identity=-"]),
  ...rest.filter((a) => a !== "--edge"),
];
const r = spawnSync("npx", args, { stdio: "inherit", env });
process.exit(r.status ?? 1);
