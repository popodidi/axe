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
dispatched, a task normally resumes the same agent session on later runs
([one agent per task](../../../docs/design/one-agent-per-task.md)).
[Changing the task's `--use` list](runtimes.md) can start a fresh session
in the same worktree.
There are no pipelines or transitions in code: the spec is the workflow, and the
agent's own instructions (skills, `AGENTS.md`) say how to work a task. Every
mutation appends to an event log (`axe task log ID`), so a resumed session can see
what changed.

| State | Meaning |
|---|---|
| `pending` | Eligible to run; a node takes it (the server offers it to one) and starts or resumes its session |
| `in_progress` | A session is working on it |
| `escalated` | A hold for a human decision; resumes only when set back to `pending` (or `axe task approve`) |
| `blocked` | A non-human external wait; also resumed explicitly |
| `done` | The completion contract: dependents start, so set it only when the spec's outcome holds |

Each task also has a derived `status`: `blocked` for a pending task still
waiting on prerequisites, otherwise its state. Human attention is
`axe task list --state escalated`. Block notes use one format so a hold says what
to do: `blocked:` / `resolver:` / `resume:` lines (`axe task escalate`).

Each run records why it ended as `end_reason`, in `GET /api/runs`
([Run lists](../reference/api.md#run-lists)) and in
its `run_end` event (`axe task log ID`): `exit` (the agent exited, with its
`exit_code`), `signal` (it died of a signal axe did not send: a crash, the
OOM killer, an outside kill), `drain` (a rollout drain cut it at the
deadline, or a self-upgrade could not hand it over; it resumes in the same
session; a run handed over a self-upgrade ends `exit` as usual), `kill` (`axe task abort`),
`node_stopped` (its node stopped and killed it), `reconciled` (its node went
away without reporting it, and `axe node reconcile`, `axe node --reconcile-note`
or the next start of a node that had been told to stop ended it; or its node no longer reported it as running, on a reconnect or its report every 5 minutes), `spawn_failed` (it never started) or `settled` (the session handed its task back and wrote its final result, but its process stayed alive: [Architecture](architecture.md)). Runs that ended before
schema v55 have none. Code: `db::END_REASONS`.

Tasks may declare prerequisites (`blocked_by`, `axe task deps`). A dependency wait
is never stored: a task is ready when it is `pending`, every prerequisite is
`done` and its `not_before` has passed, computed inside each claim
transaction. Holds and dependencies stay separate; finishing a prerequisite
never lifts a hold. A rejected prerequisite is removed (`axe task deps --remove`),
never marked `done` to release its dependents. Code: `db.rs`.

A task that waits only for its `not_before` says why, in the portal (below its
state, whole in the open task), `axe task list`, `axe task show` and the API's
`wait_reason`. It is the note of `axe task wait ID --for 15m --note "check the
build"`, or of any other change that set the time. When the node itself runs a
task again later, because the model's usage limit was reached or its provider
was unavailable, it reads as a sentence, with the error in brackets. While a
prerequisite is unfinished, the task reads as `blocked` on it, whatever its
`not_before`. Code: `db::wait_reason`.

The actor on each event is `--actor`, else `$AXE_ACTOR`, else `human`, with
`$AXE_SESSION` alongside. `axe task approve` records an owner decision and resumes
a held task. A bot approves a task it may change only with
`--approval-ref <owner press or message id>`, recorded as given. The server refuses a
[sealed form delivery](sealed-forms.md#when-a-form-arrives) as a reference
and does not otherwise verify it. Node task sessions and the node are refused (403).
