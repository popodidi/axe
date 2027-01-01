//! Bot runs in the node: render their system prompt and
//! hook settings, spawn, relay activity, kill stopped or paused runs, and finish.
//! Bots have their own pool (`[pool] bots`), separate from task slots, and
//! the resource gate holds them only at its hard floor (`admission.rs`).
use axe_core::telemetry::child::{Child, Start as _};
use axe_core::telemetry::names::Program;
use std::collections::BTreeMap;
use std::fs::OpenOptions;
use std::path::{Path, PathBuf};
use std::sync::mpsc;

use anyhow::{Context, Result};
use serde_json::json;

use super::{Dispatcher, NoPick, Pick};
use crate::activity;
use crate::agent_proc::{self, kill_child, kill_tree, render};
use crate::bot::{self, Claimed};
use crate::config::SessionMode;
use crate::log_format::LogFormat;
use crate::runtime_config::RuntimeConfig;
use crate::transcribe::{self, Transcript};

pub(super) struct BotRun {
    run_id: i64,
    pub(super) name: String,
    pub(super) agent: String,
    session_mode: SessionMode,
    session_id: Option<String>,
    log_path: PathBuf,
    pub(super) child: Child,
    activity: Option<String>,
    log_len: u64,
    /// Unix seconds when the run read its runtime's login.
    started_at: i64,
    /// The runtime's harness, whose parser reads the log.
    harness: String,
    /// The provider login the run used ([`super::run_provider`]).
    provider: Option<&'static str>,
    /// Its `provider/model`, when its log does not say ([`super::run_model`]).
    model: Option<String>,
    /// Whether its session is over though its process lives on.
    settle: agent_proc::Settle,
}

/// A claimed bot run waiting for its voice inputs' transcripts
/// (`transcribe.rs`, `voice.rs`) before it spawns. A worker thread fetches
/// each wake's audio through the API and transcribes it; the node loop
/// spawns the run once all are back
/// ([`Dispatcher::poll_preparing`]).
pub(super) struct Preparing {
    claimed: Claimed,
    pick: Option<Pick>,
    config: RuntimeConfig,
    done: mpsc::Receiver<Vec<(VoiceIn, Transcript)>>,
}

/// Voice inputs queued for live bot runs, transcribed on arrival in
/// parallel with the run, so its hooks can deliver them like text (task
/// 2710); [`Dispatcher::poll_queued_voices`] stores the results.
pub(super) struct VoiceWorker {
    voices: Vec<bot::QueuedVoice>,
    done: mpsc::Receiver<Vec<(bot::QueuedVoice, Transcript)>>,
}

/// A voice input of a claimed run, whatever its channel: its wake and its
/// source message (a Telegram or chat message id).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VoiceIn {
    pub wake: i64,
    pub message: i64,
    /// A Telegram voice note: an older server serves it at `tg/file` only.
    pub telegram: bool,
}

/// The transcript of a voice input whose worker is gone.
fn lost_worker() -> Transcript {
    Transcript {
        error: Some("the transcription worker stopped".into()),
        ..Default::default()
    }
}

/// The voice inputs among `c`'s wakes still without a transcript, on any
/// channel (`voice::needs_transcript`).
pub fn voice_wakes(c: &Claimed) -> Vec<VoiceIn> {
    c.wakes
        .iter()
        .filter_map(|w| Some((w.id, w.message.as_ref()?)))
        .filter(|(_, m)| crate::voice::needs_transcript(m))
        .map(|(wake, m)| VoiceIn {
            wake,
            message: m.id,
            telegram: m.chat.is_none(),
        })
        .collect()
}

/// Puts `results` on `c`'s wake messages, as stored on the server.
pub fn apply_transcripts(c: &mut Claimed, results: &[(VoiceIn, Transcript)]) {
    for w in &mut c.wakes {
        let Some(m) = &mut w.message else { continue };
        if let Some((_, t)) = results.iter().find(|(v, _)| v.wake == w.id) {
            if !m.flags.is_object() {
                m.flags = json!({});
            }
            m.flags["transcript"] = json!(t);
        }
    }
}

/// The audio of voice input `v` of bot `bot`: by wake, whatever its
/// channel (`GET /api/bots/<bot>/wakes/<wake>/voice`); a Telegram voice note
/// from a server before that route by its message (`tg/file`).
fn fetch_voice(client: &crate::client::Client, bot: &str, v: &VoiceIn) -> Result<Vec<u8>> {
    match client.get_file(&format!("/api/bots/{bot}/wakes/{}/voice", v.wake)) {
        Ok((_, bytes)) => Ok(bytes),
        Err(e) if !v.telegram => Err(e),
        Err(_) => Ok(client
            .get_file(&format!("/api/bots/{bot}/tg/file/{}", v.message))?
            .1),
    }
}

/// Fetches and transcribes voice inputs `voices` of bot `bot` (the worker
/// thread's job): every input gets a transcript, failures included.
pub fn transcribe_voices(
    client: &crate::client::Client,
    engine: &dyn transcribe::Engine,
    bot: &str,
    voices: &[VoiceIn],
) -> Vec<(VoiceIn, Transcript)> {
    voices
        .iter()
        .map(|v| {
            let t = match fetch_voice(client, bot, v) {
                Ok(bytes) => transcribe::transcribe(engine, &bytes),
                Err(e) => Transcript {
                    error: Some(format!("could not fetch the voice file: {e:#}")),
                    engine: engine.name(),
                    ..Default::default()
                },
            };
            (v.clone(), t)
        })
        .collect()
}

