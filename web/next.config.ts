import type { NextConfig } from "next";
// @axe-os/ui (packages/ui) and the tokens it reads ship TypeScript and CSS Modules source.
// Opt-in local profiling build emits browser source maps without changing production builds.
const profileBuild = process.env.PROFILE_BUILD === "1";
const config: NextConfig = {
  output: "export",
  transpilePackages: ["@axe-os/tokens", "@axe-os/ui"],
  ...(profileBuild ? { productionBrowserSourceMaps: true } : {}),
};
export default config;
