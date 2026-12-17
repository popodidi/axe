//! The node's link to the server: its operation journal (`<state>/journal.json`),
//! the requests it sends as named operations (`remote::operation`) and the
//! control socket the server pushes aborts, logins and log reads down. The
//! server side of the protocol is `remote.rs`.
use crate::client::Client;
use crate::db;
use crate::remote::{epoch, field, journaled, socket_config};
use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::time::Duration;

#[derive(Default, Serialize, Deserialize)]
pub struct Journal {
    pub id: String,
    pub generation: String,
    pub pending: Option<Value>,
    pub logs: BTreeMap<i64, LocalLog>,
    /// Bot run logs, keyed by bot run id (a separate id space from task runs).
    #[serde(default)]
    pub bot_logs: BTreeMap<i64, LocalLog>,
}
#[derive(Serialize, Deserialize)]
pub struct LocalLog {
    pub path: PathBuf,
    pub finished: bool,
}
pub struct Store {
    pub aborts: Arc<Mutex<Vec<i64>>>,
    /// Runtimes a sealed form or device login just logged in; the node
    /// checks each login at once (`runtime::Registry::check_now`).
    pub logins: crate::sealed::LoggedIn,
    /// Runtime registry changes from the owner (`runtime_add`,
    /// `runtime_remove`), applied by the node between picks.
    pub runtime_jobs: crate::sealed::RuntimeJobs,
    /// The node loop's runtime registry, for the sealed form desk.
    pub runtimes: crate::runtime::Snapshot,
    pub client: Client,
    pub journal: Arc<Mutex<Journal>>,
    /// What the server said about itself on the last `register` (the
    /// older-server default until then).
    pub server: Arc<Mutex<crate::bot::ServerInfo>>,
    path: PathBuf,
    _lock: std::fs::File,
    pub stop: Arc<AtomicBool>,
    pub draining: Arc<AtomicBool>,
    /// The drain the server holds for this node (`axe node drain`, store
    /// doc harvis/docs/decisions/axe-multi-node-ux.md decision A), as its
    /// register, admission replies and control-socket queries say.
    pub server_drain: Arc<Mutex<ServerDrain>>,
    /// This process's id on the control socket: the server refuses a
    /// second process for the node while this one answers.
    pub instance: String,
    /// Its speech-to-text models (`stt.rs`): reported on register and with
    /// admission, installed on the server's relayed jobs.
    pub stt: crate::stt::Stt,
}

/// A server-side drain ([`Store::server_drain`]).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ServerDrain {
    pub draining: bool,
    /// Its long-running services stop too (`--stop-services`).
    pub stop_services: bool,
}

impl ServerDrain {
    /// The drain a server reply or query carries (`"drain"`); `None` when
    /// it carries none (an older server).
    pub fn of(v: &Value) -> Option<ServerDrain> {
        let d = v.get("drain")?;
        Some(ServerDrain {
            draining: d["draining"] == true,
            stop_services: d["stop_services"] == true,
        })
    }
}

/// Records drain `d` (when the reply said one), logging a change.
pub fn set_drain(slot: &Mutex<ServerDrain>, d: Option<ServerDrain>) {
    let Some(d) = d else { return };
    let mut cur = slot.lock().unwrap();
    if *cur != d {
        match (d.draining, d.stop_services) {
            (true, true) => axe_core::info!("axe node: drained by the server; services stop too"),
            (true, false) => axe_core::info!("axe node: drained by the server (soft drain)"),
            _ => axe_core::info!("axe node: undrained by the server"),
        }
        *cur = d;
    }
}
pub fn save(path: &Path, journal: &Journal) -> Result<()> {
    use std::io::Write;
    let tmp = path.with_extension("tmp");
    let mut file = std::fs::File::create(&tmp)?;
    file.write_all(&serde_json::to_vec(journal)?)?;
    file.sync_all()?;
    std::fs::rename(tmp, path)?;
    std::fs::File::open(path.parent().context("journal parent")?)?.sync_all()?;
    Ok(())
}
/// The recovery command an operator runs after a node stopped mid-run.
const RECONCILE: &str = "axe node --reconcile-note '<note>'";

