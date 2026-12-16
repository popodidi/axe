# Agent instructions

- A change to CLI verbs, flags, config keys or behaviour described in `docs/user/` updates `docs/user/` in the same PR; `crates/axe/tests/doc_commands.rs` checks every documented `axe ...` command against the CLI.
- With several checkouts on one machine, run cargo through `scripts/cargo_shared.sh` (one shared, size-capped target dir): see [Development](docs/user/guides/development.md#many-checkouts-on-one-machine).
