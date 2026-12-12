//! The voice correction run (`[experimental] voice_fix`, axe-core
//! `voice.rs`): after the node transcribes a voice input, a one-off run of
//! the bot's own runtime fixes the transcript's likely mis-recognitions,
//! with the harness's built-in model and effort, no tools and no session.
//! It never fails a voice input: any error, or a run longer than
//! [`voice::FIX_TIMEOUT`], keeps the raw transcript and records why under
//! `correction.error`.
use std::io::Read;
use std::os::unix::process::CommandExt;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};

use crate::runtime::Runtime;
use crate::transcribe::Transcript;
use crate::voice::{self, Correction};

/// One bot's correction: its current runtime, that runtime's CLI program
/// (its agent command's first word) and the bot's glossary.
#[derive(Debug, Clone)]
pub struct Fixer {
    pub runtime: Runtime,
    pub program: String,
    pub glossary: String,
    pub timeout: Duration,
}

impl Fixer {
    /// Corrects `t` in place: `corrected` on success, `correction` either
    /// way. A transcript without text (failed, silent) is left alone, as is
    /// one on a harness with no built-in default (no `correction`).
    pub fn fix(&self, t: &mut Transcript, context: &[String]) {
        let Some(raw) = t.text.clone().filter(|s| !s.trim().is_empty()) else {
            return;
        };
        let system = voice::system_prompt(&self.glossary);
        let input = voice::input(&raw, context);
        let Some((argv, fix)) =
            voice::correction_argv(&self.runtime.harness, &self.program, &system, &input)
        else {
            return;
        };
        let started = Instant::now();
        let mut c = Correction {
            harness: self.runtime.harness.clone(),
            runtime: self.runtime.name.clone(),
            model: fix.model.into(),
            effort: fix.effort.into(),
            ..Default::default()
        };
        let r = self
            .run(&argv)
            .and_then(|out| voice::parse_output(fix, &out))
            .and_then(|f| Ok((voice::accept(&raw, &f.text)?, f)));
        c.ms = started.elapsed().as_millis() as u64;
        match r {
            Ok((text, f)) => {
                c.input_tokens = f.input_tokens;
                c.output_tokens = f.output_tokens;
                c.cost_usd = f.cost_usd;
                t.corrected = Some(text);
            }
            Err(e) => c.error = Some(one_line(&format!("{e:#}"))),
        }
        t.correction = Some(c);
    }

    /// Runs `argv` with the runtime's login environment in an empty scratch
    /// folder, stdin closed, killed (its whole process group) past the
    /// timeout; its stdout.
    fn run(&self, argv: &[String]) -> Result<String> {
        let dir = std::env::temp_dir().join(format!("axe-voice-fix-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).with_context(|| format!("create {}", dir.display()))?;
        let r = self.run_in(argv, &dir);
        let _ = std::fs::remove_dir_all(&dir);
        r
    }

    fn run_in(&self, argv: &[String], dir: &PathBuf) -> Result<String> {
        let (set, remove) = self.runtime.env();
        let mut cmd = Command::new(&argv[0]);
        cmd.args(&argv[1..])
            .current_dir(dir)
            .process_group(0)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        for k in remove {
            cmd.env_remove(k);
        }
        for (k, v) in set {
            cmd.env(k, v);
        }
        let mut child = cmd.spawn().with_context(|| format!("start {}", argv[0]))?;
        let mut stdout = child.stdout.take().expect("piped");
        let mut stderr = child.stderr.take().expect("piped");
        let out = std::thread::spawn(move || {
            let mut s = String::new();
            let _ = stdout.read_to_string(&mut s);
            s
        });
        let err = std::thread::spawn(move || {
            let mut s = String::new();
            let _ = stderr.read_to_string(&mut s);
            s
        });
        let deadline = Instant::now() + self.timeout;
        let status = loop {
            if let Some(s) = child.try_wait()? {
                break Some(s);
            }
            if Instant::now() >= deadline {
                crate::agent_proc::kill_child(&mut child);
                break None;
            }
            std::thread::sleep(Duration::from_millis(50));
        };
        let out = out.join().unwrap_or_default();
        let err = err.join().unwrap_or_default();
        let Some(status) = status else {
            bail!("timed out after {} s", self.timeout.as_secs());
        };
        // A CLI that reports its own failure in its output (Claude Code's
        // `is_error`) is read even on a non-zero exit.
        if !status.success() && out.trim().is_empty() {
            bail!("exited with {status}: {}", one_line(&err));
        }
        Ok(out)
    }
}

fn one_line(s: &str) -> String {
    let s = s.split_whitespace().collect::<Vec<_>>().join(" ");
    match s.char_indices().nth(300) {
        Some((i, _)) => format!("{}…", &s[..i]),
        None => s,
    }
}
