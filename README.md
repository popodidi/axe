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
| Run coding tasks | a bot and a runtime: Claude Code installed and logged in |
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

Other platforms, a build from source, release verification, `main` builds
and upgrades: [Install](docs/user/getting-started/install.md).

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
