//! This node's speech-to-text models (store doc
//! harvis/docs/decisions/axe-stt-model-choice.md §2): which it supports and
//! has installed ([`Stt::report`], sent on register and with every
//! admission report), the model the server set for it (`nodes.stt_model`,
//! on the admission reply: [`Stt::set_configured`]), and the installs the
//! server relays (`stt_install`, `stt_cancel`, `stt_rm`: [`Stt::job`]).
//! Downloads run on their own threads, one per model, with progress in the
//! report and a cancel that stops them; the cache folder's per-item locks
//! keep a second process (Axe Desktop's `axe stt install --local` on the
//! same Mac) from racing one.
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use serde_json::{json, Value};

use crate::transcribe::{self, ModelSpec, Platform};

/// A pin's fetch, shared with the download threads ([`transcribe::download`]).
pub type FetchFn =
    dyn Fn(&transcribe::Pin, &std::path::Path, transcribe::Watch) -> Result<()> + Send + Sync;

/// How long a voice message waits for its model's download.
pub const INSTALL_WAIT: Duration = Duration::from_secs(15 * 60);

/// One model's install in flight, or how the last one ended.
struct Install {
    done: u64,
    total: u64,
    cancel: Arc<AtomicBool>,
    /// `None` while it runs; `Some(Ok)` installed, `Some(Err)` failed or
    /// cancelled.
    ended: Option<std::result::Result<(), String>>,
}

#[derive(Default)]
struct State {
    /// `nodes.stt_model` as the server last said; `None` is the default.
    configured: Option<String>,
    /// The configured model whose install this node already started (or
    /// was told to stop), so a cancel or a failure is not retried on every
    /// report.
    reconciled: Option<String>,
    installs: BTreeMap<String, Install>,
    /// When progress last counted as a change.
    progress_at: Option<Instant>,
}

/// The node's speech-to-text state, shared by the node loop (transcribing,
/// reporting) and the control socket (relayed jobs).
#[derive(Clone)]
pub struct Stt {
    cache: Option<PathBuf>,
    platform: Platform,
    state: Arc<Mutex<State>>,
    /// Bumped on every change the report shows (progress at most once a
    /// second), so the node reports it at once.
    version: Arc<AtomicU64>,
    fetch: Arc<FetchFn>,
}

impl Stt {
    /// The models of this machine, cached in `cache` (`None`: no cache
    /// folder, so nothing installs).
    pub fn new(cache: Option<PathBuf>) -> Stt {
        Stt::with(cache, Platform::current(), Arc::new(transcribe::download))
    }

    /// [`Stt::new`] for platform `platform`, fetching with `fetch` (tests).
    pub fn with(cache: Option<PathBuf>, platform: Platform, fetch: Arc<FetchFn>) -> Stt {
        Stt {
            cache,
            platform,
            state: Arc::default(),
            version: Arc::default(),
            fetch,
        }
    }

    pub fn cache(&self) -> Option<&PathBuf> {
        self.cache.as_ref()
    }

    /// Changes once the report changed.
    pub fn version(&self) -> u64 {
        self.version.load(Ordering::SeqCst)
    }

    fn bump(&self) {
        self.version.fetch_add(1, Ordering::SeqCst);
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Model `id`, if this node supports it.
    fn spec(&self, id: &str) -> Result<&'static ModelSpec> {
        transcribe::supported(&self.platform)
            .into_iter()
            .find(|m| m.id == id)
            .with_context(|| {
                format!(
                    "speech model {id:?} is not supported on this node ({}/{})",
                    self.platform.os, self.platform.arch
                )
            })
    }

