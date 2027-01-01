---
title: "Development"
description: "Run the checks CI runs; keep idle clients quiet; change the node and CLI protocol by expand, then contract."
---

```sh
cargo fmt --check && cargo clippy --locked --all-targets -- -D warnings && cargo test --locked
cargo test --locked --features ts --test ts_bindings   # web/lib/api.ts is current
npm install --prefix /tmp/vite --no-save vite@8.4.1 &&   # tunnels through a real Vite
  AXE_E2E_VITE=/tmp/vite/node_modules/vite/bin/vite.js cargo test --locked --test tunnel_e2e -- --ignored
```

CI (`.github/workflows/ci.yml`) runs these on pull requests, plus the `web`,
`desktop` and `electron-e2e` jobs when `scripts/ci_scope.py` says the dashboard
or Axe Desktop is affected (`electron-e2e`, Desktop and the phone app's
connection against a real `axe`, also runs when the crates or that part of the
phone app change), and the `mobile` and `mobile-engine` jobs for the
phone app (its builds for both phones run after the merge, in `mobile.yml`);
the release gate first builds the dashboard (`web/out`),
so the same checks run on the embedded dashboard. A pull request runs only the
Rust tests it can affect, in up to three parallel jobs (`scripts/ci_rust.py`):
those of the changed crates and every crate that depends on them, or of the
tests that read a changed file outside `crates/`. The random model tests
(`*_mbt`, and the models of `crates/axe-model` in `axe-server`'s unit tests) run
a tenth of their sequences there. The connection and chat data of Desktop
(`desktop/src/main/client/app.mbt.test.ts`) and of the phone app, with its
message box (`mobile/src/app.mbt.test.ts`), run against the same models, built
as WebAssembly: their unit tests need `rustc` and
`rustup target add wasm32-unknown-unknown`. The release gate runs every
test and every sequence. A test that starts to read another repository file
needs an entry in that script's `READERS`; `scripts/test_ci_rust.py` fails
until it has one. The `rust` job is the result of all of them. Dashboard checks:
[web/README.md](../../../web/README.md); Desktop checks:
[desktop/README.md](../../../desktop/README.md); phone app checks:
[mobile/README.md](../../../mobile/README.md).

## Many checkouts on one machine

Each checkout's `target/` grows to 8-15 GiB. Agents running tasks in
parallel checkouts build through `scripts/cargo_shared.sh` instead
(`scripts/cargo_shared.sh test --locked`, any cargo arguments): one target
dir (`${XDG_CACHE_HOME:-$HOME/.cache}/axe-target`) for every checkout, one
command at a time. When another checkout ran last, the script first deletes
the workspace crates' old artifacts, which that checkout switch rebuilds
anyway, and keeps the dependencies; past `AXE_TARGET_CAP_GIB` (default 8) it
cleans the whole dir. Wait for the lock when another checkout is building (the
script prints who holds it); `AXE_TARGET_DIR` overrides are refused so checkouts
do not create per-task caches. A plain shared `CARGO_TARGET_DIR` would hand one
checkout another's build; the script's header says why and how it prevents that.

**Disk space.** One full test build is about 6 GiB. The script starts only with
23 GiB free: that build plus 16 GiB that stay free for everything else on the
machine. With less it first cleans the shared dir, if that frees enough;
otherwise it stops before cargo and says how much is free and how much it needs.
On a small disk set `AXE_TARGET_MIN_FREE_GIB` to a lower number (`0`: no check).

**Debug info.** Dev and test builds through the script carry line tables only,
compressed on Linux: a panic backtrace still shows file and line, but a debugger
shows no variables. For those, set `CARGO_PROFILE_DEV_DEBUG=full`. Release
builds, and cargo run without the script, are as `Cargo.toml` says.

**Run tests inside the script**, never from a copy of the test programs: many
tests start `axe` from the shared dir, which is another checkout's as soon as
the lock is free. To do several things with one build (repeat a test, run
programs side by side, compare), put them in an executable file
`cargo-<name>` in a temp folder of your own. Cargo runs it as a subcommand, and
the lock is held until it ends:

```bash
PATH="$tmp:$PATH" scripts/cargo_shared.sh <name>   # runs $tmp/cargo-<name>
```

When a step needs a single program outside the script (such as `axe` for
`AXE_BIN` in the Desktop tests), copy only that one from inside such a file,
without debug info (`strip -S -o "$tmp/axe" "$CARGO_TARGET_DIR/debug/axe"`), and
delete it in the same step or when the test ends.

## Changing what a bot is told

Tests do not show how a model reacts to a changed prompt. Before and after a
change to the bot protocol, the first prompt or the axe skill, run the bot
prompt eval: invented cases against a real model, on a throwaway server in a
sandbox, with a report of accuracy and speed and a comparison of two runs. It
needs a logged-in runtime, so CI does not run it:
[tools/prompt-eval](../../../tools/prompt-eval/README.md).

Every run of every bot carries the built-in rules, so a unit test limits their size
(`the_built_in_rules_stay_small` in `crates/axe-core/src/bot.rs`). Over the limit, move
how-to text to a page in `skills/axe/references` and leave one line under "Manuals" in
`bot_protocol.md`; rules that protect the owner stay in the prompt.

## What a release keeps working

A server release works with the Axe apps, CLIs and nodes of the last two weeks
of minor releases. Two minors ship a week, so that is the four minors before it
(`COMPAT_MINORS` in `crates/axe-core/src/version.rs`): v0.18 works with v0.14
and newer. For nodes the two weeks count from v0.17: an older node is paused
until it is upgraded.

**A released command, flag, API field or protocol level is removed only once
the release that deprecated it is at least 14 days old.** The same holds for an
API route and an operation. So first release the replacement and say in that
release's changelog that the old name is deprecated, then delete it in the first
minor cut 14 days or more after that release was published. Until then:

- a reply keeps the field with the same type, also when it is now always empty;
- a request that still sends the old field, also as `null`, is accepted;
- the old route answers as before.

The release gate checks it with real old releases
([compatibility with older minors](#tagged-release-gate)). A route or field
only an old Axe app uses is not seen there: search the source of the oldest
minor still promised (`git grep NAME v0.14.0 -- desktop packages crates`)
before you delete one.

## Node and CLI protocol

CLIs may lag the server down to its `min_protocol` and nodes down to its
`min_node_protocol`, so the server is always upgraded first and must keep
serving those levels
([HTTP API](../reference/api.md#versions-and-protocol-levels)). The levels are
`PROTOCOL`, `MIN_PROTOCOL` and `MIN_NODE_PROTOCOL` in
`crates/axe-core/src/version.rs`; a change only nodes see raises only theirs. A change
to what a node or the CLI and the server say to each other ships in two
steps:

- **Expand.** Bump `PROTOCOL`. The server serves the new shape and every
  level down to the minimums: new request fields are optional, new response
  fields decode with `#[serde(default)]`, old operations and fields stay, and
  the minimums are unchanged.
- **Contract**, a later release, once the expand release is at least 14 days
  old ([above](#what-a-release-keeps-working)): raise the minimum and delete the old paths. Clients below
  it get HTTP 426 `upgrade_required`. A migration that drops what the old
  shape needs belongs here.

Optional features go in `CAPABILITIES` (`GET /api/version`
`capabilities`) instead of a level: a client checks for one before using it
and degrades without it. Protocol 2 replaced the per-chat chat socket with
the user-scoped one in a single release: no node or CLI used it.

`crates/axe/tests/wire_compat.rs` holds the guard: the responses a node or
CLI at its minimum decodes (`tests/fixtures/wire_compat.json`) must keep
every field, with the same JSON type, and each must decode into today's
client structs. Add a response there when you add a node- or CLI-facing
call; refresh the golden with
`AXE_BLESS=1 cargo test --locked --test wire_compat`, which refuses to drop a
field until that minimum is raised. To rehearse a contract release, start
the server with `AXE_MIN_PROTOCOL=<level>` (for tests and rehearsals only)
and check that older nodes and CLIs get 426 for work and still finish their
runs. `AXE_BUILD_ARTIFACT=<v<tag>|sha-<commit>>` (also for tests and rehearsals
only) makes a process report that build instead of its own, which is how
`crates/axe/tests/node_upgrade.rs` drives a node's `match` and `breaking`
upgrades against a stub release API and container registry.

A build's `artifact` is `$AXE_ARTIFACT` when set at build time (a release
build sets `v<tag>`: `.github/workflows/release.yml` and the `Dockerfile`'s
`AXE_ARTIFACT` argument), else `sha-<commit>`, else `v<version>` when no commit
is known (`crates/axe-core/build.rs`).

## Traffic rules

A client reads when the server says something changed, and an idle one asks
almost nothing. Each rule is a test that fails when a change breaks it; its
message says what to do.

| Rule | Checked by |
|---|---|
| R1: every route has its own metrics label, never `unknown` | `every_route_has_a_metrics_label` in `crates/axe-server/src/server/access.rs` |
| R2: a periodic node write that repeats itself announces no topic | `crates/axe/tests/quiet_reports.rs` |
| R3: no timer reads the API, except through `poll()` while the change feed is down | the lint rule `packages/ui/lint/no-api-timer.mjs`; reviewed exceptions and their reasons in `timer-allowlist.mjs` beside it |
| R4: a live read declares its topics, and follows only those, at most once a second | the types in `web/lib/topics.ts` and `packages/data-hub/src/topics.ts`; `packages/data-hub/src/idle.test.ts` |
| R5: an open view over two idle nodes makes at most 6 requests a minute | `web/tests/idle.spec.ts`, `packages/data-hub/src/idle.test.ts` |
| R6: the reads clients repeat stay within a budget of SQLite steps on a large database, and scan no growing table | `crates/axe/tests/read_budget.rs` |
| R7: an idle node only reports its samples, and the server sends it at most 4 KiB in 22 s; a run downloads no attached doc or skill that did not change | `crates/axe/tests/push_services.rs` |
| R8: an idle server with a connected node writes its database only every 2.5 min (`axe_core::live`) | `crates/axe/tests/server_restart.rs` |

Over a budget, find the cause (a timer, a topic the view does not show, a
query without an index) before you consider the number.

## Shared packages

`packages/client-core` (the server connection, drafts, refs, what a link opens,
what search asks and lists, runs and their transcripts, and `WIDGETS`: each
built-in widget once, as blocks a client draws with its own components) and
`packages/data-hub` hold what every client shares, so they run on no particular
platform: no Electron, Next, React Native or Node import, and no browser or
Node global. The client passes in what its platform provides. The lint rule
`packages/ui/lint/platform-free.mjs` fails on anything else
(`npx eslint -c packages/eslint.config.mjs packages`).

What people read about bots, nodes, runtimes, rules and speech models (states,
quota bars, what a confirmation says) is in `packages/client-core/src`, and sealing
a secret to a node is in `sealing.ts` there. The writes behind those screens
are one table, `packages/data-hub/src/manage.ts`: each one's request, the views
it changes, and which servers take it. A control for something newer than the
oldest server asks `serverHas` and is hidden without it.

`packages/tokens` follows the same rule. `src/source.ts` is the one place the
shared colors (dark and light), type, spacing, radii and motion are written,
and `src/icons.ts` the shared icon shapes. After an edit to `source.ts` run
`npm -w @axe-os/tokens run generate`: it writes the CSS Desktop and the portal
load (`brand-tokens.css`, `accent-tokens.css` and `role-tokens.css` in
`packages/ui/src/styles`, `chat-tokens.css` in `desktop/src/renderer/styles`)
and `src/generated.ts`, the same values as plain numbers and hex colors for a
client without CSS:

```ts
import { colors, kindIcons, space, text } from "@axe-os/tokens";

const { textPrimary, bubbleOwn } = colors[dark ? "dark" : "light"];
```

CI runs `npm run check -w @axe-os/tokens`, which fails when a generated file
differs from its source. Values one client alone uses (pane widths, the
terminal's colors) stay in that client.

## Tagged release gate

Tagged `v*` releases (`.github/workflows/release.yml`) run the reusable
Stage 1 candidate gate (`.github/workflows/release-gate.yml`) before building
or publishing any release assets. Every tag runs the whole
gate, minors and patches alike.

The same gate also runs every night on the newest commit of `main`,
with a new seed. It publishes nothing, and neither pull requests nor `edge`
wait for it.

- **Reruns** (`rerun_history` in `scripts/release_gate_evidence.py`): *Re-run
  failed jobs* repeats only the jobs that did not pass, at the same commit;
  passed jobs keep their result. A job that ran and failed may run once more. A
  job that never got a runner may run until it gets one. A second failure fails
  the gate for good: fix the cause and gate the new commit. The evidence lists
  each rerun job under `reruns`, with the attempt, the reason and the step that
  failed.
- **Release branches** (`scripts/release_branch.py`): a minor `vX.Y.0` is cut
  from `main` as `release/vX.Y`, and its patches `vX.Y.Z` are cherry-picks on
  that branch. A tag must be on its `release/vX.Y` (until the first
  `release/v*` branch exists, a tag from `main` still passes), and a manual
  gate run's candidate on `main` or a `release/v*` branch. A tag and every
  pull request into `release/v*` (`ci.yml` job `backport-safety`) keep the
  branch's `vX.Y.0` `SCHEMA_VERSION`, `PROTOCOL`, `MIN_PROTOCOL` and
  `MIN_NODE_PROTOCOL`: schema and protocol changes ship only in a new minor.

- **Candidate identity & safe reuse** (`scripts/release_gate_evidence.py`):
  explicitly checks out and verifies the requested 40-hex candidate SHA, binds
  evidence to code, lockfiles, workflow, and profiling config hashes, and
  reuses a verified pre-tag run only when invoked via `workflow_call` with
  `allow_evidence_reuse: true` and every binding and job conclusion matches
  within 24 hours (failing closed to a full inline gate otherwise). A
  manual run on `main` fails when `main` has moved past the candidate: dispatch
  it again with the new SHA.
- **Behavioral checks**: `.github/workflows/ci.yml` with `full: true` and a
  reproducible fresh seed for the model-based tests: `PROPTEST_RNG_SEED` for
  every Rust `*_mbt` program and the models of `crates/axe-model`,
  `AXE_MBT_SEED` for `@axe-os/ui`,
  `@axe-os/data-hub`, `web` and `desktop` (each TypeScript suite also
  reruns its pinned seed into the same coverage, so full coverage is asserted
  without depending on the fresh seed reaching every rare branch). The job
  `mbt-fresh-seed` runs the node isolation model
  (`crates/axe/tests/node_isolation.rs`) with that seed; `ci.yml` runs it with
  its fixed one. The full run also tests the S3 blob store
  (`crates/axe/tests/blobs.rs`) against a local S3 server
  (`scripts/start_s3.sh`), and fails when that server is missing. Then real Electron end-to-end checks (`desktop`
  `test:electron` under `xvfb`), a native `macos-15` arm64 Rust and
  `test:macos` capability probe, and self-contained synthetic real-clock
  profiling (`web/perf/adapter.mjs`, `desktop/perf/adapter.mjs`,
  `scripts/perf_gate.py`). Web profiler overhead is the median per-action
  delta over three alternating control/discovery pass pairs, whose three
  discovery passes are also the web long-frame windows. Desktop renderer
  latency is measured in four fresh-app windows: input delay pools them.
  Both long-frame metrics are the median of the windows' own medians, the
  quantity their baselines were calibrated on. Desktop also reports
  `renderer_revisit_cost_pct`: the renderer script time of a switch back to
  a chat already shown, as a percentage of that chat's first render (a twin
  of the large chat, first shown after the long-frame samples are taken),
  median of the windows. A ratio within one window cancels runner speed, and
  a chat render that stops reusing work raises it even when no frame reaches
  50 ms. The typing workload streams into the chat on screen. A measurement
  that is invalid
  only because the profiler's overhead exceeded the baseline maximum is
  retaken once in the same run (`perf_gate.py retake-eligible`), with both
  verdicts kept; any other invalid measurement or a regressed metric still
  fails.
- **Compatibility with older minors** (`compat-n1`, `scripts/compat_n1.sh`),
  once for the previous minor and once for the oldest one the candidate must
  work with ([What a release keeps working](#what-a-release-keeps-working)).
  `scripts/compat_minors.py` picks them from the published releases: a
  minor's first release stands for it (v0.17 starts at v0.17.1), and `main`
  between two cuts counts as the next minor. The job fails when either did not
  run. That minor's public Linux release writes a database that the candidate
  server migrates to its `SCHEMA_VERSION`, then its CLI (tasks, bots, chats,
  services, docs, subscriptions) and node work against the candidate server.
  When the
  candidate's `MIN_NODE_PROTOCOL` is above that node's level, the node must
  pause cleanly instead (426, its run finishes, new work waits) and the
  candidate's node must run what waited.
- **Explicitly deferred coverage**: rendered Electron full-layer MBT,
  doc store/comments Rust MBT, and sealed forms Rust MBT remain explicitly
  listed under `deferred_not_yet_implemented` in `release-gate-evidence.json`.
  Hardware GPU presentation and native macOS `powermetrics` metrics remain
  reported as `unavailable` on hosted VMs.
