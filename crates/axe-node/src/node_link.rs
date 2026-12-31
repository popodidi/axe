//! The node's link to the server: its operation journal (`<state>/journal.json`),
//! the requests it sends as named operations (`remote::operation`) and the
//! control socket the server pushes aborts, logins and log reads down. The
//! server side of the protocol is `remote.rs`.
use crate::client::Client;
use crate::db;
use crate::push::Moment;
use crate::remote::{epoch, field, journaled, socket_config};
use anyhow::{bail, Context, Result};
use axe_core::telemetry::names::StreamKind;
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
    /// Fences of pushed work (`push::fence_key`: `task:<id>`, `run:<id>`,
    /// `bot_run:<id>`): each operation of that work names its fence.
    #[serde(default)]
    pub fences: BTreeMap<String, i64>,
    /// The last process was told to stop and ended all it ran, but could not
    /// report it ([`Store::stopped`]): what is open here or on the server has
    /// no process left. The next one settles that once the server let it
    /// connect, and clears this before it runs anything.
    #[serde(default)]
    pub stopped: bool,
}

impl Journal {
    /// Whether a request or a run is open in it.
    fn open(&self) -> bool {
        let mut logs = self.logs.values().chain(self.bot_logs.values());
        self.pending.is_some() || logs.any(|l| !l.finished)
    }

