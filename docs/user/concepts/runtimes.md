---
title: "Runtimes"
description: "A runtime is a harness plus its logins on the node: one per provider. Claude, Codex, Antigravity, OpenCode and Pi."
---

Paths in `crates/axe-core/src/`, `crates/axe-telegram/src/`, `crates/axe-node/src/`, `crates/axe-server/src/` or `crates/axe/src/` (a file is in one) unless noted.

**Runtimes.** A runtime is a harness plus its logins on the node
(`runtime.rs`): one login per provider, and a login is never shared between
runtimes. Claude and Codex hold exactly one login. A node runs only the
runtimes in its registry, `[runtimes] dir` (default `runtimes` next to the
config file, `~/.config/axe/runtimes`): with none, its queued tasks and bot
wakes wait (the node logs "claims held: no runtime", and `axe setup` shows
the runtime step to do); a CLI or login on the node host is never picked up
by itself. Runtimes are each node's own: a bot uses only those of its
allowed nodes ([Node binding](../reference/api.md#node-binding)). Each `<dir>/<name>/runtime.toml`
names its `harness`, the `agent` template that drives it, or both
(default agent: the harness's built-in agent, `claude` or `codex`; default
harness: the agent's; see [Configuration](../reference/config.md)). An agent
with no harness (a plain command, such as the starter `stub`) is a runtime
with no login and no probe. Each also takes a
`login_dir` (the CLI's own default, `~/.claude` or `~/.codex`, is adopted in
place: the node only sets the harness row's `login_env` variables,
`CLAUDE_CONFIG_DIR` or `CODEX_HOME`, for any other directory and never
touches the login; `harness.rs`), `plan` and `disabled`.

## Display names

To tell logins apart, open **Settings → Runtimes**, find the runtime on
its node and choose **Edit name** (in Axe (macOS): **···** → **Rename…**). Save a new name or leave the field
empty to restore the default. Only the owner can do this. From the CLI,
use the same command to set or replace a name and `--clear` to remove it.

```sh
axe runtimes name claude-2 "Claude team@example.com" --node west
axe runtimes list --node west
axe runtimes name claude-2 --clear --node west
```

Use 1 to 80 characters on one line. Spaces inside the name are fine.
Choose text you can share with everyone who can read runtime reports.
The node stores it in `<dir>/claude-2/display-name` beside `runtime.toml`.
Another node can give its own `claude-2` a different name. The id stays
`claude-2` in commands, rules, `--agent`, `--use`, labels such as
`runtime:claude-2`, sessions and usage history. Running work continues.
Editing requires a server and node at protocol 6 or later. Older clients
keep showing the default.

## Choosing a login

Each `axe rule add --use` entry takes
`TARGET[:MODEL[:EFFORT]]`. A harness such as `codex` picks its least-used
healthy runtime, breaking ties by name. A runtime name such as `codex-2`
selects only that login, even if another login is idle. The node tries
entries in order. For example, to prefer Codex 2 for code fixes, then
Codex 1, then any eligible Claude Code runtime, use

```sh
axe rule add --match label=code-fix --use codex-2:gpt-6.3-astra:high --use codex-1:gpt-6.3-astra:high --use claude-code:claude-opus-5-5:high
```

Check names with `axe runtimes list`. The server checks a runtime against
the last node report and validates its model and effort for that harness.
A bot or owner match uses that bot's allowed nodes. A shared rule may name a runtime
reported on any node. If a name also names a harness, the harness wins.
A missing, unhealthy, quota-limited or provider-ineligible runtime skips to
the next entry. `axe rule explain --task 42` shows the selected entry and
runtime from the last report, including why earlier entries were skipped.
The node checks health and load again when it claims the task.

**Per node.** Each node has its own runtimes. A `--use` entry may name one
(node, runtime) tuple as `node/runtime[:model[:effort]]`; a bare harness
entry stands for every runtime of it on the bot's allowed nodes, in allowed
order. Work runs on the first usable tuple, so this tries `mac`'s Claude 1,
then any Codex runtime on the bot's nodes:

```sh
axe rule add --match bot=ops --use mac/claude-1:claude-opus-5-5:medium --use codex:gpt-6.3-astra:high
```

A tuple on a node outside the bot's allowed nodes is refused.

**Per channel.** `--match channel=axe_chat|telegram|background` matches a bot's
runs by where the conversation is. With `bot=<name>` it is that bot's; alone,
every bot's. This runs `ops`'s axe chat on `mac` while it can, else on `vm`, and
keeps its Telegram and background runs on `vm`:

```sh
axe rule add --match bot=ops --match channel=axe_chat --use mac/claude-1 --use vm/claude-1
axe rule add --match bot=ops --match channel=telegram --use vm/claude-1
axe rule add --match bot=ops --match channel=background --use vm/claude-1
axe rule explain --bot ops --channel axe_chat
```

A rule with both keys beats `bot=ops` alone (more keys win); `bot=ops` and
`channel=telegram` alone tie, so `--priority`, then the newer rule, decides.
A bot's primary and backup (`axe bot set --agent`, `--backup`) show and edit
only its bare `bot=ops` rule, also when a channel rule names other runtimes. A
rule for the bot and one of its repos (`bot=ops`, `repo=web`) decides all its
runs: while there is one, both flags are refused and name it. `axe rule explain --bot ops` with no `--channel` shows that
rule and names the channel rules beside it; `--context telegram:<chat_id>`
shows one context's next run. Before going back to an axe release without this
key, remove the `channel=` rules: it cannot read them.

`axe rule explain --bot ops` lists every tuple with its status and the
chosen one ([Tuple routing](architecture.md)).

For a single task, `axe task add --owner bot:ops --title "Check logs" --agent codex-2`
accepts a runtime reported on the owner's node or a configured agent.
A task pin overrides the rule order. If the pinned runtime is unhealthy,
the node can use a healthy sibling with the same harness and provider logins.

If no entry is ready, the task waits for a runtime to recover (run refunded). When the listed harnesses have runtimes
but none will recover on its own (each needs a login or is disabled), the
task runs on the least-used healthy runtime of another harness with that
harness's defaults, and the run's rule reads `rule:N (...) failover (...)`
(`Dispatcher::failover` in `dispatch.rs`). A task pin stays on its harness.

A task normally resumes its stored session on the same healthy runtime.
Changing a selection rule alone keeps the session. If the task has its own
`--use` list, the session can resume when **any** entry fits its runtime,
even a later fallback. A compatible model or effort change applies on resume.
If no entry fits, the node picks a fresh session in the same worktree,
keeping local commits and uncommitted changes. The usual fallback and wait
rules still apply. A legacy `--agent` pin takes precedence until you clear
it with `axe task set ID --no-agent`. Sessions recorded before runtimes
resolve to the runtime on the default login.

Quota, credit, login and provider failures
(`failure.rs`) mark the runtime limited, needs_login or degraded
(`<name>/state.json`). A used-up quota limits it until the reset its CLI
names (Claude Code's `resetsAt`, Antigravity's "Resets in 28h13m47s"), an hour
when it names none.

A provider can report an empty prepaid balance with HTTP 402. Claude Code
also reports it as a `billing_error` assistant message followed by a failed
API result, even with HTTP 400. A plain 400 stays a task error. The runtime
is *out of credit* with no end time. On a runtime that holds several provider
keys, only that provider's login is out. Work moves to the next usable entry
in the rule when one is available.

After topping up, tap *Check* on the card or run `axe runtimes retry <runtime>`.
*Check* clears the hold if the login check passes. For a Claude Code API key,
`claude auth status` can pass with an empty balance, so checking before
topping up can lead to another failed run and a new card. Background login
probes never clear this hold. The CLI retry clears it without a probe.

A working runtime whose latest account quota report
says `rejected` with a reset still ahead is limited until that reset before
any run fails on it (`runtime::quota_hold`, applied by `Registry::tick`; a
retry clears that report too). A needs_login runtime is probed with `claude auth
status` / `codex login status` until it passes; a runtime on a provider
key is probed with that provider's free key check instead (see Providers). A runtime with no
`state.json` yet (never checked) needs its login probe to pass before it
takes a run (no card); one that never passed a login and never failed a run
shows as "not logged in". The node reports each
runtime's state, last failure, quota and meter with its admission report,
never a login directory or credential: the meter (`harness::Meter`) is the
week's share for a subscription login, the last 7 days' spend
(`spend_7d`, added by the server from its cost records) for an API key or
provider key, or none. The quota report comes from the harness
(`harness::QuotaSource`): Claude Code's `rate_limit_event` in the run log;
Codex's `rate_limits` in the session rollout under its login directory
(`sessions/YYYY/MM/DD/rollout-*-<thread_id>.jsonl`, the thread from the run
log's `thread.started`: `codex exec --json` prints none;
`runtime::quota_from_codex`); Antigravity's `agy usage --json`, which the
node runs in the runtime's home after each run (`Registry::start_usage`,
`runtime::quota_from_agy_usage`). Of the windows a report holds (Codex:
5-hour and weekly; Antigravity: each model group's 5-hour and weekly) the
node keeps the most used, so a used-up window holds the runtime as Claude's
does. `axe runtimes list`, `GET /api/runtimes` and the
Telegram owner command `/runtimes` show them (with several nodes, `axe
runtimes list` shows every enrolled node's, grouped under `== node ID`,
and `--json` gives `[{"node", "connected", "runtimes"}]`; `--node ID` shows
one; a bot's `/runtimes` shows and manages its own node's).
When a runtime becomes limited, needs a login or reaches 80% of its weekly
quota, the owner gets a [server notice](notifications.md#server-notices)
in Axe Desktop, [Telegram](../guides/runtimes-from-telegram.md) or both. The web
portal's Settings → Runtimes manages them without Telegram
([runtimes from the portal](../guides/runtimes-from-the-portal.md)).

**Claude model limits.** A subscription can limit one model family separately
from the account's five-hour and weekly windows. The node learns a limit's
name when a run claims its scope. Other models can then report its share by
scope ID. Unknown IDs stay hidden and never block work. A warning at 99%
still allows runs. A rejected model window holds that family on that login
until the reported reset, even when extra usage lets the current run finish.
The node never stops a live run for this. A rejected account window still
holds every model on the login.

The account meter comes first, followed by each known model's share and
reset when reported. Each model has its own nearly-out (80%) and out notices,
once per window. The node keeps the learned names and holds across restarts.

**Retrying a limited runtime.** A limit or degraded state ends by itself at its
end time. When the owner knows it is over sooner (a quota the provider
already lifted, or one a multi-account proxy in front of the runtime never
really had), `axe runtimes retry <runtime>` (`POST /api/runtimes/<name>/retry`,
*Retry now* on the runtime's screen and limited card in `/runtimes`) sets the
runtime back to ok and clears its model holds at once, in the node's memory and in `state.json`, and
wakes the tasks held "for a healthy runtime" so they are claimed on the next
pass. It does not run the login probe, and a runtime that needs a login is
refused (log it in instead). The last failure stays on record, and a
runtime that fails again is marked again.

**Installed.** The node installs each runtime's CLI itself, at the version
axe pins. Each harness row pins its CLI (`Harness::cli`, `harness_cli.rs`): a
source, and the version axe was verified with. The source is an npm package
(Claude `@anthropic-ai/claude-code`, Codex `@openai/codex`, OpenCode
`@opencode/cli`, Pi `@earendil-works/pi-coding-agent`) or, for Antigravity,
Google's release manifest plus the pinned version's archives (sha512
checked). That version's `MAJOR.MINOR` is the runtime's **line**: a stable
release of the same line at or above the pinned version is compatible
(Claude 2.1.x from 2.1.332, Codex 0.173.x, Antigravity 1.5.x from 1.5.22,
OpenCode 2.4.x from 2.4.3, Pi 1.7.x). A breaking line is another harness
row; patches never are.

- **Where.** `cli_dir` (default `~/.local/state/axe/clis`; `$AXE_CLI_DIR`
  wins) holds `<harness>/<version>/` per installed version and
  `bin/<bin>`, a link to the current one, which `axe node` puts first on
  its `PATH` at start (after an app bundle's `Contents/Resources/bin`, if
  bundled). Every run, login and probe finds the node's own copy first.
  `axe node` also installs shell startup wrappers under `shell/` (setting
  `ZDOTDIR` for `zsh`, and wrapping `BASH_ENV` when set) so subshells keep
  those directories first on `PATH` even after sourcing the user's
  `~/.zshenv` or other startup files. The node keeps the current version
  and the one it replaced, and removes older ones.
- **Which copy runs.** The first `bin` on the `PATH` (the node's copy first)
  runs when its `--version` is in the line. A hand install in the line is
  used as it is, and so is a program that prints no version (a wrapper or a
  test stub). A copy outside the line is never used: the node installs the
  pinned version in front of it.
- **When it installs.** The node checks with every report. A runtime whose
  CLI is missing or outside its line reports `not_installed`
  (`runtime::NOT_INSTALLED`, never stored, not healthy) with the reason in
  `install`. The node then installs the pinned version in the background
  and reports `installing` meanwhile. When the install finishes, a card goes
  out: *Log in* for a runtime that needs one. A failed install (offline, Pi
  without Node.js, a sha512 mismatch) leaves the runtime `not_installed`, with the
  failing step as its reason. The node does not retry it on its own: it
  tries again on *Install* (`/runtimes`), `axe runtimes install <runtime>`,
  or the next node start.
- **Upgrades** happen only when someone runs `axe runtimes upgrade
  [RUNTIME]` (every runtime's CLI when no runtime is named). It installs
  the latest stable release in the line (from the npm registry, or
  the manifest's release when it is in the line), prints `claude-code:
  2.1.332 -> 2.1.337` or `already the latest in its line`, and never leaves
  the line. Operators who want regular upgrades schedule that command
  themselves (a routine). A pin bump, which can be a new line, ships as an
  axe release; the node then installs it for any runtime whose CLI falls
  outside the new line.
- **Self-update stays off**, because axe pins the version. Claude gets
  `DISABLE_AUTOUPDATER=1` and Antigravity `AGY_CLI_DISABLE_AUTO_UPDATE=true`
  (`Harness::cli_env`, on every launch). OpenCode's config sets `update:
  disable`, and Pi runs `--offline`.

**Without Node.js** (macOS does not come with it) only Pi cannot be installed:
it is a JavaScript program and needs Node.js to run, and its install says so.
Claude, Codex and OpenCode are ready programs inside their npm packages. When
npm is not on the node's `PATH`, the node downloads the package for its
platform (macOS or Linux, arm64 or x64) from `registry.npmjs.org` over HTTPS,
the one npm would pick (`Cli::native`), and unpacks it as published. It refuses a
download whose sha512 is not the one the registry lists, and a failed or
cut-short one leaves nothing behind. Versions, upgrades and removal work the
same. A node with npm keeps using npm, and an existing install stays as it is.

`GET /api/runtimes` shows each harness's CLI under `clis` (state, version, whether it is the node's
own, the line, and the last install or upgrade), and each runtime's under
`cli`. `axe runtimes list` shows the version (`cli 2.1.332`).

**Providers.** A provider is who serves and bills the model; the provider
table holds one row each (`provider.rs`: `deepseek`, `openrouter`, `openai`,
`anthropic`, `google`, and `other`), with the variable the key is read
from, the key's format, a free key check (`GET` with the key as a bearer,
or in a header such as Gemini's `x-goog-api-key`: 200 is a working key, 401
or 403 a wrong one, and 400 for Gemini), its default model (run when a
rule names none), and the harnesses that can use it. `other` (*Other…*) is
any OpenAI-compatible server the owner names by its base URL, kept beside
the key (`<name>/login/OTHER_BASE_URL`); its key check is `<base>/models`
(`<base>/v1/models` on Claude Code's Anthropic-compatible URL), and it has
no default model, so a rule names its model. `openai`, `anthropic` and `google` are for OpenCode and Pi; Claude
takes an Anthropic key as its own API key login; `axe runtimes add --help`, `axe runtimes login
--help` and `axe rule add --help` list the harnesses and providers from
these rows. A harness row says which providers it takes
(`Harness::providers`): Claude takes Anthropic by its own logins, or the key
of one row with an Anthropic-Messages endpoint (`anthropic_url`) or of
`other`; Codex takes OpenAI only. `axe runtimes login <runtime> --method api_key --provider <id>
--bot <b>` sends the owner a sealed form for that provider's key
(`sealed::Target::Runtime` carries the `provider`; a harness that does not
take it is refused before the form is sent, and again by the node). The key is
kept as `<name>/login/<VAR>` (`DEEPSEEK_API_KEY`) and checked at once with the
key check, which is also the runtime's probe. On Claude a provider login
replaces the last login like any other, and the run gets
`ANTHROPIC_BASE_URL`, the key as `ANTHROPIC_AUTH_TOKEN` (a bearer), the row's
default model as `ANTHROPIC_MODEL` (a rule's model wins over it as
`--model`; without it Claude Code's own default, its Opus alias, would run
the row's Opus tier), the row's model per tier (`ANTHROPIC_DEFAULT_*_MODEL`,
`CLAUDE_CODE_SUBAGENT_MODEL`) and an empty `ANTHROPIC_API_KEY`, never an
Anthropic credential (`Runtime::env`). A rule's model that is none of the row's tier models
(`claude-code:openrouter/deepseek/deepseek-v4-flash`) takes every tier, so
Claude Code's background and subagent calls stay on it
(`runtime::tier_env`). From Telegram this login is *Other provider…*
under Claude's login methods (see
[runtimes from Telegram](../guides/runtimes-from-telegram.md)). A harness that takes the provider table keeps one key per
provider: a new key replaces only its own provider's. Each key's last check
is kept per provider in `state.json` (`providers`) and reported with the
runtime (ids and states only).

**OpenCode.** The `opencode` row runs OpenCode 2 (npm `@opencode/cli`,
verified on 2.4.3: `Harness::cli`) as `opencode run --standalone
--format json --auto --title axe -s ses_<session> <prompt>`: a private
server per run, and `-s` creates the session on the first run and resumes it
after. It takes the provider table (`deepseek`, `openrouter`, `openai`,
`anthropic`, `google`, `other`): one key per provider, each checked by its key check, which is also the probe. A runtime
keeps everything OpenCode writes under its own login directory through the
four XDG variables (`config`, `data`, `state`, `cache` under
`<dir>/<name>/home`), shares nothing with `~/.config/opencode`, and axe
writes its `config/opencode/opencode.json` (`harness::ConfigFile`): the
first held provider's row default (`deepseek/deepseek-flash`), each held
row's default declared under its provider, `other` as an
`@ai-sdk/openai-compatible` provider on its base URL, and
`"update": "disable"`, never a key; it is rewritten when a key is added or
dropped and when the node loads the registry. Before a run whose rule names
a model, that model is declared under its provider too
(`Runtime::write_config_for`): OpenCode refuses a model its catalog does not
list yet, and an `other` model is known only from the rule. Keys reach OpenCode as
environment variables (`DEEPSEEK_API_KEY`), where its built-in providers read
them. A bot's system prompt goes in `OPENCODE_CONFIG_CONTENT` as an
`instructions` file and the run's inbox hook plugin (owner messages
mid-run, see [bots](../primitives/bot.md)) as a `plugins` entry
(`Harness::bot_env`, `Harness::hook_plugin`), and a rule's effort as a model
variant (`-m deepseek/deepseek-flash#high`). Failures come from its `error`
line: 401 is a login failure, 402 out of credit, 429 and 5xx an unavailable
provider (`failure::opencode`). OpenCode keeps sessions in its own database,
so retention prunes no transcripts for it.

**Pi.** The `pi` row runs Pi (npm `@earendil-works/pi-coding-agent`,
verified on 1.7.0: `Harness::cli`) as `pi --mode json -p --no-approve
--offline --session-id <session> <prompt>`: `--session-id` creates the
session on the first run and resumes it after, `--no-approve` ignores
Pi files in the run folder, and `--offline` skips Pi's startup update check
and catalog refresh. It takes the same provider table as OpenCode
(every row), one key per provider, with the same setup. A
runtime points `PI_CODING_AGENT_DIR` at `<dir>/<name>/home/agent`, shares
nothing with `~/.pi`, and axe writes its `agent/settings.json`
(`harness::ConfigFile`): the first held provider as `defaultProvider` and
its row default as `defaultModel`, and `agent/models.json` with `other` as
an `openai-completions` provider on its base URL and the rule's model,
never a key. Keys reach Pi as
environment variables (`DEEPSEEK_API_KEY`, `OPENROUTER_API_KEY`,
`GEMINI_API_KEY`, ...). A bot's
system prompt goes in as `--append-system-prompt <file>` on every run,
with the run's inbox hook extension (owner messages mid-run, see
[bots](../primitives/bot.md)) as `-e <file>` (`Harness::bot_args`,
`Harness::hook_plugin`), a rule's model as `--model provider/model` and its
effort as `--thinking <level>`. Pi exits 0 even when the provider fails, so
the node reads a Pi run's failure on any exit (`LogFormat::exit_failure`):
its last failed model call (`errorMessage`, which starts with the HTTP
status) gives 401 as a login failure, 402 out of credit, and 429 or 5xx an
unavailable provider (`failure::pi`). Its session transcripts
(`agent/sessions/<cwd>/<time>_<session>.jsonl`) are pruned by retention like
Claude's (`retention::scan_pi`).

**Antigravity.** The `antigravity` row runs Google's Antigravity CLI
(`agy`, verified on 1.5.22; not on npm, installed by the node from Google's
release manifest, see Installed above) as `agy --output-format stream-json
--dangerously-skip-permissions --print=<prompt>`, and resumes with
`--conversation <id>`, the id its `init` line printed (`jsonl:conversation_id`;
an empty one, from a run that failed before a conversation, is none). Tools
never ask: without that flag a blocked tool is soft-denied and the run still
exits 0. It logs in only with the owner's Google account (AI Pro or Ultra
quota), never an API key: *Google sign-in* runs `agy acp --login`, relays the
accounts.google.com link, and passes the code (or the full URL of the page you
land on) from a sealed form to its stdin, as Claude's web sign-in does; the
probe is `agy usage --json`, which exits 1 at once when signed out. `agy`
keeps its login and state under `$HOME/.gemini` and
`$HOME/.config/antigravity`, and no variable moves them, so a runtime's login
directory is its `HOME` (`<dir>/<name>/home`); every other entry of the node
user's home is linked into it before each launch (`runtime::link_home`,
`Harness::home_own`), so git, gh, axe and caches work as usual in its runs.
Every launch sets `AGY_CLI_DISABLE_AUTO_UPDATE=true` (axe pins the version)
and `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true` (undocumented: the login is a file
in that home, never the user's desktop keyring; `Harness::cli_env`). A bot's
system prompt is a custom agent, `.gemini/config/agents/axe-<bot>/agent.md` in
the runtime's home, run with `--agent axe-<bot>` (`Harness::bot_agent_file`),
and its inbox hooks (owner messages mid-run, see [bots](../primitives/bot.md))
are workspace hooks, `.agents/hooks.json` in the bot's run folder
(`Harness::hook_plugin`).
A rule's model goes in as `--model` (`antigravity:gemini-4-neon-high`, the
names `agy models` lists) and its effort as `--effort`. axe saves a model
(a rule, or a task, routine, wake or schedule `use`) only as one the pinned
`agy` takes: a short name or a label becomes its slug
(`antigravity:neon:medium` and `antigravity:Gemini 4 Neon (Medium)` are
saved as `gemini-4-neon-medium`), and an unknown or ambiguous model
(`flash`), an effort the model does not have (`gemini-3.1-pro` has only
`low` and `high`) or a slug whose effort differs from the entry's is
refused with the reason (`antigravity::normalize`). Usage is each
`agent_response` step's tokens (the `result` total runs across resumes),
recorded under the Gemini API model the slug runs, `google/<model>` without
the effort suffix (`gemini-4-neon-high` is `google/gemini-4-neon`;
`usage::antigravity_model`), or `google/gemini-4-neon`, the default on a paid
plan, when the rule names no model. `agy` reports no cost, so axe prices the
tokens from its table's `google/*` rows (Google's Gemini API prices, and
Anthropic's Claude API prices for a Claude model such as
`google/claude-sonnet-5-5`): on a Google sign-in that is an API-price
estimate, not what the plan bills. A model with no row is unpriced, not $0. Failures come from the
`result` and its `AGY_ERROR` line: 401 or a run that is not signed in (it
waits 60 s for a sign-in, then fails) is a login failure, a used-up plan quota
limits the runtime until its reset, and any other 429 and 5xx (after the CLI's
own two minutes of retries) is an unavailable provider
(`failure::antigravity`). Its conversations
(`.gemini/antigravity-cli/conversations/<id>.db` and the files beside them)
are pruned by retention like Claude's transcripts
(`retention::scan_antigravity`).

**Picking by provider.** A rule's model may name its provider:
`axe rule add --default --use claude-code:deepseek/deepseek-flash:high` (a
provider-table id, then the model; `rule.rs`, `Use::fits`). Such an entry
runs only on a runtime of that harness holding a login for that provider
whose last key check did not fail (`Runtime::runs`); otherwise the node goes
to the next `use` entry, and failover too needs a working login for that
provider, so a DeepSeek rule never runs on a runtime without a DeepSeek key.
Claude Code gets the model without the provider (`--model deepseek-flash`);
a harness that takes the provider table gets `provider/model`, and a row's
`model_effort_args` passes model and effort as one argument when a rule sets
both (`harness.rs`). An entry naming no provider (`claude-code`,
`claude-code:opus`) runs on a Claude runtime on an Anthropic login only, and a
`claude` pin (`--agent claude`) prefers one too, so
Claude and Codex picks are as before. A runtime picked by a pin, a runtime
entry with no model or effort, a resumed session or failover gets the first entry of the
use layer and then the rule for its harness that it serves, else its own default model, never a model
it has no login for (`RuntimeConfig::with`). A runtime stores no model of
its own: models come only from rules, and a provider login runs its row's
`default_model` when a rule names none. The owner sets a model by asking a
bot for a rule (`axe rule add --use opencode:openrouter/openai/gpt-6.2-sol`),
or for one task, routine, wake or schedule with the same `--use` there
(`axe task add --use`; see [Architecture](architecture.md)).

**Multi-hop failover for bots.** A bot walks its rule's `--use` entries in order
and never spills over to a runtime they do not name
([Architecture](architecture.md)). When a higher-priority runtime recovers,
the next wake returns to it. `axe runtimes list` labels rule-targeted fallback
runtimes as `fallback of <bots>`.
