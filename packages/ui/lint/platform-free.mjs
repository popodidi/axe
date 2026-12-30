// The packages every client shares (Desktop, web, a phone app) run on no
// particular platform: they import no Electron, Next, React Native or Node
// module and read no browser or Node global. What needs one is passed in by
// the client (like the data hub's transport and clock).
//
// Both lists say what is allowed, so a new platform needs no new entry.

/** The packages these may import; besides them, only their own files. */
const packages = ["@axe-os/api-types", "@axe-os/client-core", "@axe-os/data-hub", "@axe-os/tokens", "@axe/sealed-form"];

/** Globals beyond the language's own that every client's engine has. */
const globals = { AbortController: "readonly", AbortSignal: "readonly", clearTimeout: "readonly", setTimeout: "readonly" };

const message =
  "A shared package runs in every client: import only its own files (no `..`) or " +
  `${packages.join(", ")}, and have the client pass in what its platform provides.`;

const elsewhere = `^(?!\\./(?!.*\\.\\.)|(${packages.join("|")})$)`;
const elsewhereLiteral = `Literal[value=/${elsewhere.replaceAll("/", "\\/")}/]`;

/** The ESLint config block for the shared packages' shipped code. */
export const platformFree = {
  files: ["**/client-core/src/**/*.ts", "**/data-hub/src/**/*.ts", "**/tokens/src/**/*.ts"],
  ignores: ["**/*.test.ts"],
  // No comment in a file switches this off.
  linterOptions: { noInlineConfig: true },
  languageOptions: {
    ecmaVersion: "latest",
    // `globalThis` would reach every other global unseen.
    globals: { ...globals, globalThis: "off" },
    // No DOM types either.
    parserOptions: { lib: ["esnext"] },
  },
  rules: {
    "no-undef": "error",
    "no-restricted-imports": ["error", { patterns: [{ regex: elsewhere, message }] }],
    "no-restricted-syntax": [
      "error",
      { selector: `:matches(ImportExpression, TSImportType, TSExternalModuleReference) ${elsewhereLiteral}`, message },
      { selector: "ImportExpression[source.type!='Literal']", message },
      { selector: "MetaProperty", message },
    ],
  },
};
