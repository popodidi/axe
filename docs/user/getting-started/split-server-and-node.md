---
title: "Split server and node"
description: "A config file, axe server and axe node as separate processes (optionally on other machines), a model-free stub agent and a bot from a JSON file."
---

The [Quickstart](quickstart.md) runs everything with `axe mono` and the
built-in defaults. This page is the longer form: a config file, the server
and the node as two processes (the node optionally on another machine), a
first task with no model, and a bot created from the CLI. `axe <command>
--help` has every flag.

## 1. Write a config

The starter config adds a `stub` agent for the model-free task below, with
its runtime (`~/.config/axe/runtimes/stub/runtime.toml`), and
sets the node's tick to 5 seconds (`poll_seconds`; 60 without it); the
server pushes ready tasks to the node
([Architecture](../concepts/architecture.md)):

```sh
axe init      # writes ~/.config/axe/config.toml with a `stub` agent (no model) and its runtime
axe config    # validates it and prints the resolved config, built-in `claude` agent included
```

`axe init` also prints a quick first task to paste into one shell: the
server with `--no-auth` (no sign-in, loopback only), a first bot, the task
and one node pass. Sections 2 and 3 do the same with a sign-in.

Every key is in [Configuration](../reference/config.md).

## 2. Start the server and the node

Each in its own terminal, and leave both running:

```sh
axe server    # http://127.0.0.1:8790, database in ~/.local/share/axe/axe.db
axe node      # starts one agent session per ready task
```

`axe mono` is the same two in one process. The split form always requires
a sign-in, even on loopback (`axe server --no-auth` turns it off). Its first
credential is the ops token beside the database: sign a browser in with it,
then create the CLI's API key on the portal's **Access** page and save it
0600 as `~/.config/axe/token` (or pass it as `$AXE_TOKEN`; `$AXE_TOKEN_FILE`
names another file):

```sh
AXE_TOKEN_FILE=~/.local/share/axe/ops.token axe web login-link   # open the link, then Access > API Keys
axe token list   # with the key saved: the CLI signs in as the owner
```

A browser signs in later with a link from `axe web login-link`; a CLI on
another machine gets its own key (`axe token create --label <device>`) and
`$AXE_SERVER` pointing at the server.

More nodes, on this machine or others, each get a key of their own.
A join code is the simplest: `axe node code` (`POST /api/nodes/join-codes`, the owner)
returns a 10-minute code and the command to run on the new host,
`axe node join <server> <code>`, which makes the node's own key there (it
never leaves the host); `axe node` then starts it with no key to copy.
`axe node add laptop` still prints a key once with the command that starts
that node; `axe node list` shows each node, and `axe bot add --file F --node
laptop` (or `axe bot set NAME --node laptop --why …`) puts a bot's work
there ([Nodes](../reference/api.md#nodes)). With one node, `bot add` and
`runtimes add` need no `--node`; with several, they name the node, and a
bot's work runs only on its allowed nodes (`axe bot set NAME --allow-node
ID`), with their runtimes ([Node binding](../reference/api.md#node-binding)). `axe bot list`,
`axe service list` and `axe tunnel list` show each one's node and take
`--node ID`; `axe runtimes list` shows every node's runtimes, grouped.
Replacing a machine is `axe node migrate OLD NEW --why …` (`--dry-run`
first): it checks every bot's runtimes on the new node before moving any.

On one machine `axe mono` also takes the other addresses:
`axe mono --auth` requires a sign-in on loopback (it writes an owner API key
to `~/.config/axe/token` if that file holds no live one, and prints a
one-time sign-in link), and `axe mono --listen 0.0.0.0:8790` requires an API
key or a sign-in unless you pass `--no-auth`, which prints a loud warning.

## 3. Run a first task, without a model

The `stub` agent notes where it ran and marks its task done, so this checks
the whole loop before any model is involved. Each task runs in its own
folder, `~/workspace/.runs/task-<id>`, created by the node.

```sh
axe bot add cos   # the first bot: every task is owned by one
axe task add --owner bot:cos --label demo --title "first task" --agent stub   # prints the task id
axe task list --all  # within a few seconds: 1  demo  done  1  first task
axe task log 1       # created, claimed, the stub's note, done
```

## 4. Runtimes

A node runs only the runtimes in its registry (`~/.config/axe/runtimes`):
Claude Code, Codex and the other harnesses with their own logins, added with
`axe runtimes add <harness>` or from the portal
([Runtimes](../concepts/runtimes.md)). With none, tasks wait. Another
command goes in an `[agents.<name>]` table
([Configuration](../reference/config.md)) and runs once a
`<name>/runtime.toml` in the registry names it (`agent = "<name>"`).

## 5. A bot from a file

The portal's **New bot** does the same ([Bots and Telegram from the
portal](../guides/bots-from-the-portal.md)). From the CLI:

```sh
cat > bot.json <<'JSON'
{
  "name": "ops",
  "labels": ["demo"],
  "identity": "You are ops, the owner's chief of staff for the demo project.",
  "conduct": "Turn requests into tasks with an Outcome and a Verify. Follow them to done. Escalate only decisions."
}
JSON
axe bot add --file bot.json
axe bot wake ops --now --note "Queue a task with no repo: write a two-line poem about queues to poem.md and quote it in a note. Follow it to done."
axe bot log ops       # the wake, its run, the task it queued
axe task list --all   # the bot's task, done within a minute
```

Connect it to Telegram with `axe bot channel telegram connect ops`
([Telegram](../guides/telegram.md)).
