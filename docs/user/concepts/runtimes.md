---
title: "Runtimes"
description: "A runtime is a harness plus its logins on the node: one per provider."
---

Paths in `crates/axe-core/src/`, `crates/axe-telegram/src/`, `crates/axe-node/src/`, `crates/axe-server/src/` or `crates/axe/src/` (a file is in one) unless noted.

**Runtimes.** A runtime is a harness plus its logins on the node
(`runtime.rs`): one login per provider, and a login is never shared between
runtimes. Claude and Codex hold exactly one login. With `[runtimes] dir`, each `<dir>/<name>/runtime.toml`
names its `harness`, optionally the `agent` template that drives it
(default: the harness's built-in agent, `claude` or `codex`; see
[Configuration](../reference/config.md)), a
`login_dir` (the CLI's own default, `~/.claude` or `~/.codex`, is adopted in
place: the node only sets the harness row's `login_env` variables,
`CLAUDE_CONFIG_DIR` or `CODEX_HOME`, for any other directory and never
touches the login; `harness.rs`), `plan` and `disabled`. Rules
pick a harness; the node takes its least-used healthy runtime, skips to
the next `use` entry when none is healthy, and otherwise returns the task to
pending until one may be (run refunded). When the listed harnesses have runtimes
but none will recover on its own (each needs a login or is disabled), the
task runs on the least-used healthy runtime of another harness with that
harness's defaults, and the run's rule reads `rule:N (...) failover (...)`
(`Dispatcher::failover` in `dispatch.rs`); a task pin (`--agent`) never fails
over. A stored session resumes on its own
runtime while it is healthy; sessions recorded before runtimes resolve to the
runtime on the default login. Quota, login and provider failures
(`failure.rs`) mark the runtime limited, needs_login or degraded
(`<name>/state.json`); a needs_login runtime is probed with `claude auth
status` / `codex login status` until it passes; a runtime on a provider
key is probed with that provider's free key check instead (see Providers). A runtime with no
`state.json` yet (never checked) needs its login probe to pass before it
takes a run (no card); one that never passed a login and never failed a run
shows as "not logged in". The node reports each
runtime's state, last failure and quota with its admission report, never a
login directory or credential: `axe runtimes list`, `GET /api/runtimes` and the
Telegram owner command `/runtimes` show them, and a runtime turning limited
or needs_login, or its weekly quota reaching 80%, sends the owner one card
(`[telegram] ops_bot`, default the first bot; see
[runtimes from Telegram](../guides/runtimes-from-telegram.md)). Without `[runtimes]`, every agent the config sets, plus `claude`, is a runtime on the default
login and always healthy.

**Providers.** A provider is who serves and bills the model; the provider
table holds one row each (`provider.rs`: `deepseek`, `openrouter`), with the
variable the key is read from, the key's format, a free key check (`GET`
with the key as a bearer: 200 is a working key, 401 a wrong one), and the
harnesses that can use it. A harness row says which providers it takes
(`Harness::providers`): Claude takes Anthropic by its own logins, or the key
of one row with an Anthropic-Messages endpoint (`anthropic_url`); Codex takes
OpenAI only. `axe runtimes login <runtime> --method api_key --provider <id>
--bot <b>` sends the owner a sealed form for that provider's key
(`sealed::Target::Runtime` carries the `provider`; a harness that does not
take it is refused before the form is sent, and again by the node). The key is
kept as `<name>/login/<VAR>` (`DEEPSEEK_API_KEY`) and checked at once with the
key check, which is also the runtime's probe. On Claude a provider login
replaces the last login like any other, and the run gets
`ANTHROPIC_BASE_URL`, the key as `ANTHROPIC_AUTH_TOKEN` (a bearer), the row's
model per tier (`ANTHROPIC_DEFAULT_*_MODEL`, `CLAUDE_CODE_SUBAGENT_MODEL`) and
an empty `ANTHROPIC_API_KEY`, never an Anthropic credential
(`Runtime::env`). A harness that takes the provider table keeps one key per
provider: a new key replaces only its own provider's. Each key's last check
is kept per provider in `state.json` (`providers`) and reported with the
runtime (ids and states only).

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
`claude` pin (`--agent claude`, a bot with no primary) prefers one too, so
Claude and Codex picks are as before. A runtime picked by a pin, a bot's
primary or backup, a resumed session or failover gets the rule's first entry
for its harness that it serves, else its own default model, never a model
it has no login for (`RuntimeConfig::with`).