/// A transcript for every input of `voices` when the speech model cannot
/// run (no cache folder, or its download failed or was cancelled).
fn unavailable<T: Clone>(voices: &[T], e: &anyhow::Error) -> Vec<(T, Transcript)> {
    voices
        .iter()
        .map(|v| {
            (
                v.clone(),
                Transcript {
                    error: Some(format!("{e:#}")),
                    ..Default::default()
                },
            )
        })
        .collect()
}

/// One log line for transcript `t`.
fn voice_log(t: &Transcript) -> String {
    match (&t.text, &t.error) {
        (Some(text), _) => format!(
            "{} chars, {:.1}s audio, {} ms, peak {} MB",
            text.chars().count(),
            t.audio_secs.unwrap_or_default(),
            t.ms,
            t.peak_rss_mb.map_or("?".into(), |m| m.to_string()),
        ),
        (None, e) => format!("transcription failed: {}", e.as_deref().unwrap_or("-")),
    }
}

/// The tools a bot's Antigravity agent may use. An agent file without
/// `tools` gets none of the shell or file tools, so a bot could not run
/// `axe`. Every name is one agy's `init.tools` reports
/// (`crates/axe/tests/fixtures/antigravity/antigravity-run.jsonl`): an
/// unmapped name may hang the process
/// (https://antigravity.google/docs/subagents/).
pub const BOT_AGENT_TOOLS: &[&str] = &[
    "run_command",
    "command_status",
    "view_file",
    "write_to_file",
    "replace_file_content",
    "grep_search",
    "find_by_name",
    "list_dir",
    "search_web",
    "read_url_content",
];

/// Writes bot `bot`'s system prompt as custom agent `name` at `path`
/// (https://antigravity.google/docs/cli/commands/agents/: YAML `name`,
/// `description` and `tools`, then the prompt), when it changed.
pub fn write_bot_agent(path: &Path, name: &str, bot: &str, system: &str) -> Result<()> {
    let tools: String = BOT_AGENT_TOOLS
        .iter()
        .map(|t| format!("  - {t}\n"))
        .collect();
    let text =
        format!("---\nname: {name}\ndescription: axe bot {bot}\ntools:\n{tools}---\n\n{system}");
    if std::fs::read_to_string(path).ok().as_deref() == Some(text.as_str()) {
        return Ok(());
    }
    let dir = path.parent().context("agent file has a folder")?;
    std::fs::create_dir_all(dir).with_context(|| format!("create {}", dir.display()))?;
    let tmp = path.with_extension("md.tmp");
    std::fs::write(&tmp, &text).with_context(|| format!("write {}", tmp.display()))?;
    std::fs::rename(&tmp, path).with_context(|| format!("write {}", path.display()))
}

/// Splices `bot_args` in before the first argument that holds `{prompt}`, or
/// appends them when the template has none.
pub fn splice_bot_args(template: &[String], bot_args: &[String]) -> Vec<String> {
    let at = template
        .iter()
        .position(|a| a.contains("{prompt}"))
        .unwrap_or(template.len());
    let mut out = template[..at].to_vec();
    out.extend_from_slice(bot_args);
    out.extend_from_slice(&template[at..]);
    out
}

/// Writes `body` to `path` through a sibling temp file and a rename, so a
/// reader sees the old file or the new one, never a partial one.
fn write_replace(path: &Path, body: &str) -> Result<()> {
    let tmp = path.with_extension(format!("tmp-{}", uuid::Uuid::new_v4()));
    std::fs::write(&tmp, body).with_context(|| format!("write {}", tmp.display()))?;
    std::fs::rename(&tmp, path).with_context(|| format!("replace {}", path.display()))
}

impl Dispatcher {
    /// True while the bot pool has a free slot. Task runs never count here.
    pub(super) fn bot_slot_free(&self) -> bool {
        self.cfg.pool_bots().is_none_or(|n| self.live_bots() < n)
    }

    /// Spawns claimed bot run `c` (after transcribing its voice inputs), or
    /// finishes it with the error.
    pub(super) fn start_claimed_bot(
        &mut self,
        c: Claimed,
        pick: Pick,
        config: RuntimeConfig,
    ) -> Result<()> {
        let voices = voice_wakes(&c);
        if !voices.is_empty() {
            self.prepare_bot(c, Some(pick), config, voices);
        } else if let Err(e) = self.spawn_bot(&c, Some(&pick), &config) {
            self.store.request::<serde_json::Value>(
                "bot_finish",
                json!({"run":c.run,"code":null,"reason":"error","note":format!("{e:#}")}),
            )?;
        }
        Ok(())
    }

