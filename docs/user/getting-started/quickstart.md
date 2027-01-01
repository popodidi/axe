---
title: "Quickstart"
description: "Install, run axe mono, open the portal, then set up only what your goal needs: docs, coding tasks, an agent that reports on Telegram, or a service."
---

One machine, no config file, no sign-in. Three commands get you a working
portal; each goal after that adds only the steps it needs.

## 1. Install

```sh
curl -fsSL https://axe-os.io/install.sh | sh   # axe to ~/.local/bin, plus its agent skill
```

Linux x86_64 and macOS arm64; other platforms build from source, see
[Install](install.md). If the installer says `~/.local/bin` is not on your
`PATH`, add it as it shows.

## 2. Start axe

In its own terminal, and leave it running (Ctrl-C stops it):

```sh
axe mono
```

`axe mono` runs the server and the node in one process with the built-in
defaults: database in `~/.local/share/axe/axe.db`, task folders under
`~/workspace/.runs/`. Once its node is online it prints what is set up and
what each next step unlocks; `axe setup` prints it again any time. On a
loopback address it answers on `localhost:8790` (its `[server] domain`
unless you set one), so doc pages, blob links (`b.localhost:8790`) and
tunnels (`t-<id>.localhost:8790`) work in this machine's browser.

On `127.0.0.1` there is no sign-in and no token: the portal and the API
are open to every program on this machine. A web page of another site is
refused: the server accepts browser requests only from its own address
([Configuration](../reference/config.md)). For another address, a sign-in, or the
server and node as separate processes, see [Split server and
node](split-server-and-node.md).

## 3. Open the portal

Open http://127.0.0.1:8790. On a fresh install a quiet line above the view
points to **Settings**, whose **Get started** checklist lists the setup
steps with live progress and one next step, each with what it unlocks.
The table below says which goal needs which. Nothing is required in order ([What to set up next](../guides/progressive-setup.md)).

| Goal | Needs | Section |
|---|---|---|
| Keep docs and notes for agents | nothing | [4](#4-keep-docs-for-agents) |
| Run coding tasks | a bot and a runtime | [5](#5-run-coding-tasks) |
| An agent that works on its own and reports to you | a runtime, a bot, Telegram (optional) | [6](#6-an-agent-that-works-on-its-own) |
| Run a service or a scheduled job | a bot to own it (no runtime) | [7](#7-run-a-service) |

## 4. Keep docs for agents

Works right away. Write a doc, then find it in the portal's **Store**:

```sh
printf '# Conventions\n\nCommit messages: `<type>: <summary>`.\n' > conventions.md
axe doc set docs/conventions.md conventions.md
axe doc attach docs/conventions.md global        # every task and bot run gets it
```

Skills go in the same way (`axe doc set skills/<name> <dir>`). See
[Store](../primitives/store.md).

## 5. Run coding tasks

Every task, routine and service is owned by a [bot](../primitives/bot.md),
which follows it up. Create your first bot before any work, with any name
you like (here `atlas`): in the portal, **Bots** → **New bot**, or:

```sh
axe bot add atlas
```

Then queue a task: it shows on the portal's **Tasks** board and waits for a
runtime. From a shell, name its owner (a bot's own runs default to their
bot):

```sh
axe task add --owner bot:atlas --label demo --title "Write hello.md with one line about axe"   # prints the task id
```

A runtime is a coding-agent CLI and its login, kept in the node's registry
(`~/.config/axe/runtimes`). Until you add one, tasks wait. In the portal:
**Settings** → **Add runtime** → pick the tool (Claude, Codex, Antigravity, OpenCode or Pi)
→ **Add** → sign in; or from the terminal, `axe runtimes add
claude-code`. The node installs a missing CLI first. Once the login passes,
the waiting task starts in its own session, in its own folder
(`~/workspace/.runs/task-<id>`). Follow it on its task page, or:

```sh
axe setup            # Connect a runtime: done
axe task list --all
axe task log 1       # created, claimed, the agent's notes, done
```

More logins of one tool, and the other tools, are added the same way
([Runtimes from the portal](../guides/runtimes-from-the-portal.md),
[Runtimes](../concepts/runtimes.md)).

To work on a Git repo, register it first: `axe repo set <name> <url>`, then
`axe task add --owner bot:atlas --repo <name> …`.

## 6. An agent that works on its own

A [bot](../primitives/bot.md) is an agent that stays: one resumed session per chat,
woken by your messages, schedules and task events, that turns requests into
tasks and reports back. Its runs need a runtime (section 5).

In the portal: **Bots** → **New bot**: a name, a runtime and optionally a label. It
opens on its **Settings** tab. To chat with it from your phone, connect
Telegram there:

1. In Telegram, message `@BotFather`, send `/newbot` and copy the token.
2. Paste it into the bot's **Telegram** card and press **Connect**.
3. Open the pairing link (or scan its QR code) and tap **Start**.

The card turns **Active**, and your Telegram account becomes this axe's
owner. Without Telegram the bot works through the portal and the CLI.
Details: [Bots and Telegram from the
portal](../guides/bots-from-the-portal.md), [Telegram](../guides/telegram.md).

From the terminal:

```sh
echo '{"name": "ops", "labels": ["demo"]}' > bot.json
axe bot add --file bot.json
axe bot wake ops --now --note "Queue a task: write a two-line poem about queues to poem.md. Follow it to done."
axe bot channel telegram connect ops   # asks for the token, prints the pairing link
```

## 7. Run a service

The node keeps a command running, or runs it on a schedule, with no runtime
needed. It is owned by a bot (`--owner bot:<name>`, required from a shell),
runs in the bot's folder and wakes the bot on failures. Its state and log are
in the portal's **Services**:

```sh
axe service set uptime --owner bot:ops --command 'curl -fsS https://example.com >/dev/null && echo ok' --cron "*/5 * * * *"
axe service list
axe service log uptime
```

See [Service](../primitives/service.md).

## Let your coding agent drive

The installer also installed the axe skill for your coding agent
(`axe skill show` checks it). In Claude Code or Codex, ask in plain words:

> Use the axe skill. Queue a task labelled demo: add a README with one
> line describing the project. Then follow it until it is done and show me
> the log.

Next: the [level model](../levels/index.md) and the
[primitives](../primitives/index.md).
