# Contributing to axe

Contributions are welcome. Keep pull requests focused on one change.

## Workflow

1. Fork this repository and open a pull request from a branch in your fork against `main`.
2. Keep **Allow edits by maintainers** enabled on the pull request (GitHub's default for personal forks). Straightforward changes are merged as submitted; otherwise a maintainer may push follow-up edits to your branch before squash merging, keeping you as co-author.

## Checks and docs

Run the checks documented in:

- [docs/user/guides/development.md](docs/user/guides/development.md) — Rust formatting, lint, tests and protocol compatibility
- [web/README.md](web/README.md) — dashboard and `@axe-os/ui` checks
- [AGENTS.md](AGENTS.md) — rule for updating [docs/user/](docs/user/index.md) in the same PR when CLI verbs, flags, config keys or behaviour change
- [.github/workflows/ci.yml](.github/workflows/ci.yml) — the CI jobs that gate merges

CI runs on fork pull requests after maintainer approval for first-time contributors.

## Commit style

Use `<type>: <summary>` (for example, `feat: ...`, `fix: ...`, `docs: ...`). Pull requests are squash merged into `main`.

## Security and licence

Report security issues privately per [SECURITY.md](SECURITY.md). Contributions are dual-licensed under Apache-2.0 or MIT ([README.md](README.md#licence)).
