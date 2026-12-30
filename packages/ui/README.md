# @axe-os/ui

The shared UI package of the axe UIs: the portal (`web/`) uses it as a local
npm workspace (`"@axe-os/ui": "*"`); other apps can pin it as a git
dependency on a commit (`github:popodidi/axe#<commit>&path:/packages/ui`
with pnpm). It ships source (TypeScript, CSS Modules), so a Next.js app lists
it in `transpilePackages`.

| Export | What |
|---|---|
| `@axe-os/ui` | React primitives on [Base UI](https://base-ui.com) (headless) styled with CSS Modules and the Quiet tokens: `Button` (incl. `danger`, `busy`), `Input`/`Search`/`InputBox`/`Select`/`Filter`, `Tabs`, `Table`, `Tag`/`StatusPill`/`LabelChips`/`OneLine`, `Panel`, `CopyButton`, `EmptyState`/`Skeleton`/`Alert`/`Spinner`, `Dialog`, `AlertDialog`, `Popover`/`AnchoredPopover`, `Tooltip`, `ActionMenu`, `ToastProvider`/`useToast`, `InlineEdit`, `useOptimisticAction` |
| `@axe-os/ui` `Markdown` | The one Markdown renderer of the portal and Axe Desktop (`src/markdown/`): GFM, sanitized, callouts, KaTeX math and Mermaid (both loaded on first use), highlighting; an app passes its links, images, code block, remark plugins and sanitizer allowances as props |
| `@axe-os/ui` `HtmlDoc`, `HtmlFrame` | A stored HTML file as its rendered page, in the portal and Axe Desktop: cleaned markup in a sandboxed frame, Rendered or Source, its contents; an app passes how links open and where it serves the frame (`@axe-os/ui/html-frame`: the cleaning, the CSP and the served page, without React) |
| `@axe-os/ui/styles/*` | `brand-tokens.css`, `accent-tokens.css`, `app-tokens.css` (import all three once; `app-tokens.css` brings `base.css` and `role-tokens.css`) and `breakpoints.module.css` (`@value` media queries) |
| `@axe-os/ui` `IconShapes` | The shapes of a shared icon (`@axe-os/tokens`) inside the caller's `<svg>` |
| `@axe-os/ui/lint` | `quietStylelint()`: the shared stylelint config (no literal colors, px only from tokens) with the `axe/no-off-token-px` rule |
| `@axe-os/ui/testing` | Model-based testing helpers for fast-check: seeded runs with replayable shrunk sequences, fault classes, behavioral coverage reports, and the transport mocks an app's rendered UI runs against (HTTP, SSE, WebSocket, a virtual clock) |

`brand-tokens.css`, `accent-tokens.css` and `role-tokens.css` are generated
from `packages/tokens/src/source.ts`: edit that, then run
`npm -w @axe-os/tokens run generate`.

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

A primitive whose behaviour depends on the order of steps has a model-based
test: a reference model of its documented contract runs against the real
component over seeded, generated sequences of user actions and dependency
outcomes (a write that succeeds, fails or times out), checking the component
after every step and shrinking any failure to a minimal sequence. The simple
ones have plain tests of what a user can notice.

| Suite | What it covers |
|---|---|
| `src/markdown/markdown.test.tsx` (Vitest, jsdom), `tests/markdown.spec.ts` (Playwright, `tests/lab/markdown.html`) | The shared Markdown: math, callouts, sanitizing and each app hook; Mermaid drawn as an SVG in both themes, its whole parse error, the redraw on a theme switch |
| `src/**/*.mbt.test.tsx` (Vitest, jsdom) | The models: Select/Filter, InlineEdit, Dialog, AlertDialog, ActionMenu, `useOptimisticAction` (hook and reducer) |
| `src/components/*.test.tsx` (Vitest, jsdom) | Plain tests: Button, the display primitives, CopyButton, Tabs, Popover, Tooltip, AnchoredPopover, Toast, the ref chips; delays run on a fake clock (`useFakeClock`, `pass` in `src/test/dom.tsx`) |
| `src/testing/transport.test.ts`, `tests/transport.spec.ts` (Playwright) | The transport mocks themselves: each HTTP fault as `fetch` sees it, replies on the page's paused clock, stale replies, SSE and WebSocket events, garbage, reordering, drops, reconnects and refusals |
| `tests/overlays.mbt.spec.ts` (Playwright, `npm -w @axe-os/ui run test:browser`) | What needs a real browser, on a Vite-served lab page (`tests/lab`): layer order at each layer's center (toast > dialog > popover > sticky, popovers and menus inside a dialog above it), focus trap and return, collision flip, no sideways scroll, opaque overlays, reduced motion, the phone dialog dock, stable widths, toast hover pause and assertive errors |

Model-based tests read `AXE_MBT_CASES` (generated sequences; default 100
for Vitest, 20 for the browser suite), `AXE_MBT_SEED` (replay or explore;
without it a suite runs its pinned seed, so a plain run is deterministic;
with it the pinned seed runs too, after the given one and into the same
coverage, so rare branches the pinned seed reaches count on every run
(`mbtSeeds`); the seed is always printed), `AXE_MBT_PATH` with `AXE_MBT_REPLAY` (replay one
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
drivers (the portal: `web/tests/portal.mbt.spec.ts` and the full-layer
reference slice `web/tests/telegram.mbt.spec.ts`).

### Transport mocks

A rendered app under model-based test is real down to its API client and
timers; the mocks sit at the transport (`src/testing/transport.ts`), with
the app's server model in their handlers:

| Mock | What it does |
|---|---|
| `HttpMock` | Serves routed requests (`install(page, pattern)`) from `on(method, path, handler)`; each request gets a planned fault (`plan`: `HTTP_FAULTS`, i.e. 2xx, 400/403/404/409/422, 500/502/503, malformed, network failure, timeout) and a latency in virtual ms. Handlers run on arrival, so a held reply carries the state of its time; `advance`, `releaseAll("reverse")` and `abortHung` release replies late, out of order or as failed connections |
| `Scheduler` | One virtual clock for the page's timers (Playwright `page.clock`, installed and paused) and the held replies: `advance(ms)` fires both in time order (a timer first on a tie) and settles the page after each reply |
| `EventStreamMock` | A real SSE endpoint the page's stream is routed to: `send`, `deliver(fault, events)` with `STREAM_FAULTS` (delivered, dropped, malformed, out of order, disconnect, unavailable), `down`/`up` (503 while down) |
| `WebSocketMock` | The same for WebSockets over `page.routeWebSocket`, with `onMessage` answers; a drop closes with 1012, a connection while down is refused with 1013 |
| `interleave`, `interleaveArb` | Event interleavings across sources that keep each source's order |

With the clock paused, the page's own motion and toast timers also wait
for `advance`; Base UI's frame wait is skipped with its
`BASE_UI_ANIMATIONS_DISABLED` switch (motion keeps its real-clock suite,
`tests/overlays.mbt.spec.ts`).
