/**
 * What a packaged build says about itself, stamped into its `package.json`
 * by the release workflows (.github/workflows/build-desktop.yml:
 * electron-builder `extraMetadata.axeBuild`): the axe database schema its
 * bundled `axe` ships, whether it is Developer ID signed, its commit. A
 * development build has none of it.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { UpdateMode } from "../../shared/updates";

export type BuildInfo = { schema: number | null; signed: boolean; commit: string | null };

export function readBuildInfo(appPath: string): BuildInfo {
  try {
    const file = join(appPath, "package.json");
    const b = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { axeBuild?: Record<string, unknown> }).axeBuild : undefined;
    const schema = Number(b?.schema);
    return {
      schema: Number.isSafeInteger(schema) && schema > 0 ? schema : null,
      signed: b?.signed === true || b?.signed === "true",
      commit: typeof b?.commit === "string" && b.commit ? b.commit : null,
    };
  } catch {
    return { schema: null, signed: false, commit: null };
  }
}

/**
 * How this build updates: a packaged macOS build checks (signed when its
 * build says so); a development build does not, unless a test points it at
 * a feed (`feedOverride`), and then it only prompts.
 */
export function updateMode(o: { packaged: boolean; platform: string; signed: boolean; feedOverride: boolean }): UpdateMode {
  if (o.feedOverride) return "unsigned";
  if (!o.packaged || o.platform !== "darwin") return "off";
  return o.signed ? "signed" : "unsigned";
}
