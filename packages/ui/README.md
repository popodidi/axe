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
| `@axe-os/ui/testing` | Model-based testing helpers for fast-check: seeded runs, fault classes, behavioral coverage reports |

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

Model-based tests (`*.mbt.test.ts`) read `AXE_MBT_CASES` (generated
sequences, default 100), `AXE_MBT_SEED` (replay a run; the seed is always
printed), `AXE_MBT_PATH` (replay one shrunk failure) and `AXE_MBT_REPORT`
(a directory for the coverage report, `<model>.json` and `<model>.md`). A
failure prints its replay command, for example:

```sh
AXE_MBT_SEED=123 AXE_MBT_CASES=500 npm -w @axe-os/ui test
```
