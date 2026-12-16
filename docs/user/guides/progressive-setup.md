---
title: "What to set up next"
description: "The setup checklist (node, runtime, bot, Telegram), its Get started section in the portal's Settings and the prompts where something is missing. No wizard: set up only what your goal needs."
---

The store works on a fresh `axe mono` with nothing set up; tasks, routines
and services each need a bot to own them. More unlocks step by step, and
only the steps you need (store doc
`harvis/docs/decisions/axe-channels-and-cloud-login.md` §3.6):

| Step | Unlocks | Set up in |
|---|---|---|
| Node | services, and running anything | `axe mono` (or `axe node`); more nodes from **Nodes** → **Add node** ([Nodes from the portal](nodes-from-the-portal.md)) |
| Runtime | running tasks, routines' tasks, bots | **Settings** → **Runtimes** ([Runtimes from the portal](runtimes-from-the-portal.md)) |
| Bot | tasks, routines and services (each owned by a bot), an agent that works on its own | **Bots** → **New bot** ([Bots and Telegram from the portal](bots-from-the-portal.md)) |
| Telegram | chatting with a bot from your phone (optional) | the bot's **Settings** tab |
| Give work a bot | shown only while open work has no bot owner (from an earlier release) | `--owner bot:<name>` on each item |

There is no wizard and no pre-made bot: a task queued before any runtime
is ready waits for one, and a bot works through the portal and the CLI
without Telegram.

## The checklist

`GET /api/setup` derives each step on every call from what exists (the
node's link and last report, the runtimes, the bots, their channels;
`crates/axe-core/src/setup.rs`). A step is:

- `done`;
- `todo`: the next thing to do for what it unlocks;
- `blocked`: a step it `needs` is not done yet (no runtime before a node);
- `attention`: it worked and broke: a runtime that needs a login again or
  is out of quota, a Telegram channel in error, a node that stopped
  reporting.

In the terminal, `axe mono` prints the checklist once its node is online,
and `axe setup` prints it any time (`axe setup --json` for the API's JSON):

```sh
axe setup
# [x] Node               done: node online
# [ ] Connect a runtime  todo: claude CLI not installed; unlocks run tasks, routines, bots
# [ ] Create a bot       todo: create the first bot: `axe bot add cos` (cos, chief of staff, is the suggested name); unlocks tasks, routines and services (each owned by a bot), agent that works on its own
# [-] Connect Telegram   blocked (needs bot); unlocks chat from Telegram
```

The only thing stored is whether the first-onboarding hint is over
(`start_panel`), in `setup.json` next to the database.

## Get started in Settings

The portal's **Settings** opens with a **Get started** section
(`web/components/dashboard/start-panel.tsx`): the steps above, each once
and each on one line (node, bot, runtime, Telegram, and *Give work a bot*
when the server lists it), with a thin progress bar (`2 of 4 done`) while
steps remain. One step is the next step:
the first that needs attention, else the first still to do. It says what it
unlocks and has the one action: *Create a bot* opens Bots, *Add runtime*
opens the Runtimes section's Add runtime dialog
([Runtimes from the portal](runtimes-from-the-portal.md)). Other open steps
have a *Set up* or *Fix* link; a done step has a quiet link to its place
(*Nodes →*, *Bots →*), shown on hover. Any open step can be done first; the
store and docs work with none of them.

The portal says each step in a few words (`stepDetail` in
`web/lib/setup.ts`): counts instead of every name (`3 bots`, `2 runtimes
ready`) and no terminal commands; `axe setup` in the terminal shows the
server's full text. Once every step is done, Get started is one quiet line
(`All set · 4 of 4 done`) with no progress bar and *Show steps* to open the
list again.

On first onboarding, while a step is still open, every view shows one quiet
line pointing to Settings. Opening Settings, or hiding the line, ends it for
this axe (every browser); after that the checklist is only in Settings.

## Prompts where something is missing

Each surface says what it lacks where you hit it, with the one action:

- A pending task, while no runtime is ready: "Waiting for a runtime:
  **Connect a runtime**" on the task and above the task list. A
  runtime that broke names itself (`claude-1 needs login`) with **Fix in
  Runtimes**. The prompt goes away once a runtime is ready.
- **Routines**, while no runtime is ready: routines still fire on time, and
  their tasks wait until a runtime is connected.
- **New bot** with no runtime ready: the runtime step is inside the dialog
  (add any tool, install its CLI, log in).
- A bot with no Telegram channel, or one in error: a line on the bot
  pointing to its **Settings** tab; the bot keeps working through the
  portal and the CLI.
- A channel that stops (its token cannot be read) also sends the owner one
  message through any other working bot. A runtime that needs a login
  already does (its runtime card).
