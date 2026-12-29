const preset = require("jest-expo/jest-preset");

module.exports = {
  ...preset,
  // The first test also loads React Native, which takes a while with a cold cache.
  testTimeout: 60_000,
  testMatch: ["<rootDir>/src/**/*.test.{ts,tsx}"],
  moduleNameMapper: { ...preset.moduleNameMapper, "^@axe-os/(api-types|client-core|data-hub|tokens)$": "<rootDir>/../packages/$1/src/index.ts" },
  // Shipped as ES modules only.
  transformIgnorePatterns: preset.transformIgnorePatterns.map((p) => p.replace("(?!", "(?!marked/|")),
};
