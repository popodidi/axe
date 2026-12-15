# @axe-os/ui

The shared UI package of the axe UIs: the portal (`web/`) uses it as a local
npm workspace (`"@axe-os/ui": "*"`); other apps can pin it as a git
dependency on a commit (`github:popodidi/axe#<commit>&path:/packages/ui`
with pnpm). It ships source (TypeScript, CSS Modules), so a Next.js app lists
it in `transpilePackages`.

| Export | What |
|---|---|
| `@axe-os/ui` | React primitives on [Base UI](https://base-ui.com) (headless) styled with CSS Modules and the Quiet tokens: `Button` (incl. `danger`, `busy`), `Input`/`Search`/`Select`/`Filter`, `Tabs`, `Table`, `Tag`/`StatusPill`/`LabelChips`/`OneLine`, `Panel`, `CopyButton`, `EmptyState`/`Skeleton`/`Alert`/`Spinner`, `Dialog`, `AlertDialog`, `Popover`/`AnchoredPopover`, `Tooltip`, `ActionMenu`, `ToastProvider`/`useToast`, `InlineEdit`, `useOptimisticAction` |
| `@axe-os/ui/styles/*` | `brand-tokens.css`, `accent-tokens.css`, `app-tokens.css` (import all three once) and `breakpoints.module.css` (`@value` media queries) |
| `@axe-os/ui/lint` | `quietStylelint()`: the shared stylelint config (no literal colors, px only from tokens) with the `axe/no-off-token-px` rule |
| `@axe-os/ui/testing` | Model-based testing helpers for fast-check: seeded runs with replayable shrunk sequences, fault classes, behavioral coverage reports |

## Layers and motion

Layers stack `--z-sticky` < `--z-popover` (menus, selects, popovers,
tooltips) < `--z-dialog` < `--z-toast`, so a toast stays readable over a
dialog. Dialogs, popovers and menus mark themselves open
(`data-axe-layer`): an app-level keyboard handler checks `layerOpen()` and
steps aside, so Esc closes only the topmost layer. Every transition reads
the duration and distance tokens, which `prefers-reduced-motion: reduce`
zeroes.

## Checks

From the repository root (`npm run lint`, `npm run typecheck`, `npm test`
run every workspace); here: `npm -w @axe-os/ui run lint|typecheck|test`.

Every primitive has a model-based test (plan: axe-mbt): a reference model
of its documented contract runs against the real component over seeded,
generated sequences of user actions and dependency outcomes (a write that
succeeds, fails or times out; a clipboard that refuses), checking the
component after every step and shrinking any failure to a minimal sequence.

| Suite | What it covers |
|---|---|
| `src/**/*.mbt.test.tsx` (Vitest, jsdom) | Every primitive's states and branches: Select/Filter, Button and the display primitives, CopyButton, Tabs, InlineEdit, Dialog, AlertDialog, Popover, Tooltip, AnchoredPopover, ActionMenu, Toast, `useOptimisticAction` (hook and reducer) |
| `tests/overlays.mbt.spec.ts` (Playwright, `npm -w @axe-os/ui run test:browser`) | What needs a real browser, on a Vite-served lab page (`tests/lab`): layer order at each layer's center (toast > dialog > popover > sticky, popovers and menus inside a dialog above it), focus trap and return, collision flip, no sideways scroll, opaque overlays, reduced motion, the phone dialog dock, stable widths, toast hover pause and assertive errors |

Model-based tests read `AXE_MBT_CASES` (generated sequences; default 100
for Vitest, 20 for the browser suite), `AXE_MBT_SEED` (replay or explore;
without it a suite runs its pinned seed, so a plain run is deterministic;
the seed is always printed), `AXE_MBT_PATH` with `AXE_MBT_REPLAY` (replay one
shrunk failure: the run's path and the commands' own) and `AXE_MBT_REPORT`
(a directory for each model's coverage report, `<model>.json` and
`<model>.md`: states, transitions, guards, invariants, faults, sequences and
depth, and a sequence fingerprint that a replay of the same seed repeats). A
failure prints its replay command, for example:

```sh
AXE_MBT_SEED=123 AXE_MBT_CASES=500 AXE_MBT_PATH=41:3 AXE_MBT_REPLAY=CAB:q npm -w @axe-os/ui test
```

`@axe-os/ui/testing` holds the helpers (`mbtConfig`, `mbtCommands`,
`runMbt`, `Coverage`, fault classes); apps bring their own models and
drivers (the portal: `web/tests/portal.mbt.spec.ts`).