    /// Has the server settle what this node left open (`note` says why), and
    /// closes it here.
    fn settle(&mut self, client: &Client, note: &str) -> Result<()> {
        let _: Value = client.send(
            "POST",
            "/api/dispatcher/reconcile",
            json!({"id": self.id, "generation": self.generation, "note": note}),
        )?;
        self.pending = None;
        for log in self.logs.values_mut().chain(self.bot_logs.values_mut()) {
            log.finished = true;
        }
        self.generation.clear();
        self.stopped = false;
        Ok(())
    }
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
    /// Pushed dispatch (`push.rs`).
    pub push: Arc<crate::push::Push>,
    /// Told to stop, it gave up a request it had written down.
    gave_up: AtomicBool,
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
/// How often the control socket sends what the node loop queued: its read
/// timeout.
const OUTBOX_EVERY: Duration = Duration::from_millis(100);
/// The link ends after this long without a frame from the server (which
/// sends a heartbeat at least every 10 s).
const SILENT: Duration = Duration::from_secs(20);

/// The recovery command an operator runs after a node stopped mid-run.
const RECONCILE: &str = "axe node --reconcile-note '<note>'";

/// The note of a node that settles its last stop at its start.
const STOPPED: &str = "the node was told to stop and ended all it ran, but could not report it";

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
    /// Whether a registry change or a new login waits for the node loop.
    pub fn runtimes_asked(&self) -> bool {
        !self.runtime_jobs.lock().unwrap().is_empty() || !self.logins.lock().unwrap().is_empty()
    }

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
        Self::open_adopting(cfg, client, stop, reconcile, &[], false)
    }

    /// `open_with` in a process that adopts task runs `adopt` across a
    /// self-upgrade re-exec: the journal's open runs must be exactly those
    /// (they are still running, as this process's children), and the server
    /// is not asked whether it holds open runs (it holds those). With
    /// `wait` (a long-running node) an unreachable server is waited out
    /// ([`until_reachable`]); without it, it is an error.
    pub fn open_adopting(
        cfg: &crate::config::Config,
        client: Client,
        stop: Arc<AtomicBool>,
        reconcile: Option<&str>,
        adopt: &[i64],
        wait: bool,
    ) -> Result<Self> {
        // Without `wait`, a flag that stands set: one try, no wait.
        let never = AtomicBool::new(true);
        let wait_stop: &AtomicBool = if wait { stop.as_ref() } else { &never };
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
        let bound = key_node(&client, wait_stop)?;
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
            if journal.open() {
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
            // That was another node's stop.
            journal.stopped = false;
        }
        if let Some(note) = reconcile {
            if note.trim().is_empty() {
                bail!("reconciliation requires an audit note");
            }
            journal.settle(&Client::from_env("ops".into()), note)?;
        }
        let recovery = |id: &str| -> Result<Value> {
            until_reachable(wait_stop, || {
                client.send("POST", "/api/dispatcher/recovery", json!({ "id": id }))
            })
        };
        // The stop before ended all it ran, so nobody has to say that first:
        // settled once this process is connected ([`Store::start_control`]).
        journal.stopped &= adopt.is_empty();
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
        if !journal.stopped
            && (journal.pending.is_some()
                || journal.bot_logs.values().any(|l| !l.finished)
                || (adopt.is_empty() && !open_runs.is_empty()))
        {
            let server = client
                .clone()
                .fail_fast(Duration::from_secs(5))
                .get::<axe_core::version::Version>("/api/version", &[]);
            bail!("{}", unresolved_journal(&path, server.as_ref().ok()));
        }
        let check: Value = match adopt.is_empty() {
            true => recovery(&journal.id)?,
            false => json!({}),
        };
        if check["unresolved"] == true && !journal.stopped {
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
            push: Arc::default(),
            gave_up: AtomicBool::new(false),
        })
    }

    /// The fence pushed work `key` runs under (`push::fence_key`).
    pub fn fence(&self, key: &str) -> Option<i64> {
        self.journal.lock().unwrap().fences.get(key).copied()
    }

    /// Records the fence of pushed work `key`.
    pub fn set_fence(&self, key: String, fence: i64) -> Result<()> {
        let mut j = self.journal.lock().unwrap();
        j.fences.insert(key, fence);
        save(&self.path, &j)
    }

    /// Forgets pushed work `key`'s fence: it ended.
    pub fn drop_fence(&self, key: &str) -> Result<()> {
        let mut j = self.journal.lock().unwrap();
        if j.fences.remove(key).is_some() {
            save(&self.path, &j)?;
        }
        Ok(())
    }
    pub fn request<T: serde::de::DeserializeOwned>(&self, op: &str, body: Value) -> Result<T> {
        let durable = journaled(op);
        let mut body = body;
        let request = {
            let mut j = self.journal.lock().unwrap();
            // Pushed work names its lease's fence (`push::fence_key`).
            if body.get("fence").is_none() {
                if let Some(f) = crate::push::fence_key(op, &body).and_then(|k| j.fences.get(&k)) {
                    body["fence"] = json!(f);
                }
            }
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
                    }
                    let ended = ended_fence(op, &request["body"]);
                    let dropped = ended.is_some_and(|k| j.fences.remove(&k).is_some());
                    if durable || dropped {
                        save(&self.path, &j)?;
                    }
                    return Ok(serde_json::from_value(v)?);
                }
                Err(e) => {
                    // A node told to stop still ends its other runs after one
                    // the server took away.
                    let stale = crate::push::stale_fence(&e);
                    if !stale && self.stop.load(Ordering::SeqCst) {
                        // A refusal is an answer: only a lost one is open.
                        let lost = durable && crate::client::retryable(&e);
                        self.gave_up.fetch_or(lost, Ordering::SeqCst);
                        return Err(e);
                    }
                    // Refused at the protocol gate, before the server read
                    // it: nothing was applied, so nothing stays pending (a
                    // node paused on skew restarts or upgrades cleanly).
                    if durable && (stale || crate::version::UpgradeRequired::of(&e).is_some()) {
                        let mut j = self.journal.lock().unwrap();
                        j.pending = None;
                        save(&self.path, &j)?;
                    }
                    // The work's lease moved on (the server fenced it): the
                    // operation applies to nothing, as an empty answer.
                    if stale {
                        axe_core::warn!("axe node: {op}: {e}");
                        if let Some(k) = ended_fence(op, &request["body"]) {
                            self.drop_fence(&k)?;
                        }
                        return serde_json::from_value(Value::Null)
                            .or_else(|_| serde_json::from_value(json!(false)))
                            .map_err(|_| e);
                    }
                    if !crate::client::retryable(&e) {
                        return Err(e);
                    }
                    axe_core::warn!("axe node: server unavailable; retaining operation: {e}");
                    for _ in 0..delay * 10 {
                        if self.stop.load(Ordering::SeqCst) {
                            self.gave_up.fetch_or(durable, Ordering::SeqCst);
                            return Err(e);
                        }
                        std::thread::sleep(Duration::from_millis(100));
                    }
                    delay = (delay * 2).min(10);
                }
            }
        }
    }
    /// The node was told to stop and ended every process it ran: its next
    /// start may settle what it could not report ([`Journal::stopped`]).
    /// `cut_short`: its loop ended on a failed request, and may hold what
    /// the journal does not name.
    pub fn stopped(&self, cut_short: bool) -> Result<()> {
        let mut j = self.journal.lock().unwrap();
        j.stopped = cut_short || j.open() || self.gave_up.load(Ordering::SeqCst);
        match j.stopped {
            true => save(&self.path, &j),
            false => Ok(()),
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

/// `call` (a request at the node's start), an unreachable server waited
/// out, each try logged, until `stop`: a node waits for its server rather
/// than exit, and on macOS a launchd agent whose local network connection
/// is refused and that exits at once never gets the Local Network prompt
/// (Apple TN3179, FB16131937; task 4199).
fn until_reachable<T>(stop: &AtomicBool, mut call: impl FnMut() -> Result<T>) -> Result<T> {
    let mut delay = 1;
    loop {
        match call() {
            Err(e) if crate::client::retryable(&e) && !stop.load(Ordering::SeqCst) => {
                axe_core::warn!("axe node: server unreachable, retrying in {delay}s: {e:#}");
                for _ in 0..delay * 10 {
                    if stop.load(Ordering::SeqCst) {
                        return Err(e);
                    }
                    std::thread::sleep(Duration::from_millis(100));
                }
                delay = (delay * 2).min(30);
            }
            r => return r,
        }
    }
}

/// The fence key whose work operation `op` ends: a run's at its finish, a
/// task's claim when released, blocked or done by its pre-check (a task's
/// claim after its run's finish is the node loop's to drop: it may retry).
fn ended_fence(op: &str, body: &Value) -> Option<String> {
    match op {
        "finish" | "bot_finish" | "release" | "block" | "pre_check_done" => {
            crate::push::fence_key(op, body)
        }
        _ => None,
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
        let push = Arc::clone(&self.push);
        {
            let (push, stop) = (Arc::clone(&self.push), Arc::clone(&self.stop));
            std::thread::spawn(move || crate::push::watch(push, stop));
        }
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
            tcp: cfg.tunnels.tcp,
            shell: cfg.tunnels.shell,
            shells: Default::default(),
            max_shells: cfg.tunnels.max_shell_sessions,
        };
        // The sessions it takes; a node that says nothing takes none.
        let sessions = json!({"tcp": cfg.tunnels.tcp, "shell": cfg.tunnels.shell});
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
            while !stop.load(Ordering::SeqCst) && !push.closed.load(Ordering::SeqCst) {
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
                            "tunnels": sessions,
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
                    let info = crate::bot::ServerInfo::from_register(&registered);
                    if let Some(why) = too_old(&info) {
                        axe_core::warn!("axe node: {why}");
                    }
                    *server.lock().unwrap() = info;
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
                    // The server lets one process of a node connect: none but
                    // this one has the node's work, and the last one ended
                    // all of it. Settled, it connects anew.
                    if journal.lock().unwrap().stopped {
                        axe_core::info!("axe node: settling what the last stop could not report");
                        let mut j = journal.lock().unwrap();
                        if let Err(e) = j.settle(&client, STOPPED) {
                            bail!("the last stop is not settled: {e:#}; if it stays so, confirm no old workers are alive, then run: {RECONCILE}");
                        }
                        return save(&path, &j);
                    }
                    // Short reads: between them the socket sends what the
                    // node loop queued (`push.rs`); silence past `SILENT`
                    // ends the link, as the old 20 s read timeout did.
                    match ws.get_mut() {
                        tungstenite::stream::MaybeTlsStream::Plain(s) => {
                            s.set_read_timeout(Some(OUTBOX_EVERY))?;
                            s.set_write_timeout(Some(Duration::from_secs(10)))?;
                        }
                        tungstenite::stream::MaybeTlsStream::Rustls(s) => {
                            s.sock.set_read_timeout(Some(OUTBOX_EVERY))?;
                            s.sock.set_write_timeout(Some(Duration::from_secs(10)))?;
                        }
                        _ => bail!("unsupported dispatcher transport"),
                    }
                    if first {
                        let _ = ready_tx.send(Ok(()));
                        first = false;
                    }
                    let _open = axe_core::telemetry::stream(StreamKind::ServerLink);
                    // First: a list of the old connection is gone before the
                    // silence seems over.
                    push.reconnected();
                    push.heard(Moment::now());
                    // Its open runs from the journal: a log is finished only
                    // once the server took the run's `finish`.
                    let frame = || {
                        let j = journal.lock().unwrap();
                        let open = |l: &BTreeMap<i64, LocalLog>| -> Vec<i64> {
                            l.iter()
                                .filter(|(_, l)| !l.finished)
                                .map(|(r, _)| *r)
                                .collect()
                        };
                        crate::push::reattach_frame(&j.fences, &open(&j.logs), &open(&j.bot_logs))
                    };
                    // Its open runs, for the server to confirm or fence.
                    push.send(frame());
                    let mut last = Moment::now();
                    let mut reported = std::time::Instant::now();
                    // At a stop it stays until the node loop said its last word.
                    while !push.ending(&stop) {
                        // Every so often on a live link, its open task runs
                        // again: a run whose end the server never took (a
                        // refused or lost `finish`) ends `reconciled` there
                        // without waiting for a reconnect (task 4288).
                        if reported.elapsed() >= crate::push::open_runs_every() {
                            reported = std::time::Instant::now();
                            push.send(crate::push::open_runs_frame(frame()));
                        }
                        while let Some(frame) = push.next_out() {
                            ws.send(tungstenite::Message::text(frame.to_string()))?;
                            push.pop_out();
                        }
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
                            // The short read timeout: send, then read again.
                            Err(tungstenite::Error::Io(e))
                                if matches!(
                                    e.kind(),
                                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                                ) =>
                            {
                                if last.elapsed() >= SILENT {
                                    bail!("the server sent nothing for {}s", SILENT.as_secs());
                                }
                                continue;
                            }
                            Err(e) => return Err(e.into()),
                        };
                        // Not listened to for that long (the machine slept, or
                        // this process stood still), the link may hold what
                        // the server said long ago, and count no more: a new
                        // one starts with what holds now.
                        let now = Moment::now();
                        if now.since(last) >= SILENT {
                            bail!("the link was not read for {}s", SILENT.as_secs());
                        }
                        last = now;
                        push.heard(now);
                        if !message.is_text() {
                            continue;
                        }
                        let q: Value = serde_json::from_str(message.to_text()?)?;
                        set_drain(&server_drain, ServerDrain::of(&q));
                        if q["dispatcher_generation"] == generation {
                            // Added to those the loop has not taken yet: the
                            // list does not name a fenced run, which is
                            // cancelled only once.
                            let ids = q["aborts"].as_array().into_iter().flatten();
                            let mut aborts = aborts.lock().unwrap();
                            for id in ids.filter_map(Value::as_i64) {
                                if !aborts.contains(&id) {
                                    aborts.push(id);
                                }
                            }
                        }
                        // `log` reads a task run, `bot_log` a bot run: separate id spaces.
                        // `*_meta` returns the files recorded beside the log instead.
                        let kind = q["kind"].as_str().unwrap_or_default();
                        // Pushed work: the node loop claims it and answers.
                        let work = matches!(kind, "dispatch_task" | "dispatch_bot");
                        if work && !stop.load(Ordering::SeqCst) {
                            push.inbox.lock().unwrap().push_back(crate::push::Dispatch {
                                rid: q["rid"].clone(),
                                kind: kind.to_string(),
                                fence: q["fence_token"].as_i64().unwrap_or_default(),
                                work: q["work"].clone(),
                                link: push.link.load(Ordering::SeqCst),
                            });
                            continue;
                        }
                        let response = if work {
                            json!({"status": "draining"})
                        } else if kind == "pass_done" {
                            push.end_pass();
                            json!({"ok": true})
                        } else if kind == "services" {
                            // Whole: only the last one counts.
                            *push.services.lock().unwrap() = Some(crate::push::Declared {
                                seq: q["seq"].as_u64().unwrap_or_default(),
                                services: serde_json::from_value(q["services"].clone())?,
                            });
                            json!({"ok": true})
                        } else if kind == "voices" {
                            let voices: Vec<crate::bot::QueuedVoice> =
                                serde_json::from_value(q["voices"].clone())?;
                            push.voices.lock().unwrap().extend(voices);
                            json!({"ok": true})
                        } else if kind == "cancel_run" {
                            let run = q["run"].as_i64().unwrap_or_default();
                            let reason = q["reason"].as_str().unwrap_or("stop").to_string();
                            match q["run_kind"].as_str() {
                                Some("bot") => push.cancels.lock().unwrap().push((run, reason)),
                                _ => aborts.lock().unwrap().push(run),
                            }
                            json!({"ok": true})
                        } else if matches!(kind, "log_meta" | "bot_log_meta") {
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
                                Some((p, _)) => crate::run_log::run_files(&p),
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
                                    | "runtime_name"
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
                    // What is still queued, then a close the server answers
                    // once it read all of it.
                    while let Some(frame) = push.next_out() {
                        ws.send(tungstenite::Message::text(frame.to_string()))?;
                        push.pop_out();
                    }
                    ws.close(None)?;
                    let end = std::time::Instant::now() + Duration::from_secs(2);
                    while std::time::Instant::now() < end {
                        match ws.read() {
                            Err(tungstenite::Error::Io(e))
                                if matches!(
                                    e.kind(),
                                    std::io::ErrorKind::WouldBlock
                                        | std::io::ErrorKind::TimedOut
                                        | std::io::ErrorKind::Interrupted
                                ) => {}
                            Err(_) => break,
                            Ok(_) => {}
                        }
                    }
                    Ok(())
                })();
                push.linked.store(false, Ordering::SeqCst);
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

/// Why this node gets no work from server `s`: it is from before servers
/// pushed all of it. `None`: it does.
pub fn too_old(s: &crate::bot::ServerInfo) -> Option<String> {
    let need = crate::version::MIN_NODE_PROTOCOL;
    (s.protocol < need).then(|| {
        format!(
            "the server speaks protocol {} and this node needs {need}: it gets no work until the server is upgraded",
            s.protocol
        )
    })
}

/// The node id (without `node:`) the client's key speaks for (`GET
/// /api/node/identity`, a key from `axe node add`); `None` for the legacy
/// token, an unbound key, or a server before node lifecycle.
fn key_node(client: &Client, stop: &AtomicBool) -> Result<Option<String>> {
    let client = client.clone().fail_fast(Duration::from_secs(5));
    // Unreachable, it cannot say: waited out, never a guess (a node by its
    // own key would take a new id the server then refuses).
    let v = match until_reachable(stop, || client.get::<Value>("/api/node/identity", &[])) {
        Ok(v) => v,
        Err(e) if crate::client::retryable(&e) => return Err(e),
        Err(_) => return Ok(None),
    };
    Ok(v["node"]
        .as_str()
        .and_then(axe_core::node_bind::dispatcher_of)
        .map(String::from))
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