    /// The model voice messages use: the configured one, else the default.
    pub fn active(&self) -> &'static ModelSpec {
        let configured = self.lock().configured.clone();
        configured
            .and_then(|id| self.spec(&id).ok())
            .or_else(|| transcribe::model(transcribe::DEFAULT_MODEL))
            .expect("the default model is in the catalog")
    }

    fn installed(&self, m: &ModelSpec) -> bool {
        self.cache
            .as_ref()
            .is_some_and(|c| transcribe::installed(c, m, &self.platform))
    }

    /// What the node reports (`stt` on register and admission reports):
    /// the supported models with their install status and progress.
    pub fn report(&self) -> Value {
        let st = self.lock();
        let models: Vec<Value> = transcribe::supported(&self.platform)
            .into_iter()
            .map(|m| {
                let mut v = json!({
                    "id": m.id,
                    "label": m.label,
                    "blurb": m.blurb,
                    "engine": m.engine,
                    "accelerator": transcribe::accelerator(m, &self.platform),
                    "os_specific": m.engine == transcribe::EngineKind::AppleSpeech,
                    "size_bytes": transcribe::download_bytes(m, &self.platform),
                    "languages": m.languages,
                });
                let install = st.installs.get(m.id);
                let status = match install.map(|i| &i.ended) {
                    Some(None) => "downloading",
                    _ if self.installed(m) => "installed",
                    Some(Some(Err(_))) => "error",
                    _ => "not_installed",
                };
                v["status"] = json!(status);
                if let Some(i) = install {
                    if status == "downloading" {
                        v["downloaded_bytes"] = json!(i.done);
                        v["total_bytes"] = json!(i.total);
                    }
                    if let (Some(Some(Err(e))), "error") = (Some(&i.ended), status) {
                        v["error"] = json!(e);
                    }
                }
                v
            })
            .collect();
        json!({
            "configured": st.configured,
            "default": transcribe::DEFAULT_MODEL,
            "models": models,
        })
    }

    /// The server's setting for this node (`stt_model` on the admission
    /// reply): when it names a model this node has not installed, its
    /// download starts, once per setting (a cancel or failure stays until
    /// the setting changes or an install is asked for again).
    pub fn set_configured(&self, model: Option<String>) {
        let start = {
            let mut st = self.lock();
            if st.configured != model {
                st.configured = model.clone();
                self.bump();
            }
            match &model {
                Some(id) if st.reconciled.as_deref() != Some(id.as_str()) => {
                    st.reconciled = Some(id.clone());
                    Some(id.clone())
                }
                Some(_) => None,
                None => {
                    st.reconciled = None;
                    None
                }
            }
        };
        if let Some(id) = start {
            match self.spec(&id) {
                Ok(m) if !self.installed(m) => {
                    if let Err(e) = self.install(&id) {
                        axe_core::warn!("axe node: speech model {id}: {e:#}");
                    }
                }
                Ok(_) => {}
                Err(e) => axe_core::warn!("axe node: {e:#}"),
            }
        }
    }

    /// Starts downloading model `id` (no-op when installed or already
    /// downloading); returns its report entry.
    pub fn install(&self, id: &str) -> Result<Value> {
        let m = self.spec(id)?;
        let cache = self
            .cache
            .clone()
            .context("this node has no cache folder for speech models")?;
        if self.installed(m) {
            return Ok(json!({"model": id, "status": "installed"}));
        }
        let cancel = {
            let mut st = self.lock();
            if let Some(Install { ended: None, .. }) = st.installs.get(id) {
                return Ok(json!({"model": id, "status": "downloading"}));
            }
            let cancel = Arc::new(AtomicBool::new(false));
            st.installs.insert(
                id.to_string(),
                Install {
                    done: 0,
                    total: transcribe::download_bytes(m, &self.platform),
                    cancel: Arc::clone(&cancel),
                    ended: None,
                },
            );
            cancel
        };
        self.bump();
        axe_core::info!("axe node: speech model {id}: downloading");
        let me = self.clone();
        let id = id.to_string();
        std::thread::spawn(move || {
            let progress = |done: u64, total: u64| {
                let mut st = me.lock();
                if let Some(i) = st.installs.get_mut(&id) {
                    i.done = done;
                    i.total = total;
                }
                let due = st
                    .progress_at
                    .is_none_or(|at| at.elapsed() >= Duration::from_secs(1));
                if due {
                    st.progress_at = Some(Instant::now());
                    drop(st);
                    me.bump();
                }
            };
            let fetch = |p: &transcribe::Pin, to: &std::path::Path, w: transcribe::Watch| {
                (me.fetch)(p, to, w)
            };
            let r = transcribe::install_model(&cache, m, &me.platform, &fetch, &cancel, &progress);
            match &r {
                Ok(()) => axe_core::info!("axe node: speech model {id}: installed"),
                Err(e) => axe_core::warn!("axe node: speech model {id}: {e:#}"),
            }
            if let Some(i) = me.lock().installs.get_mut(&id) {
                i.ended = Some(r.map_err(|e| format!("{e:#}")));
            }
            me.bump();
        });
        Ok(json!({"model": m.id, "status": "downloading"}))
    }

    /// Stops model `id`'s download; its partial files are removed.
    pub fn cancel(&self, id: &str) -> Result<Value> {
        let st = self.lock();
        match st.installs.get(id) {
            Some(Install {
                ended: None,
                cancel,
                ..
            }) => {
                cancel.store(true, Ordering::SeqCst);
                axe_core::info!("axe node: speech model {id}: download cancelled");
                Ok(json!({"model": id, "status": "cancelling"}))
            }
            _ => bail!("speech model {id} is not downloading"),
        }
    }

    /// Removes model `id`'s cached files (and its engine when no other
    /// installed model uses it). The active model is kept unless `force`.
    pub fn remove(&self, id: &str, force: bool) -> Result<Value> {
        let m = self.spec(id)?;
        let cache = self
            .cache
            .clone()
            .context("this node has no cache folder for speech models")?;
        if !force && self.active().id == id {
            bail!("speech model {id} is this node's active model; pick another first (or force)");
        }
        if matches!(
            self.lock().installs.get(id),
            Some(Install { ended: None, .. })
        ) {
            bail!("speech model {id} is downloading; cancel it first");
        }
        let removed = transcribe::remove_model(&cache, m, &self.platform)?;
        self.lock().installs.remove(id);
        self.bump();
        axe_core::info!("axe node: speech model {id}: removed {removed:?}");
        Ok(json!({"model": id, "removed": removed}))
    }

    /// A relayed job (`stt_install`, `stt_cancel`, `stt_rm`): its answer,
    /// or `{"error"}`.
    pub fn job(&self, q: &Value) -> Value {
        let id = q["model"].as_str().unwrap_or_default();
        let r = match q["kind"].as_str() {
            Some("stt_install") => self.install(id),
            Some("stt_cancel") => self.cancel(id),
            Some("stt_rm") => self.remove(id, q["force"] == true),
            _ => Err(anyhow::anyhow!("unknown speech job")),
        };
        r.unwrap_or_else(|e| json!({"error": format!("{e:#}")}))
    }

    /// The engine for a voice message: the active model, installed first
    /// when it is not (a download the report shows, which a cancel stops),
    /// waiting at most [`INSTALL_WAIT`]. `Err` says why it cannot run.
    pub fn engine(&self) -> Result<transcribe::Local> {
        let m = self.active();
        let cache = self
            .cache
            .clone()
            .context("no cache folder for the speech engine")?;
        if !self.installed(m) {
            self.install(m.id)?;
            let until = Instant::now() + INSTALL_WAIT;
            loop {
                std::thread::sleep(Duration::from_millis(250));
                let ended = self.lock().installs.get(m.id).and_then(|i| i.ended.clone());
                match ended {
                    Some(Ok(())) => break,
                    Some(Err(e)) => bail!("speech model {} is not installed: {e}", m.id),
                    None if Instant::now() >= until => bail!(
                        "speech model {} is still downloading after {} min",
                        m.id,
                        INSTALL_WAIT.as_secs() / 60
                    ),
                    None => {}
                }
            }
        }
        let mut e = transcribe::Local::new(m, cache);
        e.platform = self.platform.clone();
        Ok(e)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn linux() -> Platform {
        Platform {
            os: "linux".into(),
            arch: "x86_64".into(),
            macos: None,
        }
    }

    /// A fetch that writes each pin's file after a gate opens; archives get
    /// the engine binary.
    fn fake(gate: Arc<AtomicBool>) -> Arc<FetchFn> {
        Arc::new(move |pin, to, w| {
            (w.progress)(pin.bytes / 2);
            while !gate.load(Ordering::SeqCst) {
                if w.cancel.load(Ordering::SeqCst) {
                    bail!(transcribe::CANCELLED);
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            match pin.layout {
                transcribe::Layout::File { .. } | transcribe::Layout::Files(_) => {
                    std::fs::write(to, b"w")?
                }
                transcribe::Layout::TarBz2 { keep } => {
                    let f = std::fs::File::create(to)?;
                    let mut t = tar::Builder::new(bzip2::write::BzEncoder::new(
                        f,
                        bzip2::Compression::fast(),
                    ));
                    for k in keep {
                        let mut h = tar::Header::new_gnu();
                        h.set_size(1);
                        h.set_mode(0o755);
                        h.set_cksum();
                        t.append_data(&mut h, format!("top/{k}"), &b"x"[..])?;
                    }
                    t.into_inner()?.finish()?;
                }
            }
            Ok(())
        })
    }

    fn status(s: &Stt, id: &str) -> Value {
        s.report()["models"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["id"] == id)
            .cloned()
            .unwrap()
    }

    fn wait(s: &Stt, id: &str, want: &str) -> Value {
        for _ in 0..500 {
            let v = status(s, id);
            if v["status"] == want {
                return v;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        panic!("{id} never {want}: {}", status(s, id));
    }

    #[test]
    fn reports_downloads_cancels_and_removes() {
        let dir = tempfile::tempdir().unwrap();
        let gate = Arc::new(AtomicBool::new(false));
        let s = Stt::with(Some(dir.path().into()), linux(), fake(Arc::clone(&gate)));
        let r = s.report();
        assert_eq!(r["default"], "sensevoice-small");
        assert_eq!(r["configured"], Value::Null);
        let ids: Vec<_> = r["models"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m["id"].as_str().unwrap().to_string())
            .collect();
        assert_eq!(
            ids,
            [
                "sensevoice-small",
                "whisper-small",
                "whisper-large-v3-turbo"
            ]
        );
        assert_eq!(status(&s, "whisper-small")["status"], "not_installed");
        assert_eq!(status(&s, "whisper-small")["accelerator"], "cpu");

        // Unsupported here: refused.
        assert!(
            s.job(&json!({"kind": "stt_install", "model": "apple-speech"}))["error"]
                .as_str()
                .unwrap()
                .contains("not supported on this node")
        );

        // Install, then cancel mid-download: nothing left, status back.
        let v0 = s.version();
        s.job(&json!({"kind": "stt_install", "model": "whisper-small"}));
        let v = wait(&s, "whisper-small", "downloading");
        assert!(v["total_bytes"].as_u64().unwrap() > 0);
        assert!(s.version() > v0);
        // A second install of the same model does not start another.
        assert_eq!(
            s.job(&json!({"kind": "stt_install", "model": "whisper-small"}))["status"],
            "downloading"
        );
        assert_eq!(
            s.job(&json!({"kind": "stt_cancel", "model": "whisper-small"}))["status"],
            "cancelling"
        );
        let v = wait(&s, "whisper-small", "error");
        assert_eq!(v["error"], "cancelled");
        assert!(!dir.path().join("models/whisper-small-q5_1").exists());

        // Again, to the end.
        gate.store(true, Ordering::SeqCst);
        s.job(&json!({"kind": "stt_install", "model": "whisper-small"}));
        wait(&s, "whisper-small", "installed");

        // The configured model is the active one and cannot be removed
        // without force; another can.
        s.set_configured(Some("whisper-small".into()));
        assert_eq!(s.active().id, "whisper-small");
        assert_eq!(s.report()["configured"], "whisper-small");
        assert!(
            s.job(&json!({"kind": "stt_rm", "model": "whisper-small"}))["error"]
                .as_str()
                .unwrap()
                .contains("active model")
        );
        s.set_configured(None);
        assert_eq!(s.active().id, "sensevoice-small");
        let r = s.job(&json!({"kind": "stt_rm", "model": "whisper-small"}));
        assert!(r["error"].is_null(), "{r}");
        assert_eq!(status(&s, "whisper-small")["status"], "not_installed");
    }

    #[test]
    fn a_configured_model_downloads_once_per_setting() {
        let dir = tempfile::tempdir().unwrap();
        let gate = Arc::new(AtomicBool::new(false));
        let s = Stt::with(Some(dir.path().into()), linux(), fake(Arc::clone(&gate)));
        s.set_configured(Some("whisper-large-v3-turbo".into()));
        wait(&s, "whisper-large-v3-turbo", "downloading");
        s.cancel("whisper-large-v3-turbo").unwrap();
        wait(&s, "whisper-large-v3-turbo", "error");
        // The same setting on the next report: not restarted after a cancel.
        s.set_configured(Some("whisper-large-v3-turbo".into()));
        std::thread::sleep(Duration::from_millis(50));
        assert_eq!(status(&s, "whisper-large-v3-turbo")["status"], "error");
        // A new setting starts its own.
        gate.store(true, Ordering::SeqCst);
        s.set_configured(Some("whisper-small".into()));
        wait(&s, "whisper-small", "installed");
    }

    #[test]
    fn a_voice_message_installs_the_default_visibly() {
        let dir = tempfile::tempdir().unwrap();
        let gate = Arc::new(AtomicBool::new(true));
        let s = Stt::with(Some(dir.path().into()), linux(), fake(gate));
        let e = s.engine().unwrap();
        assert_eq!(e.spec.id, "sensevoice-small");
        assert_eq!(status(&s, "sensevoice-small")["status"], "installed");
        // No cache folder: a reason, not a panic.
        let none = Stt::with(None, linux(), fake(Arc::new(AtomicBool::new(true))));
        assert!(none.engine().is_err());
    }
}
