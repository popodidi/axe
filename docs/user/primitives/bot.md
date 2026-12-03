---
title: "Bot"
description: "A persistent agent identity with one session, woken by messages, schedules and task events."
---

A bot is an agent that stays. It has a name, a project, an identity and a
code of conduct, and one agent session that is resumed on every wake. Wakes
come from the bot itself, named cron schedules, task-event subscriptions and,
optionally, Telegram messages. A bot keeps notes and its own board: the
lines it writes for you, with what needs your decision first. Heavy work it hands off to [tasks](task.md).

## When to use it

- [Level 1](../levels/level-1-delegation.md): a chief of staff that turns
  your requests into tasks, follows them up and brings back only decisions.
- An owner for a domain (ops, a product area) that should react to events,
  not wait for you to ask.

## Main commands

| Command | What it does |
|---|---|
| `axe bot add --file bot.json` | Create a bot: `name`, `project`, `agent`, `identity`, `conduct` |
| `axe bot wake NAME --now --note TEXT` | Wake it with a message (`--in`, `--at` for later) |
| `axe bot inbox NAME` / `axe bot wake rm ID` / `axe bot wake set ID --in 4h` | List its queued wakes, cancel one, change one's time or `--note` |
| `axe bot schedule add SCHEDULE --bot NAME --cron … --objective … --why …` | A recurring wake |
| `axe bot subscribe NAME --why …` / `axe bot watch ID --bot NAME --why …` | Wake on task, service or routine events, or on one task |
| `axe bot show NAME` / `axe bot log NAME` / `axe bot show NAME --notes` | State, history, notebook |
| `axe bot board show` | What the owner should see (`--bot NAME`) |
| `axe bot set NAME …` | Change identity, conduct, repos or runtime (with `--why`) |
| `axe bot pause` / `resume` / `stop` | Control its runs (also Telegram `/pause`, `/resume`, `/stop`) |
| `axe bot reset NAME` | Operator only: clear its agent session so the next run starts fresh |

Telegram owner commands (`/status`, `/node`, `/cost`, `/runtimes`,
`/board`, ...) are answered by the server without waking the bot. Each one is
recorded in `axe bot log NAME` as a `command` event with the command name
only, never its argument.
Links to the web portal in Telegram (command replies, goal and task links
on the board pin, a form's task) appear only with `[telegram] web_login` on;
off, the default, none do. Blob links and sealed form buttons are not portal
links. One gate: `Gateway::new` in `crates/axe-telegram/src/telegram.rs`.
The server acknowledges each accepted owner message with a 👀 reaction, and
while a bot works on it the chat shows Telegram's `typing` status. With
`[telegram] thinking_status = true` (off by default), the owner's private
chat also shows a shimmering status line from the moment the message
arrives until the bot's next message there or the end of its run: one word,
"Thinking…" first, then another every few seconds. With `[telegram]
thinking_activity = true` (off by default) it adds a second, italic line
with what the run is doing now, as on the portal's bots list (for example
"Bash: cargo test", cut to 60 characters with "…"), and a turning braille
spinner before the word ("⠋ Thinking…", a frame every half second; it stops
turning if Telegram rate-limits the chat). If the run ends
without sending a message there (for example it only edited a card), the
line does not just vanish: the server replies "Noted" to the owner's
message, silently. The server adds no 👀
reaction in any chat. Groups get `typing` only, and a client without draft support shows
`typing` only. See `TgBot::accepted` and `typing_loop` in
`crates/axe-telegram/src/telegram.rs`.

The bot protocol (runs, wakes, memory, authority, Telegram) is built in;
bundles in the [store](store.md) only add opinions.

## Example

```sh
cat > bot.json <<'JSON'
{
  "name": "ops",
  "project": "web",
  "identity": "You are ops, the owner's chief of staff for the web project.",
  "conduct": "Turn requests into tasks with an Outcome and a Verify. Follow them to done. Escalate only decisions."
}
JSON
axe bot add --file bot.json
axe bot wake ops --now --note "Queue a task to document the dev loop in web"
axe node
```

More: [Routines, bots and goals](../concepts/routines-bots-goals.md), the
[bots design](../../../docs/design/bots.md) and
[runtimes from Telegram](../guides/runtimes-from-telegram.md).
