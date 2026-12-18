---
title: "axe"
description: "A self-hosted task queue for coding agents."
---

A self-hosted task queue for coding agents. `axe mono` runs it on one
machine and serves the portal at http://127.0.0.1:8790
([Quickstart](getting-started/quickstart.md)). It is two parts in one
process: `axe server` owns a SQLite database and serves an HTTP JSON API,
and `axe node` (optionally a separate process on another machine) starts
one headless coding-agent session (Claude Code, Codex, or any command you
configure) per ready task. The commands that work on tasks,
bots and the store, `node` included, are HTTP clients of the server.

The `axe` binary (server, node and CLI) is the product **Axe Core**;
**Axe Desktop** is the macOS app that bundles it
([Install](getting-started/install.md)).

These pages explain the concepts and where each lives in the code. The code
is the source of truth: `axe --help` lists the commands by primitive (task,
bot, goal, ...), store and ops, `axe <command> --help` lists every flag, `axe
config` prints the resolved configuration, and the modules they name hold
the exact rules. Every noun takes the same verbs where they apply (`add`,
`list`, `show`, `set`, `rm`, `log`) plus its own actions (`axe task done`,
`axe goal activate`).

## How these docs are organised

- [Get started](getting-started/quickstart.md): install, `axe mono`, the
  portal, then only the steps your goal needs.
- [Levels](levels/index.md): the mental model for how you work with agents,
  from Level 0 (skill) to Level 2 (autonomy).
- [Primitives](primitives/index.md): what axe gives you to get there: task,
  routine, goal, bot, service, tunnel and store.
- [How it works](concepts/architecture.md), [Guides](guides/working-locally.md)
  (including [MCP and live operation discovery](guides/mcp.md)) and
  [Reference](reference/config.md): internals, how-tos and every setting.

## Design notes

- [docs/design/](../../docs/design/): why axe is shaped this way:
  [one agent per task](../../docs/design/one-agent-per-task.md),
  [bots](../../docs/design/bots.md), [goals](../../docs/design/goals.md) and the
  [dashboard design contract](../../docs/design/dashboard.md).
- [`skills/axe`](../../skills/axe/SKILL.md): the agent-facing guide (states,
  commands, the spec format), released with axe.
- [SECURITY.md](../../SECURITY.md): reporting and the threat model.
