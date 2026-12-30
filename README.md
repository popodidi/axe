# On to bigger things

Axe is a personal workspace for you and your agents, across everything you do.

<p align="center">
  <img src="docs/assets/desktop.webp" alt="Two previews of a glider game beside a conversation in Axe. The best-run replay and snowfall are ready. Gate 9 cuts into the cliff, so the developer can decide whether to ship the first two changes." width="880">
</p>

**[Download for Mac](https://github.com/popodidi/axe/releases/latest)** ·
Apple silicon · macOS 13 or later ·
[Install guide](docs/user/guides/desktop.md)

## What you can do with it

Give your agents a list and get on with your day. When you come back, open the
work right beside the conversation.

- **Try the build.** Fly up to Gate 9 and see where it clips the cliff.
- **Review the launch post.** Check that the draft covers only the changes
  going live.
- **Check the markets.** Ask your agent to chart the overnight moves from your
  portfolio report.

Connect the agents you already use: Claude Code, Codex, OpenCode, Pi or
Antigravity. You can step away while your Mac is awake and running Axe. To keep
work going when your Mac is off, run Axe Core on a separate machine that stays
online.

## Axe Core

The `axe` binary: server, node and CLI in one, for Linux and macOS. Axe Desktop
includes it. Self-hosted, with one SQLite file and one command to start:

```sh
curl -fsSL https://axe-os.io/install.sh | sh
axe mono      # server and node in one process; leave it running
```

Open http://127.0.0.1:8790. No config file and no sign-in on this machine. The
[Quickstart](docs/user/getting-started/quickstart.md) goes on from there, or
ask your coding agent to "Set up axe.": the installer also installs the agent
skill it follows. Other platforms, upgrades and builds from source:
[Install](docs/user/getting-started/install.md).

## Docs

[User documentation](docs/user/index.md), also at https://axe-os.io/docs ·
[Design notes](docs/design/) · [Security](SECURITY.md)

## Telemetry

Unless you turn it off, Axe sends us its version and system, crashes, and
whether you agreed to share usage, all without an id. How you use it is sent
only if you say yes; prompts, names, paths and keys never are.
[What is sent, and how to turn it off](telemetry/README.md).

## License

Licensed under either of [Apache License, Version 2.0](LICENSE-APACHE) or
[MIT license](LICENSE-MIT) at your option. Unless you explicitly state
otherwise, any contribution intentionally submitted for inclusion in axe by
you, as defined in the Apache-2.0 license, shall be dual licensed as above,
without any additional terms or conditions.
