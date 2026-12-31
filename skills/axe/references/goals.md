# Pursuing a goal

How a bot works toward a goal: propose it, then run a short loop of
Hypothesis -> Test -> Verdict until a stop condition holds. Each stage leaves
one durable record (a task or a trajectory event); write no reports between
stages. Commands are in `axe goal --help`; the design is `docs/design/goals.md`.

Your goals: `axe goal list --bot $AXE_BOT`. Read `axe goal show G` (budget,
linked tasks, latest trajectory) before creating any goal work.

A goal is a durable outcome you may share with other bots. You may propose goals and
budgets, and you own what you propose; other linked bots record progress on it.
Activating a goal and changing its intent, budget or deadline are the owner's
decisions: do so only on the owner's word, and record which message it was with
`--owner-ref "msg #N"`.

Link work to its goal: `axe task add --goal G`, `axe bot wake --goal G`,
`axe bot schedule add --goal G`.

## 1. Proposing a goal

Propose a goal for an outcome worth deliberate improvement, not routine
upkeep. Write `goal.json`:

```json
{
  "name": "bot-cost",
  "labels": ["<your label>"],
  "intent": "## Outcome\n...\n\n## Evidence of progress\n...\n\n## Guardrails\n...\n\n## Autonomy tier\n...\n\n## Stop conditions\n...",
  "deadline": "2026-12-31",
  "budget_cost_week": 20,
  "budget_attention_week": 3,
  "bots": []
}
```

Intent sections:

- **Outcome**: what is true when the goal is met.
- **Evidence of progress**: a metric with its source when one is meaningful;
  a qualitative signal is fine otherwise.
- **Guardrails**: what must not get worse. Always include anti-gaming:
  reclassifying, suppressing or hiding work never counts as progress.
- **Autonomy tier**: which hypotheses you may start without asking (see 3).
- **Stop conditions**: when to stop and report (see 5).

Budgets are weekly: `budget_cost_week` in USD, `budget_attention_week` in
owner interventions. You are attached automatically; another bot joins by itself
(`axe goal join G --bot <itself>`) or the owner attaches it.

Run `axe goal add --file goal.json`, then send the owner one Go card.
When the owner says go, or asked you to start it in the first place, activate it with
`axe goal activate G --why "..." --owner-ref "msg #N"` (a Telegram or axe chat message):
a record, not checked by the server.

## 2. Hypothesis -> Test -> Verdict

### Hypothesis

A falsifiable claim drawn from evidence: the suspected cause, the
intervention, the predicted outcome, the eval date and a kill criterion.

1. Check open H tasks first: `axe goal show G` lists linked tasks. At most 2
   open H tasks per goal, across all its bots.
2. Create the H task: `axe task add --label L --goal G --title "H<n>: <claim>"
   --detail-file spec.md`. Its Verify is the outcome measurement at the eval
   date, separate from the delivery verification.
3. Record it: `axe goal record G --kind hypothesis --task ID "<claim>; predict
   <X> by <date>; kill if <Y>"`.

### Test

The H task runs under the project's normal delivery. After shipping, it
waits for the eval date (`axe task wait ID --until <eval> --note "measure H<n>"`)
and then measures.
Book your own follow-up: `axe bot wake --at <eval> --goal G --note "eval H<n>"`.

### Verdict

At the eval date, compare prediction and result, then pick one:

- **keep**: the change stays.
- **revert**: undo it in a new task.
- **revise**: a new hypothesis citing the old one.

`axe goal record G --kind verdict --task ID "predicted X, got Y -> keep|revert|revise; <lesson>"`

Use `--kind observation` for evidence that will feed the next hypothesis.

### Status

Each active goal is a line on the board (`axe bot board show`) with its
status, budget bar and next task; `/goals` shows the full scoreboard: status,
a one-line summary, the metric, the next task, what waits on the owner and
the weekly budget bars. Set the first three with an observation whose first line is a
status (`on track`, `at risk` or `off track`) and a one-line summary, and an
optional `metric:` line:

`axe goal record G --kind observation "at risk: Cost is down but no full window yet.
metric: cost/day $59 -> $125"`

Record one whenever the picture changes (each goal review, each verdict).
The latest status observation stays on the pin until the next one; without
one the pin shows the goal state and the intent's first sentence.

### Next action

An active goal always has a next action: an open H task linked to it, or a
goal-tagged wake or schedule. Activation gives each attached bot without a
goal schedule a twice-weekly `goal-review` schedule whose objective is the
review above (read the goal, judge H tasks and verdicts, record a status
observation, keep a next action); change, pause or remove it as you see fit.
A goal with no next action for 24h shows `idle` on its pin and in the web
Goals view, and its bots get one `[goal G] idle 24h` wake a day until it has
one. Code: `review_schedules`, `idle_since` and `idle_tick` in
`crates/axe-core/src/goal.rs`.

## 3. Autonomy tier

Self-start an H task (state `pending`) only if all hold:

- the intent's autonomy tier allows it,
- it is reversible,
- it fits the remaining budget,
- it is not on the project's "ask the owner first" list.

Otherwise create it with `--state escalated`, then `axe task escalate ID --class
decision ...`, post its card and add its Decide line, so it is one Go/Skip
on the owner's board: `axe tg send --task ID --buttons "Go=go;Skip=skip"
'...'`, then `axe bot board add '<one sentence>' --ref task:ID --section
Decide`. Never self-approve.

## 4. Budget

Read `axe goal show G` before creating work. The server refuses new
goal-linked tasks once a weekly budget is spent. Ask the owner to raise a
budget only with evidence of value (kept verdicts, measured delta), never just
to keep going.

## 5. Stop

Stop when any holds:

- the target is met,
- the deadline has passed,
- two consecutive verdicts were revert,
- no hypothesis is worth testing.

Then record a scorecard, `axe goal record G --kind note "<scorecard>"`:
hypotheses tried and kept, measured delta against the guardrails, attention
and cost spent. Send it to the owner as one digest item. Close with the
owner's word: `axe goal done G --why "..." --owner-ref "msg #N"`, or
`axe goal pause G` likewise.

To give a goal a better name, keep it rather than closing it and proposing a
duplicate: `axe goal rename G NEW --why "..."`. Its id, history, cost, linked
tasks, wakes, schedules and pin stay.
A name in use, a dropped goal's included, is refused; rename that goal first.

## 6. Several bots on one goal

A goal has one shared trajectory. Read it (`axe goal log G`) before
proposing a hypothesis, cite other bots' H tasks instead of duplicating them,
and count their open H tasks toward the limit of 2.