    /// The runtime of bot `name`'s next run in `context`: the first entry of its list (the rule for it there,
    /// projected onto this node) a healthy runtime runs, its session's runtime first; else none (its wakes wait). A run
    /// on another runtime than its session's starts a fresh session
    /// (`spawn_bot`); notes carry over.
    /// Also returns the resolved config, which says whether the bot's voice
    /// messages are transcribed and gives the run's bot arguments.
    pub(super) fn bot_pick(
        &self,
        name: &str,
        context: &str,
    ) -> Result<(RuntimeConfig, std::result::Result<Pick, NoPick>)> {
        // Bots run no task, so the config's task limits do not apply.
        let config = self.runtime_config(
            json!({"bot":name,"context":context}),
            self.limits(&[], None),
        )?;
        let pick = self.pick(&config, true, None);
        Ok((config, pick))
    }

    /// Starts transcribing claimed run `c`'s voice inputs `voices` on a
    /// worker thread; [`Dispatcher::poll_preparing`] spawns the run after.
    fn prepare_bot(
        &mut self,
        c: Claimed,
        pick: Option<Pick>,
        config: RuntimeConfig,
        voices: Vec<VoiceIn>,
    ) {
        let (tx, rx) = mpsc::channel();
        // A failing download must not hold the reply for the node's whole
        // retry budget.
        let client = self
            .store
            .client
            .clone()
            .retrying(std::time::Duration::from_secs(15));
        let bot = c.bot.name.clone();
        let stt = self.store.stt.clone();
        axe_core::info!(
            "axe node: bot {bot} run {}: transcribing voice message(s) of wake(s) {:?}",
            c.run,
            voices.iter().map(|v| v.wake).collect::<Vec<_>>(),
        );
        std::thread::spawn(move || {
            let results = match stt.engine() {
                Ok(engine) => transcribe_voices(&client, &engine, &bot, &voices),
                Err(e) => unavailable(&voices, &e),
            };
            let _ = tx.send(results);
        });
        self.preparing.push(Preparing {
            claimed: c,
            pick,
            config,
            done: rx,
        });
    }

