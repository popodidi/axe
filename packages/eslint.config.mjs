// The packages with no lint of their own (data-hub, api-types, sealed-form):
// only the shared rule that no timer reads the API. packages/ui has its own.
import tseslint from "typescript-eslint";
import { apiTimers } from "./ui/lint/no-api-timer.mjs";

export default [
  { ignores: ["**/node_modules/**", "**/ui/**"] },
  { files: ["**/*.ts"], languageOptions: { parser: tseslint.parser } },
  apiTimers,
];
