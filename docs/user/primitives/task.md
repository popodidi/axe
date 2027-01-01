---
title: "Task"
description: "A unit of work with a spec and a state, carried by one agent session from spec to done."
---

A task is a piece of work: a spec and a state, with an owner, labels
and repos. The node normally resumes the same agent session across holds
and waits, so the agent keeps its context. Every change is an event in the
task's log.

## When to use it

- Work you do not need to watch: a fix, a feature, a report, a migration.
- Anything that should leave evidence (notes, links, artifacts) and stop at
  a clear point when it needs your decision.
- The experiments of a [goal](goal.md) and the output of a
  [routine](routine.md) are tasks too.

Write the spec as `## Outcome` (what must be true) and `## Verify` (how to
check it), optionally `## Plan`, `## Context` and `## Deliver`. The spec is
the workflow: axe has no pipelines.

## Main commands

| Command | What it does |
|---|---|
| `axe task add --title T --detail-file spec.md` | Queue a task (`--label`, `--repo`, `--owner`, `--agent`, `--use`, `--goal`, `--blocked-by`; `--detail-file -` reads stdin) |
| `axe node` | Claim ready tasks and run their agent sessions (`--once` for one pass) |
| `axe task list` / `axe task show ID` / `axe task log ID` | Follow work; `--state escalated` is what waits on you; `log --after EVENT` prints only the events after that id (`id` in `--json`); a line starting with `  \| ` continues the event above it |
| `axe task list --label web --label ops --owner bot:ops --repo axe` | Only tasks with every label (repeat `--label`), that owner and that repo |
| `axe task list --all --search "login page"` | Find old tasks: the server searches ids, titles and specs, ignoring case, within the other filters. Use it instead of piping `--all` into `grep` |
| `axe task list --json` / `axe task list --json --no-detail` | Full tasks, each spec in `detail` / the same without `detail`: far smaller, for scripts that need no specs |
| `axe task list --node mac` | Only tasks pinned to that node, else asked to run on it (`--node` before the first run) |
| `axe task note ID TEXT` / `axe task artifact ID URL` | Record evidence |
| `axe task escalate ID --blocked … --resolver … --resume … --class …` | Hold for a human, with a block note |
| `axe task approve ID --sha SHA --scope SCOPE` | Your decision: resume a held task |
| `axe task wait ID --for 15m --note …` / `--on IDS` | Wait for a time or other tasks, then resume on its own |
| `axe task deps ID` | Show or edit prerequisites |
| `axe task set ID --use codex:gpt-5:high` / `--no-use` | Pick the harness, model and effort. Repeat `--use` for fallbacks. The matching rule's entries follow. If the task's own list excludes the stored runtime, the next run [starts fresh in the same worktree](../concepts/runtimes.md) unless `--agent` is pinned. `axe rule explain --task ID` shows the choices |
| `axe task add --title T --node mac` / `axe task set ID --node mac` | Run it on one of its owner's allowed nodes (before its first run; `none` clears). Its first run pins it to the node that took it (`pinned_node` in `axe task show`), and it stays there |
| `axe task set ID --unpin-node --reset-session` | Move a started task off its pinned node (for one that is offline: after 15 minutes it is escalated naming this): its session and worktree there are abandoned, and its next run starts fresh on the first allowed node that fits |
| `axe task set ID --no-agent` | Clear a legacy `--agent` pin so `--use` and selection rules pick the runtime (refused while a node claim is live; preserves state and spec; API: `PATCH /api/tasks/{id}` with `{"clear_agent": true}`) |

Every task is owned by an active [bot](bot.md), `bot:<name>`, which follows
it up and whose node runs it. `axe task add` without `--owner` gives it the
caller's own bot: the routine's owner for a routine's task, `bot:$AXE_BOT` in
a bot, the owning bot of `$AXE_TASK` in a task session. From anywhere else (a
shell, CI) `--owner bot:<name>` is required; nothing is guessed. The server
asserts it and says what to pass instead:

```text
$ axe task add --title T --detail-file spec.md
error: missing required --owner bot:<name>: non-bot callers must name an owning bot; active bots: atlas, ops
$ axe task add --title T --detail-file spec.md --owner human
error: invalid owner "human": work must be owned by an active bot in the form bot:<name> (e.g. bot:atlas); "human" and "none" are not valid work owners
$ axe task add --title T --detail-file spec.md --owner bot:typo
error: owner "bot:typo" not found (or archived); active bots: atlas, ops
```

`axe task set --owner bot:<name>` gives a task to another bot; an owner
cannot be cleared. Tasks done before every task had a bot keep their old
owner (`human`) as history.

### Owned work

A bot changes only its own work: the tasks, [goals](goal.md),
[routines](routine.md), [services](service.md) and [tunnels](tunnel.md)
it owns. A task run acts for its task's owner. Making work for another
bot (`axe task add --owner bot:ops` from bot `atlas`), noting on, editing,
aborting or moving another bot's task, and changing another bot's goal,
routine (its `pre_check` included), service or tunnel are refused (403)
with the way to get it done: ask that bot in chat
([`axe chat send ops`](../guides/axe-chat.md#asking-another-bot)), and it
changes its own work. You can let one bot control another's work with a binding
(`axe iam grant bot:atlas --perm bot.control --on bot:ops`). `[server]
owned_work` is `enforce` by default; `audit` only records them
([API](../reference/api.md#owned-work)).

States: `pending` (ready), `in_progress`, `escalated` (waits on you),
`blocked` (an external wait), `done` (the outcome holds; dependents start).

Over HTTP each `axe task` command is one operation (`task.<verb>`, listed
in the [API reference](../reference/api.md#service-operations)): `axe task
done` is `POST /api/tasks/{id}/done`, and `PATCH /api/tasks/{id}` with
`state: done` still works.

## Example

```sh
cat > spec.md <<'SPEC'
## Outcome
README has a "Development" section with the build and test commands.
## Verify
- The commands in it run on a fresh clone.
SPEC
axe task add --owner bot:ops --label web --repo web --title "Document the dev loop" --detail-file spec.md
axe node --once
axe task log 1
```

More: [Tasks](../concepts/tasks.md) (states, dependencies, actors) and
[Run workspaces](../concepts/run-workspaces.md).
