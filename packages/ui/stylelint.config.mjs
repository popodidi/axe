// The package lints itself with the config it ships (lint/index.mjs). The
// token files are the one place literal colors and lengths live.
import { quietStylelint } from "./lint/index.mjs";
export default quietStylelint({
  ignoreFiles: [
    "src/styles/brand-tokens.css",
    "src/styles/accent-tokens.css",
    "test-results/**",
  ],
});
