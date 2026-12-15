---
title: "Tasks"
description: "Tasks, their states, dependencies and actors: axe is not a workflow engine."
---

## Not a workflow engine

A task has a spec (`detail`), a **state** and an `owner` (the active bot,
`bot:<name>`, that follows it up: the caller's own bot by default, required
as `--owner bot:<name>` from a shell; see [Task](../primitives/task.md)),
and optionally `repos` and
free-form `labels` (`--owner`, `--repo`, `--label` on
`axe task add` and `axe task set`): who, where and what. Once
dispatched, one agent session carries it from start to `done` and is resumed
on every later run ([one agent per task](../../../docs/design/one-agent-per-task.md)).
There are no pipelines or transitions in code: the spec is the workflow, and the
agent's own instructions (skills, `AGENTS.md`) say how to work a task. Every
mutation appends to an event log (`axe task log ID`), so a resumed session can see
what changed.

| State | Meaning |
|---|---|
| `pending` | Eligible to run; the node claims it and starts or resumes its session |
| `in_progress` | A session is working on it |
| `escalated` | A hold for a human decision; resumes only when set back to `pending` (or `axe task approve`) |
| `blocked` | A non-human external wait; also resumed explicitly |
| `done` | The completion contract: dependents start, so set it only when the spec's outcome holds |

Each task also has a derived `status`: `blocked` for a pending task still
waiting on prerequisites, otherwise its state. Human attention is
`axe task list --state escalated`. Block notes use one format so a hold says what
to do: `blocked:` / `resolver:` / `resume:` lines (`axe task escalate`).

Tasks may declare prerequisites (`blocked_by`, `axe task deps`). A dependency wait
is never stored: a task is ready when it is `pending`, every prerequisite is
`done` and its `not_before` has passed, computed inside each claim
transaction. Holds and dependencies stay separate; finishing a prerequisite
never lifts a hold. A rejected prerequisite is removed (`axe task deps --remove`),
never marked `done` to release its dependents. Code: `db.rs`.

A pending task with a wake time ahead says why it waits: the derived `wait`
field (`kind` `wait` for `axe task wait 42 --for 15m --note "check CI"` with its note
verbatim, `retry` after a run ended on a model API error with its `class`
such as `quota_exhausted`, `held` while no runtime it may use is healthy,
`other` for any other wake time) is read from the events that set the wake
time (`db::wait_why`). `axe task show` prints it on its `waiting:` line,
`axe task list` beside the state, and the portal next to the state pill.

The actor on each event is `--actor`, else `$AXE_ACTOR`, else `human`, with
`$AXE_SESSION` alongside. `axe task approve` records an owner decision and resumes
a held task. A bot approves a task it may change only with
`--approval-ref <owner press or message id>`, recorded as given (not
verified); node task sessions and the node are refused (403).