/// The startup refusal for a journal with unfinished runs: the exact
/// recovery command, and whether the server is newer than this node (then a
/// matching node must be installed first, or it stops again). `server` is
/// `GET /api/version`, `None` when it could not be read.
fn unresolved_journal(path: &Path, server: Option<&axe_core::version::Version>) -> String {
    use axe_core::version::PROTOCOL;
    let skew = match server {
        Some(v) if v.protocol > PROTOCOL || v.min_protocol > PROTOCOL => format!(
            "the server is newer (its protocol {}, min {}; this node {PROTOCOL}): install a node matching the server first, or it stops again",
            v.protocol, v.min_protocol
        ),
        Some(v) => format!(
            "the server is not newer (its protocol {}; this node {PROTOCOL})",
            v.protocol
        ),
        None => format!("server protocol unknown (this node {PROTOCOL})"),
    };
    format!(
        "unresolved node journal {}; confirm no old workers are alive, then run: {RECONCILE} (escalates the interrupted tasks); {skew}",
        path.display()
    )
}

impl Store {
    pub fn open(
        cfg: &crate::config::Config,
        stop: Arc<AtomicBool>,
        reconcile: Option<&str>,
    ) -> Result<Self> {
        Self::open_with(cfg, Client::from_env("dispatcher".into()), stop, reconcile)
    }

    /// `open` against an explicit server client (tests pass an isolated server).
    pub fn open_with(
        cfg: &crate::config::Config,
        client: Client,
        stop: Arc<AtomicBool>,
        reconcile: Option<&str>,
    ) -> Result<Self> {
        Self::open_adopting(cfg, client, stop, reconcile, &[])
    }

