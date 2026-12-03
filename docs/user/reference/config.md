---
title: "Configuration"
description: "One TOML file read at startup by the server and the node."
---

One TOML file, `$AXE_CONFIG` (default `~/.config/axe/config.toml`; built-in
defaults when missing), read once at startup by both `axe server` and
`axe node`. The server uses `[server]`, `[telegram]`, `[metrics]`,
`[blobs]`, `[docs]` and the agent names; every local command reads `[cli]`;
the node uses the rest, so keep agent
names aligned when they run on different machines. Unknown keys fail validation. Retired
keys still load and are reported once at server start: `[telegram] web_url`
(the board pin has no buttons or web links), `[telegram] thinking_status`
(the status line is always on) and `[telegram.retro]` (set per bot).
Opt-in `[telegram]` switches, all off by default: `web_login` (the `/web`
command and every portal link in Telegram) and `thinking_activity` (a
second, italic line in the always-on status line, with what the run is
doing now, the activity the portal's bots list shows, cut to 60
characters, and a turning braille spinner before the word); see
[bots](../primitives/bot.md) for the status line.
`crates/axe-core/src/config.rs` defines every table, default and check;
`axe config` validates and prints the resolved file, including the built-in
agents.

Each harness row (`crates/axe-core/src/harness.rs`) owns its launch and
resume commands and session mode and gives a built-in agent: `claude`
(Claude Code), `codex` (Codex), `antigravity` (Antigravity), `opencode`
(OpenCode) and `pi` (Pi), so a node needs no
`[agents.*]` table to run any of them. An `[agents.<name>]` table of the same name replaces a built-in
agent whole; another table driving the same harness keeps the built-in
`codex` out (`claude` always stays: bots and unpinned tasks name it). On a
node without `[runtimes]`, only `claude` and the agents the file sets are
runtimes.

| What | Default | Override |
|---|---|---|
| Database (server) | `~/.local/share/axe/axe.db` | `$AXE_DB` |
| Bearer token | `~/.config/axe/token` | `$AXE_TOKEN_FILE`; clients also take `$AXE_TOKEN` |
| Server address (clients) | `http://127.0.0.1:8790` | `$AXE_SERVER` |
| Listen address | `127.0.0.1:8790` | `axe server --listen` |
| Admission hold (node host) | `~/.local/state/axe/admission-hold.json` | `$AXE_ADMISSION_HOLD` |
| Agent logs and node journal | `~/.local/state/axe/logs` | `log_dir` |
| Speech engine and model (node) | `~/.cache/axe/stt`, fetched on first use | `[defaults] transcribe_voice = false` turns voice transcription off |

The database uses WAL: back it up with `axe backup PATH`, a consistent
snapshot from the running server, never by copying the file. Schema upgrades
run on server start (`db.rs`); back up before upgrading.
