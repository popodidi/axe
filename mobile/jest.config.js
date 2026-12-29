const preset = require("jest-expo/jest-preset");

module.exports = {
  ...preset,
  testMatch: ["<rootDir>/src/**/*.test.{ts,tsx}"],
  moduleNameMapper: { ...preset.moduleNameMapper, "^@axe-os/(api-types|client-core|data-hub)$": "<rootDir>/../packages/$1/src/index.ts" },
  // Shipped as ES modules only.
  transformIgnorePatterns: preset.transformIgnorePatterns.map((p) => p.replace("(?!", "(?!marked/|")),
};