    /// `open_with` in a process that adopts task runs `adopt` across a
    /// self-upgrade re-exec: the journal's open runs must be exactly those
    /// (they are still running, as this process's children), and the server
    /// is not asked whether it holds open runs (it holds those).
    pub fn open_adopting(
        cfg: &crate::config::Config,
        client: Client,
        stop: Arc<AtomicBool>,
        reconcile: Option<&str>,
        adopt: &[i64],
    ) -> Result<Self> {
        use fs2::FileExt;
        let dir = cfg.log_dir().join(".dispatcher");
        std::fs::create_dir_all(&dir)?;
        let lock = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(dir.join("lock"))?;
        lock.try_lock_exclusive()
            .context("another node uses this journal")?;
        let path = dir.join("journal.json");
        // A node key names its node (`axe node add`): the node is that id.
        let bound = key_node(&client);
        let mut journal: Journal = if path.exists() {
            serde_json::from_slice(&std::fs::read(&path)?)?
        } else {
            Journal {
                id: bound
                    .clone()
                    .unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
                generation: String::new(),
                ..Default::default()
            }
        };
        if let Some(id) = bound.filter(|id| *id != journal.id) {
            let open = journal.pending.is_some()
                || journal
                    .logs
                    .values()
                    .chain(journal.bot_logs.values())
                    .any(|l| !l.finished);
            if open {
                bail!(
                    "this node's key speaks for node {id}, but its journal ({}) is node {} with open runs; \
                     finish them with the old key (or reconcile: {RECONCILE}) before switching keys",
                    path.display(),
                    journal.id
                );
            }
            axe_core::info!(
                "axe node: this key speaks for node {id}; was {}",
                journal.id
            );
            journal.id = id;
            journal.generation.clear();
        }
        if let Some(note) = reconcile {
            if note.trim().is_empty() {
                bail!("reconciliation requires an audit note");
            }
            let _: Value = Client::from_env("ops".into()).send(
                "POST",
                "/api/dispatcher/reconcile",
                json!({"id":journal.id,"generation":journal.generation,"note":note}),
            )?;
            journal.pending = None;
            for log in journal
                .logs
                .values_mut()
                .chain(journal.bot_logs.values_mut())
            {
                log.finished = true;
            }
            journal.generation.clear();
        }
        let mut open_runs: Vec<i64> = journal
            .logs
            .iter()
            .filter(|(_, l)| !l.finished)
            .map(|(id, _)| *id)
            .collect();
        let mut handed = adopt.to_vec();
        open_runs.sort_unstable();
        handed.sort_unstable();
        if !adopt.is_empty() && reconcile.is_none() && open_runs != handed {
            bail!("the journal's open runs {open_runs:?} are not the handed-over runs {handed:?}");
        }
        if journal.pending.is_some()
            || journal.bot_logs.values().any(|l| !l.finished)
            || (adopt.is_empty() && !open_runs.is_empty())
        {
            let server = client
                .clone()
                .fail_fast(Duration::from_secs(5))
                .get::<axe_core::version::Version>("/api/version", &[]);
            bail!("{}", unresolved_journal(&path, server.as_ref().ok()));
        }
        let check: Value = match adopt.is_empty() {
            true => client.send("POST", "/api/dispatcher/recovery", json!({"id":journal.id}))?,
            false => json!({}),
        };
        if check["unresolved"] == true {
            bail!(
                "server has unresolved runs or claims; confirm no old workers are alive, then run: {RECONCILE}"
            );
        }
        save(&path, &journal)?;
        Ok(Self {
            aborts: Arc::default(),
            logins: Arc::default(),
            runtime_jobs: Arc::default(),
            runtimes: Arc::default(),
            client,
            journal: Arc::new(Mutex::new(journal)),
            server: Arc::default(),
            path,
            _lock: lock,
            stop,
            draining: Arc::new(AtomicBool::new(false)),
            server_drain: Arc::default(),
            instance: uuid::Uuid::new_v4().to_string(),
            stt: crate::stt::Stt::new(crate::transcribe::default_dir()),
        })
    }
    pub fn request<T: serde::de::DeserializeOwned>(&self, op: &str, body: Value) -> Result<T> {
        let durable = journaled(op);
        let request = {
            let mut j = self.journal.lock().unwrap();
            // `sent_at` stays the same on every resend: the server refuses a
            // resend too old for its replay cache (`remote::OperationExpired`).
            let v = json!({"dispatcher":j.id,"generation":j.generation,"operation_id":uuid::Uuid::new_v4().to_string(),"op":op,"body":body,"sent_at":epoch()});
            if durable {
                j.pending = Some(v.clone());
                save(&self.path, &j)?;
            }
            v
        };
        let mut delay = 1;
        loop {
            match self
                .client
                .send::<Value>("POST", "/api/dispatcher/operation", request.clone())
            {
                Ok(v) => {
                    let mut j = self.journal.lock().unwrap();
                    if durable {
                        j.pending = None;
                        save(&self.path, &j)?;
                    }
                    return Ok(serde_json::from_value(v)?);
                }
                Err(e) => {
                    if self.stop.load(Ordering::SeqCst) {
                        return Err(e);
                    }
                    // Refused at the protocol gate, before the server read
                    // it: nothing was applied, so nothing stays pending (a
                    // node paused on skew restarts or upgrades cleanly).
                    if durable && crate::version::UpgradeRequired::of(&e).is_some() {
                        let mut j = self.journal.lock().unwrap();
                        j.pending = None;
                        save(&self.path, &j)?;
                    }
                    if !crate::client::retryable(&e) {
                        return Err(e);
                    }
                    axe_core::warn!("axe node: server unavailable; retaining operation: {e}");
                    for _ in 0..delay * 10 {
                        if self.stop.load(Ordering::SeqCst) {
                            return Err(e);
                        }
                        std::thread::sleep(Duration::from_millis(100));
                    }
                    delay = (delay * 2).min(10);
                }
            }
        }
    }
    pub fn log(&self, run: i64, path: PathBuf, finished: bool) -> Result<()> {
        let mut j = self.journal.lock().unwrap();
        j.logs.insert(run, LocalLog { path, finished });
        save(&self.path, &j)
    }
    pub fn log_bot(&self, run: i64, path: PathBuf, finished: bool) -> Result<()> {
        let mut j = self.journal.lock().unwrap();
        j.bot_logs.insert(run, LocalLog { path, finished });
        save(&self.path, &j)
    }
}

/// The reply for a finished run whose log is gone from the node: log
/// retention pruned it (`retention.rs`). Its usage stays in the server.
fn pruned() -> Value {
    json!({"unavailable":"Log pruned by the node's log retention","pruned":true})
}

