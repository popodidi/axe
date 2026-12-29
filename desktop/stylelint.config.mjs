// Design-system enforcement: colors and lengths come from tokens (the shared
// rules live in @axe-os/ui/lint). The desktop token file is the one place
// literal values live; the container breakpoint is a CSS Modules @value.
import { quietStylelint } from "@axe-os/ui/lint";
export default quietStylelint({
  ignoreFiles: ["out/**", "dist/**", "test-results/**", "playwright-report/**", "src/renderer/styles/{desktop,chat}-tokens.css"],
  breakpointFiles: ["renderer/styles/breakpoints.module.css"],
});
