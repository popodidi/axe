const preset = require("jest-expo/jest-preset");

module.exports = {
  ...preset,
  setupFiles: [...(preset.setupFiles ?? []), "<rootDir>/src/test/setup.tsx"],
  // The first test also loads React Native, which takes a while with a cold cache.
  testTimeout: 60_000,
  testMatch: ["<rootDir>/src/**/*.test.{ts,tsx}"],
  // The shared packages sit outside this folder and need its helpers too.
  modulePaths: ["<rootDir>/node_modules"],
  moduleNameMapper: {
    "^@axe-os/(api-types|client-core|data-hub|tokens)$": "<rootDir>/../packages/$1/src/index.ts",
    "^@axe/sealed-form$": "<rootDir>/../packages/sealed-form/sealed.js",
    "^@axe-os/client-core/([a-z-]+)$": "<rootDir>/../packages/client-core/src/$1.ts",
    // After ours: it makes a pattern of its own from the paths in tsconfig.json, which finds no file.
    ...preset.moduleNameMapper,
  },
  // Shipped as ES modules only.
  transformIgnorePatterns: preset.transformIgnorePatterns.map((p) => p.replace("(?!", "(?!@noble/|marked/|")),
};
