# Agent instructions

- A change to CLI verbs, flags, config keys or behaviour described in `docs/user/` updates `docs/user/` in the same PR; `crates/axe/tests/doc_commands.rs` checks every documented `axe ...` command against the CLI.
- With several checkouts on one machine, run cargo through `scripts/cargo_shared.sh` (one shared, size-capped target dir; never set per-checkout `CARGO_TARGET_DIR`/`AXE_TARGET_DIR` or leave copied build output outside it): see [Development](docs/user/guides/development.md#many-checkouts-on-one-machine).
