# axe

**The control plane for your agents.** Queue work for the coding agent you
already use (Claude Code, Codex, OpenCode, Pi, Antigravity): each task runs
in its own session from spec to verified done, bots keep the loop going
between tasks, and only decisions come back to you. Self-hosted: one binary,
one SQLite file, one command to start.

<p align="center">
  <img src="docs/assets/first-run.svg" alt="Install, axe mono, the portal's start panel, then a first doc written and a first task queued" width="760">
</p>

## Quick start

```sh
curl -fsSL https://axe-os.io/install.sh | sh
axe mono      # server and node in one process; leave it running
```

Open http://127.0.0.1:8790. No config file and no sign-in on this machine.
The portal asks what you want axe for and lists only the steps that goal
needs:

| Goal | Needs |
|---|---|
| Keep docs and notes for agents | nothing: `axe doc set` |
| Run coding tasks | a runtime: Claude Code installed and logged in |
| An agent that works on its own and reports on Telegram | a runtime, a bot (**New bot**), a BotFather token and a one-tap pairing |
| Run a service or a scheduled job | a bot to own it |

The [Quickstart](docs/user/getting-started/quickstart.md) has each path,
in the portal and from the terminal. Or ask your coding agent to "Set up
axe.": the installer also installs the agent skill it follows.

## How it works

`axe server` owns a SQLite database and serves an HTTP JSON API and the
portal; `axe node` starts one headless coding-agent session (Claude Code,
Codex, or any command you configure) per ready task. `axe mono` runs both
in one process; run them separately to put nodes on other machines
([Split server and node](docs/user/getting-started/split-server-and-node.md)).
Every command other than `server`, including `node`, is an HTTP client of
the server.

## Install

[`install.sh`](install.sh) (the
release asset `https://github.com/popodidi/axe/releases/latest/download/install.sh`,
which that URL redirects to) installs the Linux x86_64 or macOS arm64 release
binary to `~/.local/bin` after checking it against the release's
`SHA256SUMS`, then runs `axe skill install`; its header lists the settings
(`AXE_VERSION`, `AXE_INSTALL_DIR`). Other platforms, or a build from source:

```sh
cargo install --locked --git https://github.com/popodidi/axe axe-os   # binary `axe`
```

The crate is `axe-os`; the binary and the library are `axe`. It sits on the
workspace's lower layers: `axe-core` (primitives, storage, actions),
`axe-telegram` (the gateway), `axe-node` (the node) and `axe-server` (the
HTTP server); `axe-os` itself is the CLI. `axe server` serves the dashboard
built from `web/` at `/` when `web/out` exists at build time (build `web/`
first, see [web/README.md](web/README.md); without it `/` says the portal is
not built). The Cargo feature `ts` (`crates/axe/Cargo.toml`) generates the
dashboard's TypeScript API types.

Releases (`.github/workflows/release.yml`) publish a server image, Linux
x86_64 and macOS arm64 binary tarballs and the `skills/axe` tarball from a
`vX.Y.Z` tag, with sha256 sums; verify with `gh release download <tag> -R popodidi/axe && sha256sum -c
SHA256SUMS`, or without a GitHub login `curl -LO
https://github.com/popodidi/axe/releases/download/<tag>/<asset>`. Other
platforms install from source with `--tag <tag>`. Each release's notes open
with its "What's new" section from [CHANGELOG.md](CHANGELOG.md).

This README describes `main`, and releases can lag it: a release may lack
commands or flags named here (`axe <command> --help` is authoritative for the
binary you run). `axe --version` names the commit after the version (`axe
0.4.0 (56305982f192)`) when the build knew it (`crates/axe-core/build.rs`), so a
`main` build is distinct from the release it follows.

Upgrades and keeping the agent skill current: [Install](docs/user/getting-started/install.md#keeping-axe-and-its-skill-current).

## Docs

The user documentation is [docs/user/](docs/user/index.md) in this
repository (start with the [Quickstart](docs/user/getting-started/quickstart.md)),
published at https://axe-os.io/docs once that site is live. Design notes are in
[docs/design/](docs/design/); reporting and the threat model are in
[SECURITY.md](SECURITY.md).

## Licence

Licensed under either of [Apache License, Version 2.0](LICENSE-APACHE) or
[MIT license](LICENSE-MIT) at your option. Unless you explicitly state
otherwise, any contribution intentionally submitted for inclusion in axe by
you, as defined in the Apache-2.0 license, shall be dual licensed as above,
without any additional terms or conditions.
