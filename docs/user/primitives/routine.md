---
title: "Routine"
description: "A saved cron template that creates an ordinary task each time it fires."
---

A routine is a task template on a five-field cron schedule in a time zone.
Each time it fires, the server creates an ordinary pending task from the
template; the node runs it like any other task. After downtime only the
latest missed occurrence is created.

## When to use it

- Recurring work: a weekly dependency review, a daily report, a nightly
  data check.
- Work that usually has nothing to do: a `pre_check` shell command runs
  first, and exit 0 marks the task done with no agent run. It gets no
  `AXE_TOKEN*` variable from the node.

For something a bot should do itself on a schedule (look at its board,
check in with you), use a bot schedule instead; for a process rather than a
task, a scheduled [service](service.md).

## Main commands

| Command | What it does |
|---|---|
| `axe routine add --file r.json` | Create a routine; `--owner bot:<name>` (or the template's `owner`) names the active bot that owns it and its tasks, required from a shell (a bot's own is the default) |
| `axe routine set ID --file r.json` | Replace its template (it keeps its owner unless `--owner` or the template's `owner` changes it) |
| `axe routine add --file r.json --use claude-code:sonnet:low` | The harness, model and effort of the tasks it creates (the template's `use`; a task's own `--use` wins over both the routine's `use` and its legacy `model`/`effort` fields) |
| `axe routine list` / `axe routine show ID` | See routines and their next run: a line per routine (id, name, state, cron and zone, next run in UTC, owner, latest task, labels) |
| `axe routine list --json` | The same routines as a JSON array, the `GET /api/routines` body (`show` and the other routine commands print JSON already) |
| `axe routine list --owner bot:ops --label web --repo axe` | Only routines whose tasks have that owner, every label (repeat `--label`) and that repo |
| `axe routine trigger ID --key K` | Fire it now; the same key returns the same task |
| `axe routine pause ID` / `resume ID` / `rm ID` | Stop or retire it |
| `axe routine tasks ID` | The tasks it created |

Template fields are in `axe routine add --help`.

Over HTTP each command is one operation (`routine.<verb>`, listed in the
[API reference](../reference/api.md#service-operations)): `axe routine rm`
is `DELETE /api/routines/{id}` and `axe routine tasks` is `GET
/api/routines/{id}/tasks`; the older `POST /api/routines/{id}/archive` and
`GET /api/routines/{id}/history` still work.

## Example

```sh
cat > r.json <<'JSON'
{
  "name": "weekly-deps",
  "labels": ["web"],
  "repos": ["web"],
  "cron": "0 9 * * 1",
  "timezone": "Europe/London",
  "title": "Weekly dependency review",
  "detail": "## Outcome\nOutdated dependencies are listed in a task note, with a PR for safe patch bumps.\n## Verify\n- CI passes on the PR."
}
JSON
axe routine add --file r.json
axe routine trigger 1 --key first-try
```

More: [Routines, bots and goals](../concepts/routines-bots-goals.md).
