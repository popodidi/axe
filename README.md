# axe

**The control plane for your agents.** Queue work for the coding agent you
already use (Claude Code, Codex, OpenCode, Pi, Antigravity): each task runs
in its own session from spec to verified done, bots keep the loop going
between tasks, and only decisions come back to you. Self-hosted: one binary,
one SQLite file, one command to start.

axe ships as **Axe Core**, the `axe` binary (server, node and CLI) for Linux
and macOS, and **Axe Desktop**, the macOS app that bundles it.

<p align="center">
  <img src="docs/assets/first-run.svg" alt="Install, axe mono, the portal's start panel, then a first doc written and a first task queued" width="760">
</p>

## Quick start

```sh
curl -fsSL https://axe-os.io/install.sh | sh
axe mono      # server and node in one process; leave it running
```

Open http://127.0.0.1:8790. No config file and no sign-in on this machine.
**Settings** → **Get started** lists the setup steps and the next one.
The [Quickstart](docs/user/getting-started/quickstart.md) says which goal
needs which step and has each path,
in the portal and from the terminal. Or ask your coding agent to "Set up
axe.": the installer also installs the agent skill it follows.

## How it works

`axe server` owns a SQLite database and serves an HTTP JSON API and the
portal; `axe node` starts one headless coding-agent session (Claude Code,
Codex, or any command you configure) per ready task. `axe mono` runs both
in one process; run them separately to put nodes on other machines
([Split server and node](docs/user/getting-started/split-server-and-node.md)).
The commands that work on tasks, bots and the store, `node` included, are
HTTP clients of the server.

## Install

Both ship on one release cycle: each GitHub release (`Axe vX.Y.Z`, and the
rolling build of `main`, `Axe edge`) holds Axe Core and Axe Desktop. Other
platforms, a build from source, release verification, `main` builds and
upgrades: [Install](docs/user/getting-started/install.md).

## Docs

The user documentation is [docs/user/](docs/user/index.md) in this
repository (start with the [Quickstart](docs/user/getting-started/quickstart.md)),
published at https://axe-os.io/docs. Design notes are in
[docs/design/](docs/design/); reporting and the threat model are in
[SECURITY.md](SECURITY.md).

## Telemetry

axe sends us its version once a day, and crashes, without an id. How you use it
is sent only if you say yes; prompts, names, paths and keys never are.
[What is sent, and how to turn it off](telemetry/README.md).

## Licence

Licensed under either of [Apache License, Version 2.0](LICENSE-APACHE) or
[MIT license](LICENSE-MIT) at your option. Unless you explicitly state
otherwise, any contribution intentionally submitted for inclusion in axe by
you, as defined in the Apache-2.0 license, shall be dual licensed as above,
without any additional terms or conditions.
