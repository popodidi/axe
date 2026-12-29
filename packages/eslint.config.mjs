// The packages with no lint of their own (api-types, client-core, data-hub,
// sealed-form, tokens): no timer reads the API, and the code every client
// shares uses no platform. packages/ui has its own.
import tseslint from "typescript-eslint";
import { apiTimers } from "./ui/lint/no-api-timer.mjs";
import { platformFree } from "./ui/lint/platform-free.mjs";

export default [
  { ignores: ["**/node_modules/**", "**/ui/**"] },
  { files: ["**/*.ts"], languageOptions: { parser: tseslint.parser } },
  apiTimers,
  platformFree,
];
