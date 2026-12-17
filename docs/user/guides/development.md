---
title: "Development"
description: "Run the checks CI runs; change the node and CLI protocol by expand, then contract."
---

```sh
cargo fmt --check && cargo clippy --locked --all-targets -- -D warnings && cargo test --locked
cargo test --locked --features ts --test ts_bindings   # web/lib/api.ts is current
npm install --prefix /tmp/vite --no-save vite@8.4.1 &&   # tunnels through a real Vite
  AXE_E2E_VITE=/tmp/vite/node_modules/vite/bin/vite.js cargo test --locked --test tunnel_e2e -- --ignored
```

CI (`.github/workflows/ci.yml`) runs these on pull requests, plus the `web`
and `desktop` jobs when `scripts/ci_scope.py` says the dashboard or Axe
Desktop is affected; the release gate first builds the dashboard (`web/out`),
so the same checks run on the embedded dashboard. Dashboard checks:
[web/README.md](../../../web/README.md); Desktop checks:
[desktop/README.md](../../../desktop/README.md).

## Many checkouts on one machine

Each checkout's `target/` grows to 8-15 GiB. Agents running tasks in
parallel checkouts build through `scripts/cargo_shared.sh` instead
(`scripts/cargo_shared.sh test --locked`, any cargo arguments): one target
dir (`${XDG_CACHE_HOME:-$HOME/.cache}/axe-target`) for every checkout, one
command at a time, capped at 30 GiB. Wait for the lock when another checkout
is building (the script prints who holds it); `AXE_TARGET_DIR` overrides are
refused so checkouts do not create per-task caches. A plain shared
`CARGO_TARGET_DIR` would hand one checkout another's build; the script's
header says why and how it prevents that. Copy `axe` out of the shared dir
before running it outside the script, and point `AXE_BIN` at it for the
Desktop tests.

## Node and CLI protocol

Nodes and CLIs may lag the server down to its `min_protocol`, so the server
is always upgraded first and must keep serving older levels
([HTTP API](../reference/api.md#versions-and-protocol-levels)). The levels are
`PROTOCOL` and `MIN_PROTOCOL` in `crates/axe-core/src/version.rs`. A change
to what a node or the CLI and the server say to each other ships in two
releases:

- **Expand.** Bump `PROTOCOL`. The server serves the new shape and every
  level down to `MIN_PROTOCOL`: new request fields are optional, new response
  fields decode with `#[serde(default)]`, old operations and fields stay, and
  `MIN_PROTOCOL` is unchanged.
- **Contract**, a later release, once the installs that matter run the
  expand build: raise `MIN_PROTOCOL` and delete the old paths. Clients below
  it get HTTP 426 `upgrade_required`. A migration that drops what the old
  shape needs belongs here.

Optional features go in `CAPABILITIES` (`GET /api/version`
`capabilities`) instead of a level: a client checks for one before using it
and degrades without it. Protocol 2 replaced the per-chat chat socket with
the user-scoped one in a single release: no node or CLI used it.

`crates/axe/tests/wire_compat.rs` holds the guard: the responses a node or
CLI at `MIN_PROTOCOL` decodes (`tests/fixtures/wire_compat.json`) must keep
every field, with the same JSON type, and each must decode into today's
client structs. Add a response there when you add a node- or CLI-facing
call; refresh the golden with
`AXE_BLESS=1 cargo test --locked --test wire_compat`, which refuses to drop a
field until `MIN_PROTOCOL` is raised. To rehearse a contract release, start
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