impl Store {
    /// Dispatcher dials out; no inbound port or shared filesystem is needed.
    pub fn start_control(&self, cfg: &crate::config::Config) -> Result<()> {
        use tungstenite::client::IntoClientRequest;
        let (ready_tx, ready_rx) = std::sync::mpsc::sync_channel(1);
        let aborts = Arc::clone(&self.aborts);
        let journal = Arc::clone(&self.journal);
        let server = Arc::clone(&self.server);
        let stop = Arc::clone(&self.stop);
        let path = self.path.clone();
        let log_root = cfg.log_dir();
        let base = self.client.base().to_owned();
        let control = self.client.clone();
        let server_drain = Arc::clone(&self.server_drain);
        let instance = self.instance.clone();
        let node_jobs = Arc::clone(&self.runtime_jobs);
        let stt = self.stt.clone();
        let auto_upgrade = cfg.node.auto_upgrade.as_str();
        // Tunnels: the node's own target policy, and how it dials back.
        let tunnel_policy = Arc::new(crate::tunnel::Policy::new(&cfg.tunnels.allow, &base));
        let tunnel_server = crate::tunnel::Server {
            base: base.clone(),
            client: self.client.clone(),
            idle: Duration::from_secs(
                cfg.tunnels
                    .websocket_idle_seconds
                    .max(cfg.tunnels.http_idle_seconds),
            ),
        };
        // Sealed forms: the node key is made on first start.
        let desk = {
            let id = self.journal.lock().unwrap().id.clone();
            match crate::sealed::Desk::open(cfg, &id) {
                Ok(d) => {
                    let d = d
                        .with_logged_in(Arc::clone(&self.logins))
                        .with_runtime_jobs(Arc::clone(&self.runtime_jobs))
                        .with_runtimes(Arc::clone(&self.runtimes));
                    axe_core::info!(
                        "axe node: sealed form key {} ({})",
                        d.key().fingerprint(),
                        cfg.forms.key_path().display()
                    );
                    Some(Arc::new(d))
                }
                Err(e) => {
                    axe_core::warn!("axe node: sealed forms disabled: {e:#}");
                    None
                }
            }
        };
        std::thread::spawn(move || {
            let mut first = true;
            while !stop.load(Ordering::SeqCst) {
                let result = (|| -> Result<()> {
                    let client = control.clone();
                    let (id, generation) = {
                        let j = journal.lock().unwrap();
                        (j.id.clone(), j.generation.clone())
                    };
                    let registered: Value = client.send(
                        "POST",
                        "/api/dispatcher/register",
                        json!({
                            "id": id,
                            "generation": generation,
                            "protocol": crate::version::PROTOCOL,
                            "build": crate::version::build(),
                            "auto_upgrade": auto_upgrade,
                            // It echoes each query's `rid`: the server
                            // may multiplex the control socket (P7).
                            "relay_ids": true,
                            // What the server keeps on the node's row and
                            // checks a joined node against.
                            "os": std::env::consts::OS,
                            "arch": std::env::consts::ARCH,
                            "machine_id": axe_core::node_identity::machine_id(),
                            // Its host name, the portal's title for it
                            // (held in memory, not on its row).
                            "host": axe_core::node_identity::host_name(),
                            "instance": instance,
                            // Its speech-to-text models (`stt.rs`).
                            "stt": stt.report(),
                        }),
                    )?;
                    set_drain(&server_drain, ServerDrain::of(&registered));
                    // A server before per-node models says nothing.
                    if let Some(m) = registered.get("stt_model") {
                        stt.set_configured(m.as_str().map(String::from));
                    }
                    let generation = field(&registered, "generation")?.to_owned();
                    *server.lock().unwrap() = crate::bot::ServerInfo::from_register(&registered);
                    {
                        let mut j = journal.lock().unwrap();
                        j.generation = generation.clone();
                        save(&path, &j)?;
                    }
                    let catalog: Vec<db::RunRecord> = client.send(
                        "POST",
                        "/api/dispatcher/log-catalog",
                        json!({"id":id,"generation":generation}),
                    )?;
                    let root = log_root.canonicalize()?;
                    let mut adopted = Vec::new();
                    {
                        let mut j = journal.lock().unwrap();
                        for r in catalog {
                            if let Ok(p) = Path::new(&r.log_path).canonicalize() {
                                if p.starts_with(&root) && p.is_file() {
                                    j.logs.entry(r.id).or_insert(LocalLog {
                                        path: p,
                                        finished: r.ended_at.is_some(),
                                    });
                                    adopted.push(r.id);
                                }
                            }
                        }
                        save(&path, &j)?;
                    }
                    let _: Value = client.send(
                        "POST",
                        "/api/dispatcher/adopt-logs",
                        json!({"id":id,"generation":generation,"runs":adopted}),
                    )?;
                    let url = format!(
                        "{}/api/dispatcher/connect?id={id}&generation={generation}&instance={instance}",
                        base.replacen("http", "ws", 1)
                    );
                    // Made per connection: a node identity's token is short-lived.
                    let token = client.token()?;
                    let mut request = url.into_client_request()?;
                    request.headers_mut().insert(
                        crate::version::PROTOCOL_HEADER,
                        crate::version::PROTOCOL.into(),
                    );
                    if let Some(t) = &token {
                        request
                            .headers_mut()
                            .insert("Authorization", format!("Bearer {t}").parse()?);
                    }
                    let (mut ws, _) = tungstenite::client::connect_with_config(
                        request,
                        Some(socket_config()),
                        3,
                    )?;
                    match ws.get_mut() {
                        tungstenite::stream::MaybeTlsStream::Plain(s) => {
                            s.set_read_timeout(Some(Duration::from_secs(20)))?;
                            s.set_write_timeout(Some(Duration::from_secs(10)))?;
                        }
                        tungstenite::stream::MaybeTlsStream::Rustls(s) => {
                            s.sock.set_read_timeout(Some(Duration::from_secs(20)))?;
                            s.sock.set_write_timeout(Some(Duration::from_secs(10)))?;
                        }
                        _ => bail!("unsupported dispatcher transport"),
                    }
                    if first {
                        let _ = ready_tx.send(Ok(()));
                        first = false;
                    }
                    while !stop.load(Ordering::SeqCst) {
                        let message = match ws.read() {
                            Ok(m) => m,
                            // A child's exit (SIGCHLD: an agent, a service,
                            // `axe --version` for node samples) interrupts a
                            // socket read that has a timeout even under
                            // SA_RESTART (signal(7)). Nothing was read: read
                            // again instead of dropping the connection.
                            Err(tungstenite::Error::Io(e))
                                if e.kind() == std::io::ErrorKind::Interrupted =>
                            {
                                continue
                            }
                            Err(e) => return Err(e.into()),
                        };
                        if !message.is_text() {
                            continue;
                        }
                        let q: Value = serde_json::from_str(message.to_text()?)?;
                        set_drain(&server_drain, ServerDrain::of(&q));
                        if q["dispatcher_generation"] == generation {
                            if let Some(ids) = q["aborts"].as_array() {
                                *aborts.lock().unwrap() =
                                    ids.iter().filter_map(Value::as_i64).collect();
                            }
                        }
                        // `log` reads a task run, `bot_log` a bot run: separate id spaces.
                        // `*_meta` returns the files recorded beside the log instead.
                        let kind = q["kind"].as_str().unwrap_or_default();
                        let response = if matches!(kind, "log_meta" | "bot_log_meta") {
                            let path = {
                                let j = journal.lock().unwrap();
                                let logs = if kind == "bot_log_meta" {
                                    &j.bot_logs
                                } else {
                                    &j.logs
                                };
                                q["run"]
                                    .as_i64()
                                    .and_then(|id| logs.get(&id))
                                    .map(|l| (l.path.clone(), l.finished))
                            };
                            match path {
                                Some((p, true)) if !p.exists() => pruned(),
                                // A bot's `system.md` is its latest system prompt.
                                Some((p, _)) => crate::run_log::run_files(
                                    &p,
                                    (kind == "bot_log_meta")
                                        .then(|| p.with_file_name("system.md"))
                                        .as_deref(),
                                ),
                                None => {
                                    json!({"unavailable":"Log not registered on this node"})
                                }
                            }
                        } else if q["kind"] == "log" || q["kind"] == "bot_log" {
                            let local = {
                                let j = journal.lock().unwrap();
                                let logs = if q["kind"] == "bot_log" {
                                    &j.bot_logs
                                } else {
                                    &j.logs
                                };
                                q["run"]
                                    .as_i64()
                                    .and_then(|id| logs.get(&id))
                                    .map(|l| (l.path.clone(), l.finished))
                            };
                            match local {
                                Some((path, true)) if !path.exists() => pruned(),
                                Some((path, finished)) => match crate::run_log::read(
                                    &path,
                                    q["after"].as_u64(),
                                    q["before"].as_u64(),
                                    q["generation"].as_str(),
                                    finished,
                                ) {
                                    Ok(page) => json!({"page":page,"log_complete":finished}),
                                    Err(e) => json!({"unavailable":e.to_string()}),
                                },
                                None => {
                                    json!({"unavailable":"Log not registered on this node"})
                                }
                            }
                        } else if q["kind"] == "daemon_log" {
                            // This process's own log (`GET /api/nodes/<name>/logs`).
                            let n = q["lines"].as_u64().unwrap_or(200) as usize;
                            json!({"lines": axe_core::log::recent(n.clamp(1, axe_core::log::RECENT_LINES))})
                        } else if matches!(kind, "stt_install" | "stt_cancel" | "stt_rm") {
                            // `/api/nodes/<name>/stt*`: a download starts on
                            // its own thread; the answer is at once.
                            stt.job(&q)
                        } else if q["kind"] == "tunnel_open" {
                            crate::tunnel::open(&tunnel_policy, &tunnel_server, &q)
                        } else if q["kind"] == "service_log" {
                            let lines = q["lines"].as_u64().unwrap_or(100).clamp(1, 2000) as usize;
                            match crate::dispatch::services::tail(
                                &log_root,
                                q["home"].as_str().unwrap_or_default(),
                                q["service"].as_str().unwrap_or_default(),
                                lines,
                            ) {
                                Ok(text) => json!({"text":text}),
                                Err(e) => json!({"unavailable":format!("{e:#}")}),
                            }
                        } else if matches!(
                            q["kind"].as_str(),
                            Some("admission_hold" | "admission_release")
                        ) {
                            crate::sealed::node_job(&node_jobs, &q)
                                .unwrap_or_else(|e| json!({"error": format!("{e:#}")}))
                        } else if matches!(
                            q["kind"].as_str(),
                            Some(
                                "form_sign"
                                    | "form_deliver"
                                    | "runtime_login"
                                    | "runtime_add"
                                    | "runtime_remove"
                                    | "runtime_install"
                                    | "runtime_upgrade"
                                    | "runtime_check"
                                    | "runtime_retry"
                            )
                        ) {
                            match &desk {
                                Some(d) => d.handle(&q, epoch()),
                                None => {
                                    json!({"error":"sealed forms are disabled on this node (see its log)"})
                                }
                            }
                        } else {
                            json!({"ok":true})
                        };
                        // A multiplexed server matches the reply by its
                        // query's request id.
                        let mut response = response;
                        if let (Some(rid), Some(o)) = (q.get("rid"), response.as_object_mut()) {
                            o.insert("rid".into(), rid.clone());
                        }
                        ws.send(tungstenite::Message::text(response.to_string()))?;
                    }
                    Ok(())
                })();
                if let Err(e) = result {
                    if first {
                        let _ = ready_tx.send(Err(e.to_string()));
                        return;
                    }
                    axe_core::warn!("axe node control disconnected: {e}");
                }
                for _ in 0..10 {
                    if stop.load(Ordering::SeqCst) {
                        return;
                    }
                    std::thread::sleep(Duration::from_millis(100));
                }
            }
        });
        ready_rx
            .recv_timeout(Duration::from_secs(30))?
            .map_err(anyhow::Error::msg)
    }
}

