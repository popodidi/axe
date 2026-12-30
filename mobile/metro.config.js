const path = require("node:path");
const { getDefaultConfig } = require("expo/metro-config");

const packages = path.join(__dirname, "../packages");
const config = getDefaultConfig(__dirname);
// The shared packages are read from source. This app has its own install, so
// they are named here and in tsconfig.json, not in package.json.
config.watchFolders = [packages];
config.resolver.nodeModulesPaths = [path.join(__dirname, "node_modules")];
config.resolver.extraNodeModules = Object.fromEntries([
  ...["api-types", "client-core", "data-hub", "tokens"].map((name) => [`@axe-os/${name}`, path.join(packages, name)]),
  ["@axe/sealed-form", path.join(packages, "sealed-form")],
]);

module.exports = config;
