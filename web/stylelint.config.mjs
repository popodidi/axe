// Design-system enforcement: colors and lengths come from tokens. The shared
// rules and the token files live in @axe-os/ui (packages/ui/lint,
// packages/ui/src/styles); this app adds only its build output.
import { quietStylelint } from "@axe-os/ui/lint";
export default quietStylelint({
  ignoreFiles: [
    "out/**",
    ".next/**",
    ".playwright/**",
    "test-results/**",
    "playwright-report/**",
  ],
});