/// The node id (without `node:`) the client's key speaks for (`GET
/// /api/node/identity`, a key from `axe node add`); `None` for the legacy
/// token, an unbound key, or a server before node lifecycle.
fn key_node(client: &Client) -> Option<String> {
    let v: Value = client
        .clone()
        .fail_fast(Duration::from_secs(5))
        .get("/api/node/identity", &[])
        .ok()?;
    v["node"]
        .as_str()
        .and_then(axe_core::node_bind::dispatcher_of)
        .map(String::from)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axe_core::version::{version_at, PROTOCOL};

    #[test]
    fn unresolved_journal_names_reconcile_and_server_skew() {
        let path = Path::new("/l/.dispatcher/journal.json");
        let mut newer = version_at(0);
        newer.protocol = PROTOCOL + 1;
        let msg = unresolved_journal(path, Some(&newer));
        assert!(msg.contains("unresolved node journal /l/.dispatcher/journal.json"));
        assert!(msg.contains("axe node --reconcile-note '<note>'"), "{msg}");
        assert!(
            msg.contains(&format!(
                "the server is newer (its protocol {}, min 0; this node {PROTOCOL})",
                PROTOCOL + 1
            )),
            "{msg}"
        );
        let same = unresolved_journal(path, Some(&version_at(0)));
        assert!(
            same.contains("axe node --reconcile-note '<note>'"),
            "{same}"
        );
        assert!(
            same.contains(&format!(
                "the server is not newer (its protocol {PROTOCOL}; this node {PROTOCOL})"
            )),
            "{same}"
        );
        let unknown = unresolved_journal(path, None);
        assert!(unknown.contains(&format!("server protocol unknown (this node {PROTOCOL})")));
    }
}
