---
title: "Runtimes from Telegram"
description: "Runtimes, their logins, routing view and in-place current-bot runtime recovery from the Telegram owner command /runtimes."
---

Paths in `crates/axe-core/src/`, `crates/axe-telegram/src/`, `crates/axe-node/src/`, `crates/axe-server/src/` or `crates/axe/src/` (a file is in one) unless noted.

**Runtimes: `/runtimes`.** A runtime is one tool (harness) set up on the
node with its own logins: one for Claude and Codex, one per provider for a
tool that takes the provider table. Telegram shows its [display name](../concepts/runtimes.md#display-names)
(default *Claude 1* for `claude-1`). A button may shorten a long name to
16 characters. The message shows the full name. `/runtimes` lists every
logged-in runtime on one line: its state (working, needs login, nearly out,
out until a time, out of credit, failing, not installed), its account meter, model limits and live runs,
with an `!` line on top for the first runtime that needs you
(`runtime_views::runtimes_text`). The meter comes from the login
(`Runtime::meter`, `harness::Meter`): a subscription login (Claude web
sign-in or setup token, a Codex ChatGPT login, Antigravity's Google
sign-in) shows its share of the week (`20% of week`) when its latest quota
report is the weekly window ([Runtimes](../concepts/runtimes.md)); an API
key or a provider key is billed per use and shows the last 7 days' spend
from axe's own cost records (`$1.84 this week`, `usage::runtime_spend`). One button per runtime (marked
`!` when it needs you), *Add runtime*, *Routing →* and *Done*; with no runtime yet,
"No runtime yet. Set up Claude, Codex, Antigravity, OpenCode or Pi to start your bots." and
one button per tool, three a row (*Log in Claude*, *Log in Codex*, *Antigravity*, *Set up OpenCode*,
*Set up Pi*: a label that would pass 16 characters is the tool's name alone) and *Done*, both from the harness rows
(`runtime_views::tools`, `telegram::runtimes_screen`). A tool whose CLI the
node has not installed gets *Install <tool>* there and under *Add runtime*
instead of a login. It adds the runtime and has the node install the pinned
CLI ("Installing Antigravity 1.5.22 on the node…"). A card follows when the
install finishes: *Log in* on success, or the reason and *Install* to try
again (see [Runtimes](../concepts/runtimes.md), Installed). A sign-in that
could not start is never offered. Every button edits
the same message in place (`Gateway::runtimes_press`); *Done* on the list,
a runtime or routing takes the keyboard away. Runtime screens themselves never
change what a bot or task runs on; *Routing →* lets the owner switch the
current chat's bot when recovering from an exhausted runtime.

- **A runtime** shows its state, its week or spend and live runs (and, on
  a runtime that holds several provider keys, one line per provider), with
  *Log in* when it needs one, *Check* when it is out of credit, *Retry now* when it is limited, degraded or has a held model (clears the limits and wakes held tasks), *Remove…*,
  *Back* and *Done* (`telegram::runtime_screen`). A runtime whose CLI is not
  installed on the node shows "Not installed." and why, with *Install* (the
  node installs axe's pinned version; then its card offers *Log in*) and no
  *Log in* or *Add provider*. While the install runs, it shows "installing".
  `axe runtimes install <runtime>` does the same from the CLI.
- **Add runtime** asks "Which one?" (the tool), then the login method
  (`telegram::add_screen`, `telegram::login_screen`). Add (login first)
  writes `<dir>/<name>/runtime.toml` under the next free name (`claude-2`)
  with its own `login_dir` (`<dir>/<name>/home`, linking the owner's
  instructions, settings and skills from the CLI's default directory, never
  its credentials). It is not listed and takes no runs until its login check
  passes (`Runtime::pending`; a second Add of that harness reuses it); then
  it shares the harness's work with the others. A chat bot whose runtime
  does not exist yet does not run: its messages wait, with no failure or
  pause, and run once a matching runtime is added
  (`crates/axe-node/src/dispatch/bots.rs`). A chat bot with no runtime gets
  the new one as its primary; if an older axe had paused it because its runs
  failed for want of a runtime, it resumes and its queued messages run once
  the login passes (`bot::edit`). An Add that does not end in a login leaves nothing
  behind: *Cancel* drops it at once (only while it is still waiting,
  `Registry::cancel_add`), and it is removed when its first login fails its
  check, or when none passed by its deadline (`login_by` in its
  `state.json`), with a card saying so. The deadline is
  `runtime::ADD_START_WAIT` (20 minutes) after the Add, moved to the end of
  each login started on it: its sealed form's expiry, or a web sign-in's
  longest wait, plus `runtime::LOGIN_MARGIN` (5 minutes) to check a login
  that came at the last moment (`Registry::login_started`). The same holds
  for `axe runtimes add` with `axe runtimes login`: the CLI has no dialog
  to cancel, so an abandoned add is removed at that deadline, or at once
  with `axe runtimes rm`.
- **Remove…** asks to confirm, saying how many runs are going and how many
  bots use the runtime as their primary (`runtime_views::remove_text`). The
  node refuses while the runtime has live runs and deletes `<dir>/<name>`
  (its stored credentials, and its login directory when that is inside); a
  login directory elsewhere, such as the CLI's default, is left in place. A
  session that ran on it starts fresh elsewhere (`Registry::remove`).

The node applies Add and Remove between picks, and they persist: the
registry directory is the state, so hand-written runtimes keep working
beside them.

**Routing and current-bot recovery.** *Routing →* shows, in one message, what
each bot runs on (its effective failover chain `primary → backup → rule fallbacks`,
the model and effort of its `bot=` rule for the active runtime whether owner- or
bot-created, and live: on its backup, on a rule fallback `fallback N`, or waiting),
what tasks run on per label (the default rule and each `label=` rule, as their ordered
`use` lists; the task-work rules bots added for their own work, each with its
owner (`#7 bot:axe-os label=writing,owner=bot:axe-os · ...`); other rules are
counted), and what would wait if a working runtime ran out
(`routing::Routing`, `runtime_views::routing_text`).

To recover the current chat's bot when its runtime is exhausted—without
invoking any model—tap *Change `<bot>`…* on the Routing screen (or reach it in
five taps from a login-ready card: *Routing →* → *Change `<bot>`…* →
*Change primary* / *Change backup* → runtime → *Confirm switch*). The server
handles every callback directly via the owner-authenticated `Axe::bot_edit`
path (`Gateway::runtimes_press`):

- **Scope:** changes only the current chat's bot (`primary` or `backup`, or
  *Clear backup*). Primary and backup are the first runtimes of the bot's
  `bot=<name>` rule, so changing either edits that rule
  (`rule::put_bot_target`); a [`channel=` rule](../concepts/runtimes.md) that
  wins for this chat, task routing rules and other bots stay intact.
- **Ready runtimes and fresh node health:** pickers list only healthy runtimes
  on the bot's node. When the node report is stale (> 60 s old), switching is
  blocked with a *Refresh* button until a fresh report arrives. Confirmation
  re-validates runtime health before applying.
- **Active runs and sessions:** changing primary is refused while the bot has
  an active run (wait or send `/cancel` first); changing backup is allowed
  while a run is active. Switching primary clears the bot's sessions so the
  next run starts fresh (bot notes carry over); queued messages resume
  automatically once a ready runtime is available. Switching backup keeps
  stored primary sessions intact; failover to backup (and later return to
  primary) each start a fresh session with notes preserved. Switching does not
  unpause a paused bot.
- **Other routing changes:** to change task routing or other bots, tell a live
  bot in free text ("give tn-cos Codex 1 as backup") or use
  [Axe (macOS)](desktop.md#routing), `axe bot set` or `axe rule` (see the bot protocol's "Routing (free text)",
  `crates/axe-core/src/bot_protocol.md`).

**Cards.** When [server notices](../concepts/notifications.md#server-notices)
include Telegram (the default), the ops bot (`axe bot channel telegram set BOT --ops`, default
the oldest connected channel; see [Telegram](telegram.md)) sends
you one card when a runtime needs a login or is out of quota (the result
of a login you started goes to that chat instead; see below), saying what
moved and what waits meanwhile, with *Log in*, *Routing →* (when something
waits) and *Runtimes* (`Gateway::runtime_alert`, `runtime_views::alert_text`).
With several nodes the card names the node ("Claude 1 on mac is out until
Sun 05:00."), lists only bots that may run there and closes when that node's
runtime works again. Its buttons, and those of the screens they open, act on
that node too (`Axe::on_bot_node`): *Retry now* on the card of `mac` asks
`mac`, and the card stays open when `mac` is offline or refuses. *Add runtime*
there adds one to that node and leaves the runtimes of a bot on another node as
they are. `/runtimes` itself shows the node its bot lives on.
[Claude model limits](../concepts/runtimes.md) follow the account meter and
get their own cards. *Retry now* clears the login's model holds as well.

A weekly quota at or above 80% (`routing::NEARLY_OUT`) sends one *nearly out*
card per runtime per quota window: the node raises it once per window
(`runtime::nearly_out_window`, `Registry::set_quota`) and the server skips it
while that window's card is open. When the runtime works again its card is
edited to "Claude 1 works again." (with several nodes, "Claude 1 on mac works
again.") and loses its buttons; a nearly-out card
is edited the same way when its window resets, and a removed runtime's
card says it was removed (`telegram::runtime_cards`,
`telegram::close_runtime_card`). *Retry now* on a limited or degraded card
closes it that way at once when the node takes the retry, with no new
screen; a refused retry answers why and the card stays. A press on a card
that is already closed only answers that it is closed. Nearly out is the week's only: a runtime
billed per use gets none.

**Out of credit.** A provider that refuses for lack of prepaid credit (HTTP
402) puts the runtime *out of credit*: limited with no end time, so its work
moves or waits as for any runtime that is out, and it never lapses on its
own (`Registry::mark_run`). One card goes out on the first 402: "Claude 2 is
out of credit. Top up, then tap Check." with *Check* and *Runtimes*. *Check*
runs the runtime's login check now (`Axe::runtime_check`, the node's
`Registry::check_now`); a passing check ends it and edits the card to
"Claude 2 works again.", a failing one replies that it is still out. On a
runtime that holds several provider keys only that provider's login is out
("OpenCode 1: DeepSeek is out of credit."), and the runtime keeps working
on the others.

**Logins from Telegram.** *Log in* offers the runtime's login methods
(`runtime::login_methods`); to log a working runtime in again, use the
[portal](runtimes-from-the-portal.md), [Axe (macOS)](desktop.md#runtimes) or
`axe runtimes login`:

- **Claude Code.** *Sign in on web*: the node runs `claude auth login` with its
  stdin kept open, relays the claude.ai link, and the code the page shows
  comes back in a sealed form and goes to that stdin (`Runtime::device_login`,
  `sealed::Desk::relay_code`); a passing login removes a stored token or API
  key, which would hide it. A login still running two minutes after its code
  (the CLI asks again for a code it cannot use, such as one missing its
  `#...` part) is stopped and fails, with a card, and a new sign-in can start
  (`runtime::DEVICE_CODE_WAIT`); one that never gets a code is stopped after
  an hour (`runtime::DEVICE_LOGIN_MAX`). Starting a sign-in of the same
  runtime while one waits gives back the one that waits (its link, and a
  new form for its code), not a second login (`sealed::Desk::device_login`). Or *Paste token* (a `claude setup-token` token) or *Paste API key* arrives in a
  sealed form (see [Sealed forms and messages](../concepts/sealed-forms.md)). It is kept as `<name>/login/CLAUDE_CODE_OAUTH_TOKEN`
  or `ANTHROPIC_API_KEY` (0600) and set in the runtime's environment, where it
  takes precedence over the login directory.
  Or *Other provider…* (shown while a provider-table row has an
  Anthropic-Messages endpoint, `runtime_views::other_provider`): one button
  per such row (DeepSeek, OpenRouter) and *Other…* (any Anthropic-compatible
  base URL), then OpenCode's key screen and sealed form for that provider's
  key (`telegram::provider_screen`, `telegram::key_screen`); *Back* returns
  to the login methods. The key replaces the runtime's login like any
  other, Claude Code reaches the provider with it as a bearer token (see
  [Runtimes](../concepts/runtimes.md), Providers), and the card says "Claude 2
  is ready with DeepSeek (deepseek-flash)." (see Models, below). A
  rule names the provider to use it (`claude-code:deepseek/deepseek-flash`);
  bare Claude rules keep to Anthropic logins.
- **Codex.** *Paste API key*: the key arrives in a sealed form and goes to `codex login
  --with-api-key` on stdin. Or *Device code*: `codex login --device-auth` runs on the
  node, and its link and code are relayed to the owner.
- **OpenCode** (a runtime that holds one key per provider). *Set up
  OpenCode* (or *OpenCode* under *Add runtime*) adds `OpenCode 1` and asks
  which provider first, one button per provider-table row it takes, three a
  row (DeepSeek, OpenRouter, OpenAI, Anthropic, Google Gemini), then
  *Other…* on its own row (`telegram::provider_screen`); no provider comes
  first. The provider's screen says where to get a key, and *Paste API key*
  sends a sealed form with one field, that provider's key (`runtime_login`
  with `--provider`). *Other…* takes any OpenAI-compatible server:
  *Paste URL + key* sends one sealed form with its base URL (`https://`, or `http://`
  to `localhost` on the node; `provider::check_base_url`) and its key. The node stores it,
  rewrites the runtime's `opencode.json` and checks the key at once with the
  provider's free key check. The card says "OpenCode 1 is ready with
  DeepSeek (deepseek-flash)." or "OpenCode 1: the DeepSeek key didn't work.
  The check said: … Nothing was added.": a key that fails its first check is
  dropped (`Registry::check_login`), and a runtime with no other key is
  removed, as for any Add. A working OpenCode runtime's screen has *Add
  provider* while a provider it does not hold is left: the same provider
  and key screens, and a failed key's card offers *Try again* for that
  provider. *Cancel* drops a runtime that never logged in.
- **Pi** works the same way as OpenCode (*Set up Pi*, `Pi 1`, the same
  provider and key screens); the node rewrites the runtime's Pi
  `settings.json` instead.
- **Antigravity.** *Google sign-in* is its only login (no API key, no other
  provider): the node runs `agy acp --login` in the runtime's own home, relays
  the accounts.google.com link, and you sign in with your own Google account
  (AI Pro or Ultra), then paste the code the page shows, or the full URL of
  the page you land on, into the sealed form; it goes to that login's stdin,
  as for Claude's web sign-in (same two-minute and one-hour limits). The
  login is then checked with `agy usage --json`, and the card follows. One
  Google account serves one person's runtimes: Google's terms forbid sharing
  an Antigravity entitlement between users.

One login attempt sends one sealed form: a new form for a runtime's login
closes the one an earlier attempt left open (`Forms::supersede`), so the
chat keyboard keeps only the new button. `axe runtimes login <runtime>
--method device --bot <bot>` from the CLI works like the buttons: the bot
sends the owner the sign-in link and instructions (and the form, when the
page shows a code), and the CLI prints the same text, starting with who
sent it.

**Models.** A runtime stores no model of its own: routing rules choose
models. A provider login runs its row's default model (`provider.rs`
`default_model`) when a rule names none, and the ready card says which,
then "For another model, tell me which (e.g. "run research tasks on
OpenCode 1 with model X")." The owner asks the bot, which adds a rule
(`axe rule add --use opencode:openrouter/openai/gpt-6.2-sol`). *Other…* has
no default model, so its card says "It has no default model: tell me which
model to run on it". Ready cards have no model buttons.

A login made this way is checked at once (`runtime::Registry::check_now`)
and the outcome comes as a card: ready for all bots and tasks (and whether
anything uses the runtime yet), or what the check said
(`runtime_views::alert_text`). That card, and the one saying an added
runtime got no login in time, comes in the chat you started the login from,
from that bot, even with server notices set to Desktop only.
The server keeps the chat in memory (`Gateway::login_started`). After
a server restart the result follows the server notice setting. A
runtime that needs a login is also rechecked every few minutes
(`runtime::PROBE_EVERY`).
