# axe web dashboard

Next.js / TypeScript dashboard for an axe server: Tasks, Routines,
Services, Tunnels (only with tunnels on), Bots, Goals, Store, Stats (Delivery, Cost, Attention and Node
tabs) and Settings (get-started checklist, Runtimes, Owner) views; on a phone
the views are one menu
over the server's GET API. All data stays in the server and the browser keeps
no token; its only writes are the Runtimes section's actions, New bot, a bot's
Settings tab (basics and Telegram channel) and Settings → Owner, sent as the
server's portal writes (`portal_write` in `crates/axe-server/src/server.rs`). The
Store view and store previews read private blobs and docs through a
read-session cookie the owner unlocks with the token (same origin only, so
the embedded dashboard).
Design intent: [docs/design/dashboard.md](../docs/design/dashboard.md).

## Development and checks

Node 24. The portal is one workspace of the repository's root npm
workspace, beside the shared UI package `@axe-os/ui`
([packages/ui](../packages/ui/README.md): Quiet tokens, primitives, the style
lint and MBT helpers); one `package-lock.json` at the root. The CI commands
(`.github/workflows/ci.yml`, `web` job), from the repository root:

```sh
npm ci && npm run lint && npm run typecheck && npm test && npm -w web run build
cd web && npx playwright install chromium && npm run test:browser -- --workers=1
```

`npm run dev` (in `web/`) for development. Browser tests run the production build
through `npm start` (`server.mjs`) against read-only API fixtures in
`tests/`; set `PLAYWRIGHT_PORT` when the default port is taken. Public
screenshots use synthetic fixtures only.

## Embedded in the server

`npm -w web run build` writes a static export to `web/out`. Building the crate after
it embeds it (`crates/axe-server/src/web.rs`) and `axe server` serves it at
`/`; a build without `web/out` answers `/` with "axe portal not built". A
binary built before `web/out` existed does not re-embed on its own: touch
`crates/axe-server/src/web.rs` (or `cargo clean -p axe-server`) first.

```sh
npm ci && npm -w web run build
cargo build --release
```

The embedded page reads the server that serves it. A standalone build points
at a server with `?server=`, and that server must list the page's origin in
`[server] cors_origins`.

## API types

`lib/api.ts` is generated from the Rust API types (cargo feature `ts`);
`lib/api-contract.ts` checks at typecheck time that each generated type still
has the shape the dashboard reads. CI fails when `lib/api.ts` is stale;
regenerate it from the repository root with
`AXE_BLESS=1 cargo test -p axe-os --features ts --test ts_bindings`.

## Where things are

| What | Where |
|---|---|
| Page shell, URL state (view paths, `tab`, filters, pane scroll), keyboard shortcuts, live refresh | `app/dashboard.tsx`, `lib/route.ts`, `lib/use-pane-scroll.ts`, `lib/layout.ts` |
| Task list and detail model, copyable commands | `lib/model.ts` (`lib/model.test.ts` pins the command strings) |
| Views | `components/dashboard/` (`routines`, `services`, `bots`, `goals`, `stats`, `cost`) |
| List/detail grammar: side pane header, state badge, field grid, sections, list empty state | `components/dashboard/side-pane.tsx` |
| Services page model (state, uptime, per node) | `lib/services.ts` |
| Settings → Runtimes: state, last error and the /runtimes actions (Add, Install, Log in through a sealed form or device link, Check, Retry, Remove) | `components/dashboard/runtimes.tsx`, `lib/runtimes.ts` |
| Get started checklist (Settings), the first-onboarding hint to Settings and the setup prompts where something is missing | `components/dashboard/start-panel.tsx`, `settings.tsx`, `lib/setup.ts` |
| New bot, a bot's Settings tab (basics, Telegram card with pairing link and QR), list badge, Settings → Owner | `components/dashboard/new-bot.tsx`, `bot-settings.tsx`, `settings.tsx`, `lib/channels.ts`, `lib/portal-write.ts`, `components/ui/qr-code.tsx` |
| Run page: trace with event times, conversation replay and the details rail | `components/dashboard/run-log.tsx`, `lib/run-log.ts`, `lib/transcript/` (one parser per harness; `index.ts` picks by the run's harness), `lib/run-meta.ts` |
| Stats › Node tab: ranges, run kinds, time-series chart | `lib/node.ts`, `components/dashboard/node.tsx`, `node-chart.tsx` |
| Stats, bot stats, cost and goal calculations | `lib/stats.ts`, `lib/bot-stats.ts`, `lib/cost.ts`, `lib/goals.ts` |
| Store view, store previews and the read session | `components/dashboard/store.tsx`, `store-viewer.tsx`, `lib/store.ts` |
| A doc's full page (`/d/<path>`): metadata and contents rails | `app/d/page.tsx`, `lib/doc-link.ts`, `components/dashboard/doc-page.tsx`, `lib/doc-toc.ts` |
| Theme and tokens | `@axe-os/ui` styles (`packages/ui/src/styles/`), `lib/theme-script.ts` |

The URL is the state, so a link reproduces what you see: each view has its
own path and its selected item is a path segment (`/tasks`, `/tasks/12`,
`/bots/cos`, `/routines/9`, `/stats/cost` for a Stats tab); filters, tabs, a task stacked over an
item and pane scroll are query parameters (`lib/route.ts`). Each view keeps
only the parameters it owns (`viewParams`): switching views keeps only
`?server=`, and another view's or an unknown parameter is dropped. An older
`/?view=...`, `/?task=12` or `/?bot=cos` link is rewritten to its path, and
a former view's (`/runtimes`, `/cost`, `/attention`, `/node`) to where it
moved (`movedViews`). The
static export has one page, so `axe server` (`crates/axe-server/src/web.rs`)
and `server.mjs` serve it for every view path. Live data comes
from the server's change stream, with polling while disconnected; refreshes
keep content, selection and scroll.
