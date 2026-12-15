import type { NextConfig } from "next";
// @axe-os/ui (packages/ui) ships TypeScript and CSS Modules source.
const config: NextConfig = { output: "export", transpilePackages: ["@axe-os/ui"] };
export default config;