    /// Transcribes the voice inputs queued for this node's live bot runs
    /// while they work (one worker at a time, the same engine as before a
    /// spawn), and stores each transcript when it is back; a hook then takes
    /// the message mid-run. The server pushes them (`voices`). A message a
    /// new run claims first is transcribed again before its spawn. A lost
    /// worker counts as a failed transcription.
    pub(super) fn poll_queued_voices(&mut self) -> Result<()> {
        // One pushed again (a new link) may still be at work here.
        for v in std::mem::take(&mut *self.store.push.voices.lock().unwrap()) {
            let busy = self.queued_voices.iter().flat_map(|w| &w.voices);
            if !busy.chain(&self.voices).any(|o| *o == v) {
                self.voices.push(v);
            }
        }
        if let Some(w) = &self.queued_voices {
            let results = match w.done.try_recv() {
                Ok(r) => r,
                Err(mpsc::TryRecvError::Empty) => return Ok(()),
                Err(mpsc::TryRecvError::Disconnected) => w
                    .voices
                    .iter()
                    .map(|v| (v.clone(), lost_worker()))
                    .collect(),
            };
            self.queued_voices = None;
            for (v, t) in &results {
                axe_core::warn!(
                    "axe node: bot {} voice wake {} #{} (queued for run {}): {}",
                    v.bot,
                    v.wake,
                    v.message,
                    v.run,
                    voice_log(t)
                );
                if let Err(e) = self.store.request::<serde_json::Value>(
                    "bot_transcript",
                    json!({"run":v.run,"wake":v.wake,"message":v.message,"transcript":t}),
                ) {
                    axe_core::warn!(
                        "axe node: bot {} voice #{}: store transcript: {e:#}",
                        v.bot,
                        v.message
                    );
                }
            }
            return Ok(());
        }
        // One whose run ended goes to its context's next run.
        let mut voices = std::mem::take(&mut self.voices);
        voices.retain(|v| {
            self.bots.iter().any(|b| b.run_id == v.run)
                || self.preparing.iter().any(|p| p.claimed.run == v.run)
        });
        if voices.is_empty() {
            return Ok(());
        }
        let client = self
            .store
            .client
            .clone()
            .retrying(std::time::Duration::from_secs(15));
        let stt = self.store.stt.clone();
        axe_core::info!(
            "axe node: transcribing voice message(s) {:?} queued for live bot runs",
            voices.iter().map(|v| v.message).collect::<Vec<_>>()
        );
        let jobs: Vec<(bot::QueuedVoice, VoiceIn)> = voices
            .iter()
            .cloned()
            .map(|v| {
                let input = VoiceIn {
                    wake: v.wake,
                    message: v.message,
                    // A server before wake-keyed voice has Telegram ones only.
                    telegram: true,
                };
                (v, input)
            })
            .collect();
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            let results = jobs
                .into_iter()
                .map(|(v, input)| {
                    let t = match stt.engine() {
                        Ok(engine) => transcribe_voices(&client, &engine, &v.bot, &[input])
                            .pop()
                            .map(|(_, t)| t)
                            .unwrap_or_default(),
                        Err(e) => unavailable(&[()], &e)
                            .pop()
                            .map(|(_, t)| t)
                            .unwrap_or_default(),
                    };
                    (v, t)
                })
                .collect();
            let _ = tx.send(results);
        });
        self.queued_voices = Some(VoiceWorker { voices, done: rx });
        Ok(())
    }

    /// Spawns the preparing runs whose transcripts are back, after storing
    /// each on its message. A lost worker counts as a failed transcription.
    pub(super) fn poll_preparing(&mut self) -> Result<()> {
        let mut i = 0;
        while i < self.preparing.len() {
            let results = match self.preparing[i].done.try_recv() {
                Ok(r) => r,
                Err(mpsc::TryRecvError::Empty) => {
                    i += 1;
                    continue;
                }
                Err(mpsc::TryRecvError::Disconnected) => voice_wakes(&self.preparing[i].claimed)
                    .into_iter()
                    .map(|v| (v, lost_worker()))
                    .collect(),
            };
            let Preparing {
                mut claimed,
                pick,
                config,
                ..
            } = self.preparing.swap_remove(i);
            for (v, t) in &results {
                let line = format!(
                    "axe node: bot {} voice wake {} #{}: {}",
                    claimed.bot.name,
                    v.wake,
                    v.message,
                    voice_log(t)
                );
                if t.text.is_some() {
                    axe_core::info!("{line}");
                } else {
                    axe_core::warn!("{line}");
                }
                // Best effort: the prompt carries it either way.
                if let Err(e) = self.store.request::<serde_json::Value>(
                    "bot_transcript",
                    json!({"run":claimed.run,"wake":v.wake,"message":v.message,"transcript":t}),
                ) {
                    axe_core::warn!(
                        "axe node: bot {} voice #{}: store transcript: {e:#}",
                        claimed.bot.name,
                        v.message
                    );
                }
            }
            apply_transcripts(&mut claimed, &results);
            if let Err(e) = self.spawn_bot(&claimed, pick.as_ref(), &config) {
                self.store.request::<serde_json::Value>(
                    "bot_finish",
                    json!({"run":claimed.run,"code":null,"reason":"error","note":format!("{e:#}")}),
                )?;
            }
        }
        Ok(())
    }

    /// Moves the run folder keyed by `home` when it is in another run root
    /// ([`crate::run_move`]) and says so. A folder that could not move is not
    /// tried again until the node restarts (each try delays the bot's reply),
    /// unless a service held it or its move is half done.
    fn place_bot(&mut self, home: &str) -> crate::run_move::Placed {
        let roots = self.cfg.run_roots();
        let dir = roots.dir(&format!("bot-{home}"));
        if roots.all().count() == 1 {
            return crate::run_move::Placed {
                dir,
                ..Default::default()
            };
        }
        let told = self.unmoved.get(home).cloned();
        if told.as_ref().is_some_and(|(_, retry)| !retry) {
            return crate::run_move::Placed {
                dir,
                note: told.map(|(note, _)| note),
                ..Default::default()
            };
        }
        let user = std::cell::Cell::new(false);
        let in_use = |dir: &Path| {
            let by = self.services.using(home, dir);
            user.set(by.is_some());
            by.map(|s| format!("service {s}"))
        };
        let placed = crate::run_move::place_bot(&roots, home, &in_use, &self.clones());
        if let Some(from) = &placed.moved_from {
            axe_core::info!(
                "axe node: bot {home}: run folder moved from {} to {}",
                from.display(),
                placed.dir.display()
            );
        }
        match &placed.note {
            Some(note) => {
                if told.map(|(n, _)| n).as_ref() != Some(note) {
                    axe_core::warn!("axe node: bot {home}: {note}");
                }
                let retry = user.get() || placed.dir.join(crate::run_move::MARK).exists();
                self.unmoved.insert(home.to_string(), (note.clone(), retry));
            }
            None => {
                self.unmoved.remove(home);
            }
        }
        placed
    }

    /// The canonical clones on this node: those the config places and those
    /// in the workspace root.
    fn clones(&self) -> Vec<PathBuf> {
        let mut out: Vec<PathBuf> = self
            .cfg
            .repos
            .keys()
            .map(|r| self.cfg.repo_path(r))
            .collect();
        out.extend(
            std::fs::read_dir(self.cfg.workspace_root())
                .into_iter()
                .flatten()
                .flatten()
                .map(|e| e.path()),
        );
        out.retain(|p| p.join(".git").is_dir());
        out
    }

    fn spawn_bot(
        &mut self,
        c: &Claimed,
        pick: Option<&Pick>,
        config: &RuntimeConfig,
    ) -> Result<()> {
        let b = &c.bot;
        let rt = self
            .runtimes
            .resolve(&b.agent)
            .with_context(|| format!("unknown agent {}", b.agent))?
            .clone();
        let agent = self
            .cfg
            .agents
            .get(&rt.agent)
            .with_context(|| format!("unknown agent {}", rt.agent))?
            .clone();
        // Use the admitted entry for both argv and the run record. Looking
        // up the first matching entry again can select a held model.
        let with = match pick.filter(|p| p.agent == rt.name && !rt.health.model_limits.is_empty()) {
            Some(p) => p.with.clone(),
            None => config.with(&rt.name, &rt.harness, &rt.providers()),
        };
        let mut bot_args = crate::runtime_config::bot_args(Some(&rt.harness), &agent)
            .with_context(|| format!("agent {} has no bot_args", rt.agent))?;
        if let Some(u) = &with {
            bot_args.extend(u.args());
        }
        let session_mode = agent.session_mode()?;
        let resume = c.session.as_ref().filter(|s| {
            self.runtimes.resolve(&s.agent).map(|r| &r.name) == Some(&rt.name)
                && agent.resume_cmd.is_some()
        });
        // Whether another context's run is live in the bot's folder.
        let busy = self.bots.iter().any(|r| r.name == b.name);
        // Its folder moves to the run root the node uses now only here, with
        // no run in it.
        let placed = (!busy).then(|| self.place_bot(b.home()));
        // Docs attached to the bot (its repos, owner `bot:<name>`, its labels
        // and global, `context::bot_scopes`):
        // bundles with a prompt part (the bot protocol, a channel) are inlined,
        // everything else is listed.
        let docs = crate::doc_cache::Cached::on_disk(&self.store.client, &self.cfg);
        let attached = crate::context::resolve_or_empty(&docs, &crate::context::bot_scopes(b), &[]);
        // A bot runs in its run folder, like a task, with a worktree of each
        // of its repos (none when it has none) and its attached skills written
        // in full. Its worktrees are not fetched: the bot syncs a repo when
        // it needs it (`axe repo sync`), so a reply does not wait on Git.
        // Another context of the bot running here already built the folder
        // and works in it: it is not rebuilt under that run (skills and docs
        // stay as that run's build left them).
        let (cwd, repos_cloned) = if busy {
            (
                crate::run_workspace::bot_dir(&self.cfg, b.home()),
                Vec::new(),
            )
        } else {
            crate::run_workspace::build_bot(
                &self.cfg,
                &b.name,
                b.home(),
                b.repos.as_deref().unwrap_or_default(),
                &attached,
                &docs,
            )?
        };
        let dir = self.cfg.log_dir().join("bots").join(b.home());
        std::fs::create_dir_all(&dir).with_context(|| format!("create {}", dir.display()))?;
        let system_file = dir.join("system.md");
        let server = self.store.server.lock().unwrap().clone();
        // The messaging protocol is the run's context's (§6.2).
        let facts = bot::Facts::new(&server, b, c.telegram)
            .in_context(c.context.as_deref(), c.chat_title.as_deref())
            .with_chat_bots(&c.chat_bots)
            .with_rc(&c.rc_clients);
        let system = bot::full_system_prompt(
            b,
            &facts,
            &crate::context::bot_prompt_parts(&attached),
            &crate::context::prompt_section(&attached),
        );
        // Replaced, never rewritten in place: a run of another context of the
        // bot may be starting from it.
        write_replace(&system_file, &system)?;
        // This run's own copy: the harness reads it (another context's run
        // may replace `system.md` with its own protocol meanwhile), and the
        // run page shows it (`run_log::run_files`).
        let run_system = dir.join(format!("{}.system.md", c.run));
        let system_file = match std::fs::write(&run_system, &system) {
            Ok(()) => run_system,
            Err(_) => system_file,
        };
        let settings_file = dir.join("settings.json");
        // After an atomic binary replacement Linux reports "<path> (deleted)";
        // the hook must call the installed path.
        let exe = std::env::current_exe().context("locate the axe binary")?;
        let exe = exe.display().to_string();
        let exe = exe.strip_suffix(" (deleted)").unwrap_or(&exe);
        write_replace(&settings_file, &bot::settings_json(exe))?;
        // A CLI that does not read the hook settings above (OpenCode, Pi,
        // Antigravity): its inbox hook adapter, next to the settings or in
        // the run folder.
        let mut hook_plugin = String::new();
        let plugin = crate::harness::get(&rt.harness).map(|h| h.hook_plugin);
        if let Some(p) = plugin.and_then(|k| bot::hook_plugin(k, exe)) {
            let base = if p.in_run_folder { &cwd } else { &dir };
            for (rel, body) in p.files {
                let path = base.join(rel);
                if let Some(parent) = path.parent() {
                    std::fs::create_dir_all(parent)
                        .with_context(|| format!("create {}", parent.display()))?;
                }
                std::fs::write(&path, body).with_context(|| format!("write {}", path.display()))?;
            }
            hook_plugin = base.join(p.named).display().to_string();
        }

        // A CLI that reads a bot's system prompt from an agent file
        // (Antigravity `--agent`): that file in the runtime's login directory.
        let bot_agent = format!("axe-{}", b.home());
        if let (Some(rel), Some(root)) = (
            crate::harness::get(&rt.harness).and_then(|h| h.bot_agent_file),
            rt.login_root(),
        ) {
            let path = root.join(rel.replace("{bot_agent}", &bot_agent));
            write_bot_agent(&path, &bot_agent, &b.name, &system)?;
        }
        let session_id = resume.map(|s| s.session_id.clone()).or_else(|| {
            (session_mode == SessionMode::Preset).then(|| uuid::Uuid::new_v4().to_string())
        });
        // The node it runs on (`$AXE_NODE`; a server before v61 names none:
        // this node) and its secrets folder here.
        let own_node = c.node.clone().unwrap_or_else(|| {
            axe_core::node_bind::of_dispatcher(&self.store.journal.lock().unwrap().id)
        });
        let secrets = crate::sealed::secrets_dir(
            &self.cfg.run_roots(),
            &crate::sealed::Target::Bot {
                bot: b.home().to_string(),
            },
        )
        .expect("a bot has a secrets folder");
        let mut prompt = bot::render_prompt(c, resume.is_some());
        let names = crate::sealed::secret_names(&secrets);
        if let Some(lines) = bot::node_lines(c, &own_node, &names) {
            prompt = format!("{lines}\n{prompt}");
        }
        let prompt_path = dir.join(format!("{}.prompt.md", c.run));
        std::fs::write(&prompt_path, &prompt)
            .with_context(|| format!("write prompt {}", prompt_path.display()))?;
        let log_path = dir.join(format!("{}.log", c.run));
        let vars: BTreeMap<&str, String> = BTreeMap::from([
            ("session_id", session_id.clone().unwrap_or_default()),
            ("prompt", prompt),
            ("cwd", cwd.display().to_string()),
            ("task_id", String::new()),
            ("system_prompt_file", system_file.display().to_string()),
            ("settings_file", settings_file.display().to_string()),
            ("system_prompt_toml", bot::toml_string(&system)),
            ("hooks_toml", bot::hooks_toml(exe)),
            ("bot_agent", bot_agent),
            ("hook_plugin", hook_plugin),
        ]);
        let template = match resume {
            Some(_) => agent.resume_cmd.as_ref().expect("resume template checked"),
            None => &agent.cmd,
        };
        let spliced = splice_bot_args(template, &bot_args);
        let argv: Vec<String> = spliced.iter().map(|a| render(a, &vars)).collect();
        // The logged command names the files instead of the inlined system
        // prompt and hooks (`{system_prompt_toml}`, `{hooks_toml}`).
        let mut shown_vars = vars.clone();
        shown_vars.insert("system_prompt_toml", format!("@{}", system_file.display()));
        shown_vars.insert("hooks_toml", format!("@{}", settings_file.display()));
        let shown: Vec<String> = spliced.iter().map(|a| render(a, &shown_vars)).collect();
        let mode = if resume.is_some() { "resume" } else { "fresh" };
        let attrs = self.cfg.otel.attributes(&[
            ("bot", &b.name),
            ("labels", &b.labels.join(",")),
            ("agent", &rt.name),
            ("mode", mode),
            ("bot_run", &c.run.to_string()),
        ]);
        let attrs: Vec<(&str, &str)> = attrs.iter().map(|(k, v)| (&**k, &**v)).collect();
        let otel = agent_proc::otel_resource_attributes(
            std::env::var("OTEL_RESOURCE_ATTRIBUTES").ok().as_deref(),
            &attrs,
        );
        let mut env = vec![
            ("AXE_ACTOR", format!("bot:{}", b.name)),
            ("AXE_BOT", b.name.clone()),
            ("AXE_BOT_RUN", c.run.to_string()),
            // The run's conversation context (`telegram:<chat_id>`,
            // `background`): `axe bot wake` and `axe bot watch` bind to it.
            ("AXE_BOT_CONTEXT", c.context.clone().unwrap_or_default()),
            (
                "AXE_SESSION",
                session_id
                    .clone()
                    .unwrap_or_else(|| format!("bot-run:{}", c.run)),
            ),
            ("OTEL_RESOURCE_ATTRIBUTES", otel),
        ];
        if let Some(url) = &self.server_url {
            env.push(("AXE_SERVER", url.clone()));
        }
        env.push(("AXE_WORKTREE", cwd.display().to_string()));
        let started_at = super::now_unix();
        // A model the rule names is declared in the runtime's config first.
        if with.as_ref().is_some_and(|u| u.model.is_some()) {
            if let Err(e) = rt.write_config_for(with.as_ref()) {
                axe_core::warn!("axe node: runtime {}: config: {e:#}", rt.name);
            }
        }
        let (login, mut unset) = rt.env();
        env.extend(login);
        if c.rc_clients.len() == 1 {
            env.push(("AXE_RC_CLIENT", c.rc_clients[0].client_id.clone()));
        } else {
            unset.push("AXE_RC_CLIENT");
        }
        env.extend(crate::runtime::tier_env(with.as_ref()));
        // The harness's bot variables, as its bot arguments, unless the
        // agent sets its own bot arguments (`runtime_config::bot_args`).
        if agent.bot_args.is_none() {
            for (k, v) in crate::harness::get(&rt.harness).map_or(&[][..], |h| h.bot_env) {
                env.push((k, render(v, &vars)));
            }
        }
        // Sealed form values for this bot: the folder, and the env ones.
        env.push(("AXE_SECRETS_DIR", secrets.display().to_string()));
        // The node it runs on and, after a switch, the one before (§4.3).
        let bare = |n: &str| n.strip_prefix("node:").unwrap_or(n).to_string();
        env.push(("AXE_NODE", bare(&own_node)));
        match &c.prev_node {
            Some(p) => env.push(("AXE_NODE_PREV", bare(p))),
            None => unset.push("AXE_NODE_PREV"),
        }
        let secret_env = crate::sealed::launch_env(&secrets);
        env.extend(secret_env.iter().map(|(k, v)| (k.as_str(), v.clone())));
        // Its own temp folder, never the node's shared /tmp.
        let tmp = crate::run_workspace::scratch_dir(&cwd)?;
        env.extend(crate::run_workspace::scratch_env(&tmp));
        let mut remove = vec!["AXE_TASK", "AXE_WORKTREE"];
        remove.extend(unset);
        // The run's own API token, its only one (`run_token`): none, no run.
        let token = match super::run_token(&self.store, json!({"run":c.run})) {
            Ok(token) => token,
            Err(e) => {
                axe_core::warn!("axe node: bot {} run {} not started: {e:#}", b.name, c.run);
                self.store.request::<serde_json::Value>(
                    "bot_finish",
                    json!({"run":c.run,"code":null,"reason":"error",
                        "note":format!("no run token: {e:#}; the run did not start")}),
                )?;
                return Ok(());
            }
        };
        let log = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&log_path)
            .with_context(|| format!("create log {}", log_path.display()))?;
        let mut command = agent_proc::command(&argv, &cwd, &remove, &env, log)?;
        super::strip_node_token(&mut command);
        command.env("AXE_TOKEN", token);
        let mut event = json!({"run":c.run,"mode":mode,"agent":rt.name,"harness":rt.harness,"session_id":session_id,
            "system_prompt_bytes":system.len(),
            "log":log_path,"prompt_file":prompt_path,"system_prompt_file":system_file,
            "settings_file":settings_file,"cmd":agent_proc::logged_cmd(&shown, &prompt_path),
            "worktree":cwd,"tmpdir":tmp,"repos_cloned":repos_cloned,"wakes":c.wakes.iter().map(|w| w.id).collect::<Vec<_>>(),
            "rule":pick.map(|p| p.rule.clone()),"use":with.as_ref().map(|u| u.to_string())});
        if let Some(from) = placed.as_ref().and_then(|p| p.moved_from.as_ref()) {
            event["moved_from"] = json!(from);
        }
        if let Some(note) = placed.as_ref().and_then(|p| p.note.as_ref()) {
            event["folder_note"] = json!(note);
        }
        self.store.request::<serde_json::Value>(
            "bot_started",
            json!({"run":c.run,"mode":mode,"session_id":session_id,"log":log_path,"event":event}),
        )?;
        self.store.log_bot(c.run, log_path.clone(), false)?;
        let child = match command.spawn_as(Program::BotRun) {
            Ok(child) => child,
            Err(e) => {
                self.store.request::<serde_json::Value>(
                    "bot_finish",
                    json!({"run":c.run,"code":null,"reason":"spawn_failed",
                        "note":format!("spawn {:?} failed: {e}", argv[0])}),
                )?;
                self.store.log_bot(c.run, log_path, true)?;
                return Ok(());
            }
        };
        self.watch_bot(c.run, child.id());
        self.bots.push(BotRun {
            run_id: c.run,
            name: b.name.clone(),
            agent: rt.name.clone(),
            session_mode,
            session_id,
            log_path,
            child,
            activity: None,
            log_len: 0,
            started_at,
            harness: rt.harness.clone(),
            provider: super::run_provider(&rt, with.as_ref()),
            model: super::run_model(&rt, with.as_ref()),
            settle: Default::default(),
        });
        Ok(())
    }

    /// Finishes exited bot runs, and kills runs whose bot was stopped or paused.
    pub(super) fn reap_bots(&mut self) -> Result<()> {
        self.poll_preparing()?;
        self.poll_queued_voices()?;
        // Stops and pauses; those missed while the link was down come again
        // on the next one. Taken even with no run to stop: one for a run
        // already over would keep the loop awake (`nap`).
        let kills: Vec<(i64, String)> = self.take_cancels();
        if self.live_bots() == 0 {
            return Ok(());
        }
        // A run stopped or paused while its voice messages are transcribed
        // never spawns; its worker's result is dropped.
        let mut j = 0;
        while j < self.preparing.len() {
            let run = self.preparing[j].claimed.run;
            let Some((_, reason)) = kills.iter().find(|(r, _)| *r == run) else {
                j += 1;
                continue;
            };
            let reason = reason.clone();
            self.preparing.swap_remove(j);
            self.store.request::<serde_json::Value>(
                "bot_finish",
                json!({"run":run,"code":null,"reason":reason,
                    "note":format!("bot {reason} requested before the run started")}),
            )?;
        }
        let mut i = 0;
        while i < self.bots.len() {
            if let Some(status) = self.bots[i].child.try_wait()? {
                let run = self.bots.swap_remove(i);
                // Killed by the self-fence: the server lost it (`push.rs`).
                if self.self_fenced(run.run_id) {
                    let note = format!(
                        "fenced: the node heard nothing from the server for {}s",
                        crate::push::self_fence().as_secs()
                    );
                    self.finish_bot(run, None, "fenced", Some(note))?;
                    continue;
                }
                self.finish_bot(run, status.code(), "exit", None)?;
                continue;
            }
            // Its session wrote its final result, but the process lives on
            // waiting on children it left behind: it holds its context's
            // lease, so stop it, as a task run after its hand-back.
            if self.bot_settled(i) {
                let mut run = self.bots.swap_remove(i);
                if let Err(e) = kill_tree(&mut run.child, None) {
                    axe_core::warn!(
                        "axe node: bot {} run {} stop after its result: {e:#}; killing its group",
                        run.name,
                        run.run_id
                    );
                    kill_child(&mut run.child);
                }
                let note = format!(
                    "stopped by the node: the session wrote its final result, but its \
                     process was still running {}s later (background processes it left)",
                    agent_proc::settle_grace().as_secs()
                );
                self.finish_bot(run, None, "settled", Some(note))?;
                continue;
            }
            let Some((_, reason)) = kills.iter().find(|(r, _)| *r == self.bots[i].run_id) else {
                i += 1;
                continue;
            };
            let reason = reason.clone();
            let mut run = self.bots.swap_remove(i);
            if let Err(e) = kill_tree(&mut run.child, None) {
                axe_core::warn!(
                    "axe node: bot {} run {} kill: {e:#}; killing its group",
                    run.name,
                    run.run_id
                );
                kill_child(&mut run.child);
            }
            let note = format!("killed by dispatcher: bot {reason} requested");
            self.finish_bot(run, None, &reason, Some(note))?;
        }
        Ok(())
    }

    /// Whether live bot run `i`'s session is over though its process lives
    /// on ([`agent_proc::Settle`]), on a server that takes a `settled` end.
    fn bot_settled(&mut self, i: usize) -> bool {
        if !self.store.server.lock().unwrap().run_settle {
            return false;
        }
        let run = &mut self.bots[i];
        let log = LogFormat::of(&run.harness, &run.log_path);
        run.settle.due(
            log,
            &run.log_path,
            agent_proc::settle_grace(),
            std::time::Instant::now(),
        )
    }

    pub(super) fn update_bot_activity(&mut self) -> Result<()> {
        for run in &mut self.bots {
            let len = std::fs::metadata(&run.log_path).map_or(0, |m| m.len());
            if len == run.log_len {
                continue;
            }
            run.log_len = len;
            crate::run_log::note_growth(&run.log_path, len);
            let log = LogFormat::of(&run.harness, &run.log_path);
            if let Some(a) = activity::from_log(log, &run.log_path) {
                if run.activity.as_ref() != Some(&a) {
                    self.store.request::<serde_json::Value>(
                        "bot_activity",
                        json!({"run":run.run_id,"activity":a}),
                    )?;
                    run.activity = Some(a);
                }
            }
        }
        Ok(())
    }

    fn finish_bot(
        &mut self,
        mut run: BotRun,
        code: Option<i32>,
        reason: &str,
        note: Option<String>,
    ) -> Result<()> {
        kill_child(&mut run.child);
        self.unwatch_bot(run.run_id);
        let len = std::fs::metadata(&run.log_path).map_or(0, |m| m.len());
        if len != run.log_len {
            crate::run_log::note_growth(&run.log_path, len);
        }
        if let SessionMode::Jsonl(key) = &run.session_mode {
            if let Ok(text) = std::fs::read_to_string(&run.log_path) {
                run.session_id = agent_proc::parse_jsonl_session(&text, key).or(run.session_id);
            }
        }
        let log = LogFormat::of(&run.harness, &run.log_path);
        let usage = log
            .usage(
                &run.log_path,
                &crate::usage::transcript_logins(&self.runtimes.runtimes),
            )
            .with_model(run.model.as_deref());
        let usage = self.priced(usage, &run.agent, run.provider);
        // A failed exit caused by quota, credit, login or provider is not the
        // bot's failure (Pi exits 0 after a failed model call).
        let outage = (reason == "exit")
            .then(|| log.exit_failure(&run.log_path, code))
            .flatten();
        self.note_runtime(
            &run.agent,
            run.provider,
            run.model.as_deref(),
            outage.as_ref(),
            &run.log_path,
            run.started_at,
        );
        let (reason, note) = match &outage {
            Some(f) => ("api_error", Some(format!("model API error {}", f.note()))),
            // A failed exit: the CLI's own error line, which the owner sees if
            // it repeats until the bot pauses (`bot::finish`).
            None if reason == "exit" && code != Some(0) && note.is_none() => {
                let line = crate::failure::error_line(log, &run.log_path);
                let note = match crate::harness::get(&run.harness) {
                    Some(h) => line.map(|l| format!("{} error: {l}", h.display)),
                    None => line,
                };
                (reason, note)
            }
            None => (reason, note),
        };
        self.store.request::<serde_json::Value>(
            "bot_finish",
            json!({"usage":usage,"run":run.run_id,"code":code,"reason":reason,"session_id":run.session_id,"note":note}),
        )?;
        self.store.log_bot(run.run_id, run.log_path, true)
    }

    /// Kills live bot runs on dispatcher shutdown; not counted as failures.
    pub(super) fn stop_bots(&mut self) -> Result<()> {
        for p in std::mem::take(&mut self.preparing) {
            self.store.request::<serde_json::Value>(
                "bot_finish",
                json!({"run":p.claimed.run,"code":null,"reason":"dispatcher_stopped","note":null}),
            )?;
        }
        let mut runs = std::mem::take(&mut self.bots);
        for run in &mut runs {
            kill_child(&mut run.child);
        }
        for run in runs {
            self.finish_bot(run, None, "dispatcher_stopped", None)?;
        }
        Ok(())
    }
}
