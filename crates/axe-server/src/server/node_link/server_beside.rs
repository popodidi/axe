//! What the suites beside this file share: the real server's state, built
//! as `axe server` builds it, with the model of the same system next to it.
//! It does to the server what the owner and the agents do in a step, reads
//! what the server says to a node as the model says it, and compares the
//! database with the model.
use std::collections::{BTreeMap, BTreeSet};
use std::ops::DerefMut;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};

use axe_core::db::{self, Actor};
use axe_core::{bot, node_bind, remote, routine, service, tunnel};
use axe_model::holder::State as Hold;
use axe_model::parts::{Kind, Work};
use axe_model::retry::Known;
use axe_model::service::{Doing, Event, How, Restart, Seen, Spec, State as Does};
use axe_model::services::KINDS;
use axe_model::system::{
    Ask, Call, Msg, Reply, Step, System, Told, Why, BOTS, NODES, QUEUES, SERVICES,
};
use axe_model::task::State as TaskState;
use axe_model::tasks::{By, No};
use axe_model::{Node, Secs};
use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};

use super::super::{error_response, route, write_topics, Request, Response, State};
use crate::topic::Topics;

/// When the sequences begin (seconds since 1970).
pub const BEGIN: i64 = 1_900_000_000;

pub const NODE: [&str; NODES] = ["na", "nb"];
/// Bot 0 owns the first tasks and the services, bot 1 the other task.
pub const BOT: [&str; BOTS] = ["ba", "bb"];
pub const SERVICE: [&str; SERVICES] = ["s0", "s1"];

/// What every sequence starts from: a database with the bots, tasks,
/// services and nodes in it; or with tasks or services only ([`Only`]): then
/// the bots that own them are paused.
pub struct Template {
    pub dir: tempfile::TempDir,
    pub generation: [String; NODES],
    pub tasks: Vec<i64>,
    pub contexts: Vec<i64>,
}

/// What there is in a sequence.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Only {
    All,
    Tasks,
    Services,
}

impl Only {
    fn of(m: &System) -> Only {
        match (m.only_tasks, m.only_services) {
            (true, _) => Only::Tasks,
            (_, true) => Only::Services,
            _ => Only::All,
        }
    }
}

pub fn template(only: Only) -> &'static Template {
    static T: [OnceLock<Template>; 3] = [const { OnceLock::new() }; 3];
    T[only as usize].get_or_init(|| {
        let dir = tempfile::tempdir().unwrap();
        let mut conn = db::open(&dir.path().join("axe.db")).unwrap();
        let owner = Actor::new("human");
        for name in BOT {
            let b: bot::NewBot = serde_json::from_value(json!({ "name": name })).unwrap();
            bot::create(&mut conn, &owner, &b, remote::epoch()).unwrap();
        }
        let generation = NODE.map(|n| {
            let r = remote::register(&conn, &json!({"id": n, "generation": ""})).unwrap();
            // It is not known yet: each sequence connects it.
            conn.execute("UPDATE dispatcher SET expires=0", []).unwrap();
            r["generation"].as_str().unwrap().to_string()
        });
        let tx = conn.unchecked_transaction().unwrap();
        for name in BOT {
            node_bind::set_allowed(&tx, name, &NODE.map(node_bind::of_dispatcher)).unwrap();
        }
        tx.commit().unwrap();
        for (i, name) in SERVICE.iter().enumerate().filter(|_| only != Only::Tasks) {
            let d = service::Declare {
                owner: Some(format!("bot:{}", BOT[0])),
                node: Some(NODE[i % NODES].into()),
                ..Default::default()
            };
            // Run only by a real node: the agent its test gives it.
            let mut new = written(name, &Spec::PLAIN);
            if only == Only::All {
                (new.restart, new.env) = ("on-failure".into(), BTreeMap::new());
            }
            service::declare(&mut conn, &owner, name, &new, &d, None).unwrap();
        }
        let tasks = QUEUES
            .iter()
            .filter(|_| only != Only::Services)
            .map(|q| {
                let t = db::NewTask {
                    agent: None,
                    title: "work",
                    detail: "",
                    state: "pending",
                };
                db::add_task(&mut conn, &Actor::new(&format!("bot:{}", BOT[*q])), &t).unwrap()
            })
            .collect();
        let contexts = BOT
            .iter()
            .map(|b| {
                axe_core::lease::context_id(&conn, b, "background")
                    .unwrap()
                    .unwrap()
            })
            .collect();
        for name in BOT.iter().filter(|_| only != Only::All) {
            bot::change_in(&mut conn, &owner, name, "pause", None).unwrap();
        }
        // Digests of events wake a bot too; that is no part of the models.
        conn.execute("DELETE FROM subscriptions", []).unwrap();
        if only == Only::Services {
            // One bot hears of all they do.
            let all = json!({"service": "*", "wake": axe_core::subscription::SERVICE_EVENTS});
            let all = serde_json::from_value(all).unwrap();
            let now = remote::epoch();
            axe_core::subscription::subscribe(&mut conn, &owner, BOT[1], &all, "t", now).unwrap();
        }
        conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)")
            .unwrap();
        Template {
            dir,
            generation,
            tasks,
            contexts,
        }
    })
}

/// A service that reads as the model's `spec`.
pub fn written(name: &str, spec: &Spec) -> service::NewService {
    let restart = match spec.restart {
        Restart::Always => "always",
        Restart::OnFailure => "on-failure",
        Restart::Never => "never",
    };
    let schedule = spec.plan.map(|p| {
        json!({"cron": format!("*/{} * * * *", p.every / 60), "timeout_seconds": p.most,
            "catch_up": p.catch_up})
    });
    let new = json!({"command": format!("exec sh \"$AXE_TEST_AGENT\" {name}"),
        "cwd": (!spec.sound).then_some("nowhere/at/all"), "restart": restart,
        "env": {"V": spec.version.to_string()}, "schedule": schedule, "api_token": true});
    serde_json::from_value(new).unwrap()
}

/// How a service reads on the server, as the model says it.
pub fn read(v: &service::NewService) -> Spec {
    Spec {
        version: v.env["V"].parse().unwrap(),
        restart: match v.restart.as_str() {
            "always" => Restart::Always,
            "never" => Restart::Never,
            _ => Restart::OnFailure,
        },
        plan: v.schedule.as_ref().map(|s| axe_model::service::Plan {
            every: 60
                * s.cron[2..]
                    .split(' ')
                    .next()
                    .unwrap()
                    .parse::<Secs>()
                    .unwrap(),
            most: s.timeout_seconds,
            catch_up: s.catch_up,
        }),
        sound: v.cwd.is_none(),
    }
}

/// The time of a model, as the server writes it, and back.
fn ts(at: Secs) -> String {
    bot::ts(BEGIN + at as i64)
}

fn secs(at: &str) -> Secs {
    (bot::epoch_of(at).unwrap_or_else(|| panic!("a time: {at}")) - BEGIN) as Secs
}

const DOES: [(Does, &str); 7] = [
    (Does::Starting, "starting"),
    (Does::Running, "running"),
    (Does::Waiting, "backoff"),
    (Does::Stopping, "stopping"),
    (Does::Stopped, "stopped"),
    (Does::Exited, "exited"),
    (Does::Scheduled, "scheduled"),
];
const ENDED: [(How, &str); 4] = [
    (How::Well, "exit 0"),
    (How::Badly, "exit 1"),
    (How::Told, "signal 15"),
    (How::Killed, "signal 9"),
];

/// What a node reports of a service that does `d`.
pub fn status(d: &Doing) -> service::Status {
    let exit = d.exit.map(|(how, late)| {
        let how = ENDED.iter().find(|e| e.0 == how).unwrap().1;
        match late {
            true => format!("timeout after 30s ({how})"),
            false => how.to_string(),
        }
    });
    service::Status {
        state: DOES.iter().find(|s| s.0 == d.state).unwrap().1.into(),
        pid: d.process.map(|p| p as u32),
        started_at: d.started.map(ts),
        finished_at: d.finished.map(ts),
        restarts: d.restarts,
        failures: d.failures,
        last_exit: exit,
        next_start_at: d.again.map(ts),
        next_run_at: d.next.map(ts),
        crash_loop_since: d.looping.map(ts),
        error: d.refused.then(|| "no such folder".into()),
        ..Default::default()
    }
}

/// And back; `None`: nobody reported anything yet.
pub fn doing(s: &service::Status) -> Option<Doing> {
    let state = DOES.iter().find(|d| d.1 == s.state)?.0;
    let exit = s.last_exit.as_deref().map(|e| {
        let how = ENDED.iter().find(|h| e.contains(h.1));
        let how = how.unwrap_or_else(|| panic!("an end: {e}")).0;
        (how, e.starts_with("timeout"))
    });
    Some(Doing {
        state,
        process: s.pid.map(u64::from),
        started: s.started_at.as_deref().map(secs),
        finished: s.finished_at.as_deref().map(secs),
        restarts: s.restarts,
        failures: s.failures,
        exit,
        refused: s.error.is_some(),
        looping: s.crash_loop_since.as_deref().map(secs),
        again: s.next_start_at.as_deref().map(secs),
        next: s.next_run_at.as_deref().map(secs),
    })
}

/// Housekeeping's part of the node leases: a pass each second.
pub fn keep_leases(st: &State) {
    let now = remote::epoch();
    if st.live.due(now) {
        st.live.tick(&st.conn(), now, 300).unwrap();
    }
}

/// The state `axe server` builds at its start ([`state`]), open to all.
pub fn server(path: &Path) -> Arc<State> {
    Arc::new(state(path))
}

/// The state `axe server` builds at its start (`super::super::run`), on the
/// database at `path`; the stores nothing here uses are shared.
pub fn state(path: &Path) -> State {
    let shared = |name: &str| {
        let p: PathBuf = template(Only::All).dir.path().join(name);
        Some(p.to_string_lossy().into_owned())
    };
    let mut cfg = crate::config::Config::default();
    cfg.docs.dir = shared("docs.git");
    cfg.blobs.dir = shared("blobs");
    let docs = {
        // Each open writes the branch of the shared repository.
        static TURN: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _turn = TURN.lock().unwrap_or_else(|e| e.into_inner());
        crate::doc::Store::open(&cfg.docs, path).unwrap()
    };
    let conn = db::open_cached(path, 256).unwrap();
    conn.execute_batch("PRAGMA synchronous=OFF").unwrap();
    let form_page = cfg.forms.page_for(None).unwrap();
    let db = db::Db::with_writer(conn, path, db::READERS, 256).unwrap();
    let beside = |name: &str| path.with_file_name(name);
    let live = axe_core::live::Live::open(&db.write().0, remote::epoch()).unwrap();
    State {
        live,
        metrics: crate::metrics::Metrics::new(&[], &[]),
        config_path: beside("config.toml"),
        db_path: path.into(),
        db,
        ops_token: None,
        no_auth: true,
        local_only: None,
        changes: Default::default(),
        boot_id: uuid::Uuid::new_v4().to_string(),
        stop: Default::default(),
        connections: Default::default(),
        max_connections: cfg.server.max_connections,
        relay: Default::default(),
        rc: Default::default(),
        cost: Default::default(),
        admission: Default::default(),
        untaken: Default::default(),
        heard: Default::default(),
        pause: Default::default(),
        telegram: None,
        blobs: crate::blob::Store::open(&cfg.blobs, path).unwrap(),
        hosts: None,
        form_page,
        docs,
        refs: Default::default(),
        forms: crate::form::Forms::open(beside("forms.json"), remote::epoch()),
        setup: crate::setup::Dismissals::open(beside("setup.json")),
        tunnels_on: false,
        tunnel_codes: Default::default(),
        tunnel_streams: Default::default(),
        tunnel_slots: Default::default(),
        session_slots: Default::default(),
        owner_shells: Default::default(),
        tunnel_log: Default::default(),
        min_protocol: crate::version::MIN_PROTOCOL,
        node: Default::default(),
        upgrade: Default::default(),
        watch: Default::default(),
        conflicts: Default::default(),
        pair_attempts: Default::default(),
        push: super::super::scheduler::Push::new(),
        cfg,
    }
}

pub fn request(method: &str, path: &str, body: &Value) -> Request {
    let (path, query) = super::super::parse_target(path);
    Request {
        method: method.into(),
        target: String::new(),
        path,
        query,
        headers: Default::default(),
        raw_headers: vec![],
        body: serde_json::to_vec(body).unwrap(),
        streamed: None,
        auth: Default::default(),
    }
}

/// One of the server's routes, as a connection calls it.
pub fn call(st: &State, method: &str, path: &str, body: &Value) -> Response {
    let req = request(method, path, body);
    let r = route(st, &req).unwrap_or_else(|e| error_response(&e));
    if r.status < 300 {
        if let Some(t) = write_topics(st, &req, &r) {
            st.changes.bump(&t);
        }
    }
    r
}

pub fn parsed(r: &Response) -> Value {
    serde_json::from_slice(&r.body).unwrap_or_default()
}

pub fn text(r: &Response) -> String {
    format!("{} {}", r.status, String::from_utf8_lossy(&r.body))
}

/// What the server says when it refuses a request for the reasons the model
/// knows; `removed`: its node is. Any other failure is not a refusal.
pub fn refused(r: &Response, removed: bool) -> Result<Reply, String> {
    const WHY: [&str; 5] = [
        "no service ",
        "task no longer claimed",
        "claim does not belong to dispatcher",
        "is stopped",
        " runs on ",
    ];
    let said = text(r);
    let known = WHY.iter().any(|w| said.contains(w))
        || (removed && said.contains("stale dispatcher ownership"));
    match matches!(r.status, 400..=409) && known {
        true => Ok(Reply::Refused),
        false => Err(format!("it failed: {} {said}", r.status)),
    }
}

/// The key of an alert: one wake for each.
pub fn alert_key(s: usize, a: &axe_model::service::Alert) -> String {
    let kind = if a.owner { "escalate" } else { "crash" };
    format!("{}:{kind}:{}", SERVICE[s], BEGIN + a.since as i64)
}

/// And back: which service, and what of it.
pub fn alert(key: &str) -> Option<(usize, axe_model::service::Alert)> {
    let parts: Vec<&str> = key.split(':').collect();
    let [name, kind @ ("crash" | "escalate"), at] = parts[..] else {
        return None;
    };
    let since = (at.parse::<i64>().ok()? - BEGIN) as Secs;
    let owner = kind == "escalate";
    let s = SERVICE.iter().position(|n| *n == name)?;
    Some((s, axe_model::service::Alert { owner, since }))
}

/// The server and the model: the central one, or one on top of it.
pub struct Beside<M> {
    pub model: M,
    /// `None` only while it restarts.
    pub st: Option<Arc<State>>,
    pub dir: tempfile::TempDir,
    pub generation: [String; NODES],
    pub tasks: Vec<i64>,
    pub routines: Vec<i64>,
    pub contexts: Vec<i64>,
    /// The model's runs, as the server numbers them.
    pub runs: BTreeMap<u64, i64>,
    /// And back: of a task or not, and the server's number.
    pub known: BTreeMap<(bool, i64), (Work, u64)>,
    /// The last key given to each open run.
    pub keys: BTreeMap<u64, (Work, String)>,
    /// The claim that has each task, by its number.
    pub claims: BTreeMap<(usize, i64), String>,
    /// The services that are declared without a key.
    pub keyless: BTreeSet<usize>,
}

impl<M: DerefMut<Target = System>> Beside<M> {
    /// A new sequence: its own copy of the template's database.
    pub fn new(model: M) -> Beside<M> {
        let t = template(Only::of(&model));
        let dir = tempfile::tempdir().unwrap();
        std::fs::copy(t.dir.path().join("axe.db"), dir.path().join("axe.db")).unwrap();
        Beside {
            model,
            st: Some(server(&dir.path().join("axe.db"))),
            dir,
            generation: t.generation.clone(),
            tasks: t.tasks.clone(),
            routines: vec![],
            contexts: t.contexts.clone(),
            runs: BTreeMap::new(),
            known: BTreeMap::new(),
            keys: BTreeMap::new(),
            claims: BTreeMap::new(),
            keyless: BTreeSet::new(),
        }
    }

    /// A key that stopped working is not looked at again.
    pub fn forget_keys(&mut self) {
        let model = &self.model;
        self.keys
            .retain(|run, (w, _)| model.open(*w).is_some_and(|o| o.run == *run));
    }

    /// The server stops and starts again.
    pub fn restart(&mut self) {
        let old = self.st.take().unwrap();
        assert_eq!(Arc::strong_count(&old), 1, "the old server is gone");
        drop(old);
        self.st = Some(server(&self.dir.path().join("axe.db")));
    }

    pub fn st(&self) -> &Arc<State> {
        self.st.as_ref().expect("the server runs")
    }

    pub fn work_id(&self, w: Work) -> String {
        match w.0 {
            Kind::Task => self.tasks[w.1].to_string(),
            Kind::Bot => self.contexts[w.1].to_string(),
            Kind::Service => SERVICE[w.1].to_string(),
        }
    }

    pub fn work(&self, kind: &str, id: &str) -> Work {
        let k = match kind {
            "task" => Kind::Task,
            "bot_context" => Kind::Bot,
            _ => Kind::Service,
        };
        self.model
            .works()
            .find(|w| w.0 == k && self.work_id(*w) == id)
            .unwrap_or_else(|| panic!("no work {kind} {id}"))
    }

    pub fn told(&self, s: &Value) -> Told {
        let name = s["name"].as_str().unwrap();
        assert!(s["node"].is_null(), "a node is not told where a service is");
        let reads = self.model.only_services.then(|| {
            let s: service::Service = serde_json::from_value(s.clone()).unwrap();
            (read(&s.spec), secs(&s.updated_at))
        });
        Told {
            service: SERVICE.iter().position(|n| *n == name).unwrap(),
            on: s["enabled"] == true,
            number: s["fence"].as_i64(),
            reads,
        }
    }

    /// What a list says that its node, or the one before it, had said.
    fn was(&self, list: &[Value]) -> BTreeMap<usize, Doing> {
        let of = |s: &Value| {
            let s: service::Service = serde_json::from_value(s.clone()).unwrap();
            let i = SERVICE.iter().position(|n| *n == s.name)?;
            Some((i, doing(&s.status)?))
        };
        let only = list.iter().filter(|_| self.model.only_services);
        only.filter_map(of).collect()
    }

    /// What a node says that it does for each service.
    pub fn say(&self, all: &Value) -> BTreeMap<usize, Doing> {
        let of = |(name, s): (&String, &Value)| {
            let i = SERVICE.iter().position(|n| n == name)?;
            let s: service::Status = serde_json::from_value(s.clone()).unwrap();
            Some((i, doing(&s)?))
        };
        let only = all.as_object().filter(|_| self.model.only_services);
        only.into_iter().flatten().filter_map(of).collect()
    }

    /// A frame to a node, as the model says it.
    pub fn read_frame(&self, q: &Value) -> Msg {
        match q["kind"].as_str().unwrap() {
            k @ ("dispatch_task" | "dispatch_bot") => {
                let body = &q["work"];
                let work = match k {
                    "dispatch_task" => self.work("task", &body["id"].to_string()),
                    _ => {
                        let b = BOT.iter().position(|b| body["bot"] == *b).unwrap();
                        assert_eq!(body["context"], "background");
                        Work(Kind::Bot, b)
                    }
                };
                let number = q["fence_token"].as_i64().unwrap();
                Msg::Offer { work, number }
            }
            "cancel_run" => {
                let kind = q["run_kind"].as_str().unwrap();
                let run = (kind == "task", q["run"].as_i64().unwrap());
                let (work, run) = *self.known.get(&run).expect("a run it started");
                let why = match q["reason"].as_str().unwrap() {
                    "fenced" => Why::Fenced,
                    _ => Why::Asked,
                };
                Msg::Cancel { work, run, why }
            }
            "services" => {
                let list = q["services"].as_array().unwrap();
                Msg::Services {
                    seq: q["seq"].as_u64().unwrap(),
                    list: list.iter().map(|s| self.told(s)).collect(),
                    was: self.was(list),
                }
            }
            other => panic!("an unexpected frame {other}"),
        }
    }

    /// `f` on the database, as one of the server's own writes.
    pub fn write<T>(
        &self,
        f: impl FnOnce(&mut Connection) -> anyhow::Result<T>,
    ) -> anyhow::Result<T> {
        let st = self.st();
        let out = f(&mut st.conn());
        st.changes.bump(&Topics::all());
        out
    }

    pub fn put(&self, t: usize, to: TaskState, agent: bool) -> anyhow::Result<()> {
        let now = self.model.now;
        let c = db::Changes {
            state: Some(to.name().into()),
            not_before: match to {
                TaskState::Pending(at) if at > now => Some(format!("+{}s", at - now)),
                _ => None,
            },
            note: matches!(to, TaskState::Pending(at) if at > now).then(|| "later".into()),
            ..Default::default()
        };
        let actor = Actor::new(if agent { "agent" } else { "human" });
        self.write(|conn| {
            let tx = conn.unchecked_transaction()?;
            db::apply_changes(&tx, &actor, self.tasks[t], &c, None)?;
            Ok(tx.commit()?)
        })
    }

    /// The bot that owns the services may use node `n` only, and they are
    /// there. Before anything else happens.
    pub fn lives_on(&self, n: Node) -> anyhow::Result<()> {
        self.allow(&[NODE[n]])?;
        let node = node_bind::of_dispatcher(NODE[n]);
        self.write(|c| Ok(c.execute("UPDATE services SET node=?1", [&node])?))?;
        Ok(())
    }

    /// The owner lets the bot that owns the services use `nodes` too.
    pub fn allow_too(&self, nodes: &[&str]) -> anyhow::Result<()> {
        let now = self.st().conn().query_row(
            "SELECT COUNT(*) FROM bot_nodes n JOIN bots b ON b.id=n.bot_id WHERE b.name=?1",
            [BOT[0]],
            |r| r.get::<_, i64>(0),
        )?;
        if now == 0 {
            return self.allow(nodes);
        }
        let e = axe_core::bot::Edit {
            allow_nodes: nodes.iter().map(|n| n.to_string()).collect(),
            ..Default::default()
        };
        let human = Actor::new("human");
        self.write(|c| axe_core::bot::edit(c, &human, BOT[0], &e, "test", &|_, _| Ok(())))?;
        Ok(())
    }

    /// The bot that owns the services may use `nodes`, and no other.
    pub fn allow(&self, nodes: &[&str]) -> anyhow::Result<()> {
        let nodes: Vec<String> = nodes.iter().map(|n| node_bind::of_dispatcher(n)).collect();
        self.write(|c| {
            let tx = c.unchecked_transaction()?;
            node_bind::set_allowed(&tx, BOT[0], &nodes)?;
            // Removing its only node paused it.
            if Only::of(&self.model) != Only::Services {
                tx.execute("UPDATE bots SET state='active' WHERE name=?1", [BOT[0]])?;
            }
            Ok(tx.commit()?)
        })
    }

    /// (kind, work, node, number, state, until).
    pub fn leases(&self) -> Vec<(String, String, Node, i64, String, Secs)> {
        let conn = self.st().conn();
        let mut q = conn
            .prepare_cached(
                "SELECT work_kind, work_id, node_id, fence_token, state, expires_at
                   FROM work_leases",
            )
            .unwrap();
        let rows = q.query_map([], |r| {
            let node: String = r.get(2)?;
            let until: i64 = r.get(5)?;
            Ok((
                r.get(0)?,
                r.get(1)?,
                NODE.iter().position(|n| *n == node).unwrap(),
                r.get(3)?,
                r.get(4)?,
                (until - BEGIN) as Secs,
            ))
        });
        rows.unwrap().map(Result::unwrap).collect()
    }

    /// Whether service `s` is on, and what its node last said of it.
    pub fn service(&self, conn: &Connection, s: usize) -> (bool, Option<Seen>) {
        let (on, status): (bool, String) = conn
            .query_row(
                "SELECT enabled, status FROM services WHERE name=?1",
                [SERVICE[s]],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        let st: service::Status = serde_json::from_str(&status).unwrap_or_default();
        let seen = st.dispatcher.as_ref().map(|d| {
            Seen {
                node: NODE.iter().position(|n| n == d).unwrap(),
                // `0`: it is about to start.
                process: st
                    .pid
                    .map(u64::from)
                    .or_else(|| (st.state == "starting").then_some(0)),
                stopping: st.state == "stopping",
                doing: self.model.only_services.then(|| doing(&st)).flatten(),
            }
        });
        (on, seen)
    }

    /// Whether service `s` was declared and not deleted.
    pub fn there(&self, conn: &Connection, s: usize) -> bool {
        let sql = "SELECT COUNT(*) FROM services WHERE name=?1";
        let n: i64 = conn.query_row(sql, [SERVICE[s]], |r| r.get(0)).unwrap();
        n == 1
    }

    /// How often those who follow each service heard of each event.
    pub(super) fn heard(&self, conn: &Connection) -> Result<BTreeMap<(usize, Event), u64>, String> {
        let mut heard: BTreeMap<(usize, Event), u64> = BTreeMap::new();
        let sql = "SELECT json_extract(body,'$.event'), json_extract(body,'$.line')
                     FROM bot_events WHERE kind='service-event'";
        let mut q = conn.prepare_cached(sql).unwrap();
        let rows = q.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)));
        for (event, line) in rows.unwrap().map(Result::unwrap) {
            let name = line.split(':').next().unwrap();
            let s = SERVICE
                .iter()
                .position(|n| *n == name)
                .ok_or(line.clone())?;
            // A failure may stand for several.
            let times = line
                .rsplit_once(" (")
                .and_then(|l| l.1.strip_suffix(" times)"));
            let times = times.map_or(1, |t| t.parse::<u64>().unwrap());
            let event = Event::ALL.into_iter().find(|e| e.name() == event);
            let event = event.ok_or_else(|| format!("no such event: {line}"))?;
            *heard.entry((s, event)).or_default() += times;
        }
        Ok(heard)
    }

    /// The part of the database that only the services' own suite looks at:
    /// how each reads, what those who follow it heard, and who was alerted.
    fn compare_services(&self, conn: &Connection) -> Result<(), String> {
        let same = |what: String, got: String, want: String| match got == want {
            true => Ok(()),
            false => Err(format!("{what} is {got}, not {want}")),
        };
        for (s, m) in self.model.services.iter().enumerate().filter(|s| s.1.there) {
            let got = service::get(conn, SERVICE[s]).map_err(|e| format!("{e:#}"))?;
            let node = got.node.as_deref().and_then(node_bind::dispatcher_of);
            let node = NODE.iter().position(|n| Some(*n) == node);
            // One whose node is gone keeps the name of it.
            let node = node.filter(|n| !self.model.nodes[*n].removed);
            same(
                format!("how service {s} reads, and its node"),
                format!("{:?} {node:?}", read(&got.spec)),
                format!("{:?} {:?}", m.spec, m.on_node),
            )?;
        }
        let heard = self.heard(conn)?;
        let want = &self.model.words;
        same(
            "what those who follow the services heard".into(),
            format!("{heard:?}"),
            format!("{want:?}"),
        )?;
        // It is woken for one that lost its node too, and before its node
        // stops: that is no alert.
        let sql = "SELECT key FROM bot_wakes WHERE key LIKE 'service:%'
                      AND key NOT LIKE '%:unbound:%' AND key NOT LIKE '%:stop:%' ORDER BY key";
        let mut q = conn.prepare_cached(sql).unwrap();
        let got: Vec<String> = q
            .query_map([], |r| r.get(0))
            .unwrap()
            .map(Result::unwrap)
            .collect();
        let want = self.model.alerts.iter();
        let mut want: Vec<String> = want
            .map(|(s, a)| format!("service:{}", alert_key(*s, a)))
            .collect();
        want.sort();
        same(
            "what its bot was woken for".into(),
            format!("{got:?}"),
            format!("{want:?}"),
        )
    }

    pub fn compare(&self) -> Result<(), String> {
        let same = |what: String, got: String, want: String| match got == want {
            true => Ok(()),
            false => Err(format!("{what} is {got}, not {want}")),
        };
        let leases = self.leases();
        for (w, h) in &self.model.hold {
            let id = self.work_id(*w);
            let got = leases
                .iter()
                .find(|l| self.work(&l.0, &l.1) == *w && l.1 == id)
                .map(|(_, _, n, f, s, until)| (*n, *f, s.as_str(), *until));
            let want = match h.state {
                Hold::Free => None,
                Hold::Offered {
                    node,
                    number,
                    until,
                } => Some((node, number, "dispatching", until)),
                Hold::Held {
                    node,
                    number,
                    until,
                    keeps,
                    ..
                } => {
                    let shared = w.0 == Kind::Service && !keeps;
                    let state = if shared { "shared" } else { "running" };
                    Some((node, number, state, until))
                }
                Hold::Left {
                    node,
                    number,
                    until,
                } => Some((node, number, "left", until)),
            };
            same(
                format!("the hold of {w} (node, number, state, until)"),
                format!("{got:?}"),
                format!("{want:?}"),
            )?;
        }
        let conn = self.st().conn();
        let one = |sql: &str, id: &dyn rusqlite::ToSql| -> Option<i64> {
            conn.prepare_cached(sql)
                .unwrap()
                .query_row([id], |r| r.get(0))
                .optional()
                .unwrap()
                .flatten()
        };
        for (t, m) in self.model.tasks.iter().enumerate() {
            let id = self.tasks[t];
            let (state, runs): (String, u32) = conn
                .query_row("SELECT state, runs FROM tasks WHERE id=?1", [id], |r| {
                    Ok((r.get(0)?, r.get(1)?))
                })
                .unwrap();
            same(
                format!("how many runs of task {t} count"),
                runs.to_string(),
                m.runs.to_string(),
            )?;
            let at = one(
                "SELECT CAST(strftime('%s', not_before) AS INTEGER) FROM tasks WHERE id=?1",
                &id,
            );
            let run = one(
                "SELECT id FROM runs WHERE task_id=?1 AND ended_at IS NULL",
                &id,
            );
            let claim: Option<String> = conn
                .prepare_cached(
                    "SELECT c.dispatcher FROM tasks t
                       JOIN dispatch_claims c ON c.claim=t.claimed_by WHERE t.id=?1",
                )
                .unwrap()
                .query_row([id], |r| r.get(0))
                .optional()
                .unwrap();
            same(
                format!("the state of task {t}"),
                state,
                m.state.name().into(),
            )?;
            let awake = match m.state {
                TaskState::Pending(want) => match at {
                    Some(at) => at - BEGIN == want as i64,
                    None => want <= self.model.now,
                },
                _ => at.is_none(),
            };
            if !awake {
                return Err(format!("task {t} waits until {at:?}, not {:?}", m.state));
            }
            same(
                format!("the open run of task {t}"),
                format!("{run:?}"),
                format!("{:?}", m.open.map(|o| self.runs[&o.run])),
            )?;
            same(
                format!("the node that claimed task {t}"),
                format!("{claim:?}"),
                format!("{:?}", m.claim.map(|(n, _)| NODE[n])),
            )?;
        }
        if self.model.only_tasks {
            self.compare_tasks(&conn)?;
        }
        for (b, m) in self.model.bots.iter().enumerate() {
            let run = one(
                "SELECT live_run_id FROM bot_contexts WHERE id=?1",
                &self.contexts[b],
            );
            let wakes = one(
                "SELECT COUNT(*) FROM bot_wakes WHERE context_id=?1 AND run_id IS NULL",
                &self.contexts[b],
            );
            same(
                format!("the open run of bot {b}"),
                format!("{run:?}"),
                format!("{:?}", m.open.map(|o| self.runs[&o.run])),
            )?;
            same(
                format!("whether a wake waits for bot {b}"),
                (wakes > Some(0)).to_string(),
                m.woken.to_string(),
            )?;
        }
        // With tasks only, no service was ever declared.
        let services = match self.model.only_tasks {
            true => &[],
            false => &self.model.services[..],
        };
        if self.model.only_services {
            self.compare_services(&conn)?;
        }
        for (s, m) in services.iter().enumerate() {
            same(
                format!("whether service {s} is there"),
                self.there(&conn, s).to_string(),
                m.there.to_string(),
            )?;
        }
        let services = || services.iter().enumerate().filter(|s| s.1.there);
        for (s, m) in services() {
            let (on, seen) = self.service(&conn, s);
            same(
                format!("what the server knows of service {s}"),
                format!("{on} {seen:?}"),
                format!("{} {:?}", m.on, m.seen),
            )?;
            let keys = one(
                "SELECT COUNT(*) FROM tokens WHERE context_id=?1 AND revoked_at IS NULL",
                &format!("service:{}", SERVICE[s]),
            );
            same(
                format!("the number of live keys of service {s}"),
                format!("{keys:?}"),
                format!("{:?}", Some(i64::from(m.key.is_some()))),
            )?;
        }
        for (s, m) in services() {
            let on: Option<String> = conn
                .prepare_cached(
                    "SELECT node FROM tokens WHERE context_id=?1 AND revoked_at IS NULL",
                )
                .unwrap()
                .query_row([format!("service:{}", SERVICE[s])], |r| r.get(0))
                .optional()
                .unwrap();
            same(
                format!("the node of the key of service {s}"),
                format!("{on:?}"),
                format!("{:?}", m.key.map(|n| format!("node:{}", NODE[n]))),
            )?;
        }
        for run in &self.model.undone {
            let run = self.runs[run];
            let kept = one("SELECT COUNT(*) FROM bot_wakes WHERE run_id=?1", &run);
            same(
                format!("the number of wakes kept by the lost run {run}"),
                format!("{kept:?}"),
                "Some(0)".into(),
            )?;
        }
        for run in &self.model.fenced {
            let run = self.runs[run];
            let how: Option<String> = conn
                .query_row("SELECT stop_reason FROM bot_runs WHERE id=?1", [run], |r| {
                    r.get(0)
                })
                .unwrap();
            same(
                format!("how run {run} ended"),
                format!("{how:?}"),
                "Some(\"fenced\")".into(),
            )?;
        }
        for (run, (w, secret)) in &self.keys {
            let open = self.model.open(*w).is_some_and(|o| o.run == *run);
            let works = axe_core::iam::resolve(&conn, secret, remote::epoch()).unwrap();
            same(
                format!("whether the key of run {run} of {w} works"),
                works.is_some().to_string(),
                open.to_string(),
            )?;
        }
        Ok(())
    }

    pub fn owner(&mut self, step: &Step) -> Result<(), String> {
        let human = Actor::new("human");
        let now = remote::epoch();
        let ok = |r: Response| match r.status {
            200..=299 => Ok(()),
            _ => Err(text(&r)),
        };
        let done: Result<(), String> = match *step {
            Step::Put(t, to, agent) => {
                let r = self.put(t, to, agent);
                self.let_in(step, r.map_err(|e| format!("{e:#}")))
            }
            Step::Protect(t, on) => {
                let agent = Actor::new("agent");
                let r = self.write(|c| remote::protect(c, self.tasks[t], !on, None, &agent));
                match (self.model.protects(t, on), r) {
                    (true, Ok(_)) => Ok(()),
                    (false, Err(e)) if format!("{e:#}").contains("is being aborted") => Ok(()),
                    (may, r) => Err(format!("allowed: {may}, answered {r:?}")),
                }
            }
            Step::Abort(t) => {
                let run = self.runs[&self.model.tasks[t].open.unwrap().run];
                self.write(|c| remote::abort(c, self.tasks[t], run, &human))
                    .map(|_| ())
                    .map_err(|e| format!("{e:#}"))
            }
            Step::Wake(b) => self
                .write(|c| bot::add_wake(c, &human, BOT[b], now, "wake", None, now))
                .map(|_| ())
                .map_err(|e| format!("{e:#}")),
            Step::StopBot(b) => self
                .write(|c| bot::change_in(c, &human, BOT[b], "stop", Some("background")))
                .map(|_| ())
                .map_err(|e| format!("{e:#}")),
            Step::Move(s, n) | Step::MoveSure(s, n) => {
                let sure = matches!(step, Step::MoveSure(..));
                let spec = service::get(&self.st().conn(), SERVICE[s]).unwrap().spec;
                let mut body = json!({"service": spec, "node": NODE[n]});
                if sure {
                    body["old_node_stopped"] = json!(true);
                }
                let path = format!("/api/services/{}", SERVICE[s]);
                let r = call(self.st(), "PUT", &path, &body);
                match (self.model.may_still_run(s, n).filter(|_| !sure), r.status) {
                    (None, 200..=299) => Ok(()),
                    (Some(held), 409)
                        if text(&r).contains("node_may_still_run")
                            && text(&r).contains(&format!("node {} is not", NODE[held])) =>
                    {
                        Ok(())
                    }
                    (held, _) => Err(format!("held by {held:?}, answered {}", text(&r))),
                }
            }
            Step::Turn(s, on) => self
                .write(|c| service::set_enabled(c, &human, SERVICE[s], on, None))
                .map(|_| ())
                .map_err(|e| format!("{e:#}")),
            Step::Drain(n, on) => {
                let verb = if on { "drain" } else { "undrain" };
                let path = format!("/api/nodes/{}/{verb}", NODE[n]);
                ok(call(self.st(), "POST", &path, &json!({})))
            }
            Step::Alone(n) => self.lives_on(n).map_err(|e| format!("{e:#}")),
            Step::Allow => {
                let there = (0..NODES).filter(|n| !self.model.nodes[*n].removed);
                let there: Vec<&str> = there.map(|n| NODE[n]).collect();
                self.allow_too(&there).map_err(|e| format!("{e:#}"))
            }
            Step::Remove(n, force) => {
                let path = format!("/api/nodes/{}", NODE[n]);
                let body = json!({"force": force, "note": "gone"});
                let r = call(self.st(), "DELETE", &path, &body);
                match (self.model.removes(n, force), r.status) {
                    (true, 200..=299) => {
                        // Its loop ends when its slot is gone.
                        if self.st().relay.lock().unwrap().contains_key(NODE[n]) {
                            return Err("the removed node keeps its connection".into());
                        }
                        Ok(())
                    }
                    (false, 409) => Ok(()),
                    (may, _) => Err(format!("allowed: {may}, answered {}", text(&r))),
                }
            }
            Step::Halt(n) => {
                let path = format!("/api/nodes/{}/drain", NODE[n]);
                let body = json!({"stop_services": true});
                ok(call(self.st(), "POST", &path, &body))
            }
            Step::Declare(s, kind, n) => {
                let spec = Spec {
                    version: self.model.services[s].spec.version + 1,
                    ..KINDS[kind].1
                };
                self.declares(s, &spec, Some(n))
            }
            Step::Same(s) => self.declares(s, &self.model.services[s].spec, None),
            Step::Delete(s) => {
                let path = format!("/api/services/{}", SERVICE[s]);
                ok(call(self.st(), "DELETE", &path, &json!({})))
            }
            _ => self.owner_of_tasks(step),
        };
        let done = match (self.model.misses(step), done) {
            (false, done) => done,
            (true, Err(e)) if e.contains("no service ") => Ok(()),
            (true, done) => Err(format!("it is not there: {done:?}")),
        };
        done.map_err(|e| format!("{step}: {e}"))
    }

    /// The owner declares service `s`.
    fn declares(&self, s: usize, spec: &Spec, on: Option<Node>) -> Result<(), String> {
        let mut new = written(SERVICE[s], spec);
        new.api_token = !self.keyless.contains(&s);
        let mut body = json!({"service": new, "owner": format!("bot:{}", BOT[0])});
        if let Some(n) = on {
            body["node"] = json!(NODE[n]);
        }
        let path = format!("/api/services/{}", SERVICE[s]);
        let r = call(self.st(), "PUT", &path, &body);
        match r.status {
            200..=299 => Ok(()),
            _ => Err(text(&r)),
        }
    }

    /// What the server said to `step`, when the model knows whether it is
    /// refused and why.
    fn let_in(&self, step: &Step, said: Result<(), String>) -> Result<(), String> {
        let why = |no: No| match no {
            No::Abort => "abort awaiting termination",
            No::Unfinished => "unfinished prerequisite",
            No::Circle => "cycle|blocked_by itself",
            No::Held => "under a node claim",
            No::State => "only blocked or escalated tasks|its tunnels are closed",
            No::Who => "cannot approve|approves only with",
            No::Archived => "archived",
        };
        match (self.model.refuses(step), said) {
            (None, said) => said,
            (Some(no), Err(e)) if why(no).split('|').any(|w| e.contains(w)) => Ok(()),
            (Some(no), said) => Err(format!("not refused for {no:?}: {said:?}")),
        }
    }

    /// What is done to tasks and routines when there is nothing else.
    fn owner_of_tasks(&mut self, step: &Step) -> Result<(), String> {
        let ask = |method: &str, path: String, body: Value| {
            let r = call(self.st(), method, &format!("/api/{path}"), &body);
            match r.status {
                200..=299 => Ok(parsed(&r)),
                _ => Err(text(&r)),
            }
        };
        let id = |t: usize| self.tasks[t];
        let owner = |q: usize| format!("bot:{}", BOT[q]);
        let template = |r: usize, every: Secs, version: u32| {
            json!({"template": {"name": "r", "cron": format!("*/{} * * * *", every / 60),
                "title": format!("v{version}"), "detail": "d", "owner": owner(r)}})
        };
        let said = match *step {
            Step::Follow(t, of, add) => {
                let list = if add { "add" } else { "remove" };
                let body = json!({ list: [id(of)] });
                ask("POST", format!("tasks/{}/deps", id(t)), body)
            }
            Step::WaitOn(t, of) => {
                let body = json!({"on": [id(of)], "note": "w", "actor": "agent"});
                ask("POST", format!("tasks/{}/wait", id(t)), body)
            }
            Step::Approve(t, by) => {
                let mut body = json!({"sha": "abc", "scope": "all"});
                match by {
                    By::Owner => {}
                    By::Agent => body["actor"] = json!("agent"),
                    By::Bot(says_why) => {
                        body["actor"] = json!(owner(0));
                        if says_why {
                            body["approval_ref"] = json!("msg 1");
                        }
                    }
                }
                ask("POST", format!("tasks/{}/approve", id(t)), body)
            }
            Step::Edit(t) => {
                let text = format!("text {}", self.model.cov.steps);
                ask(
                    "PATCH",
                    format!("tasks/{}", id(t)),
                    json!({ "detail": text }),
                )
            }
            Step::Reset(t) => {
                let body = json!({"reset_runs": true});
                ask("PATCH", format!("tasks/{}", id(t)), body)
            }
            Step::Tunnel(t) => {
                let owner = format!("task:{}", id(t));
                let new = serde_json::from_value(json!({"target": "8080", "owner": owner}));
                let add = |c: &mut Connection| {
                    let human = Actor::new("human");
                    let now = remote::epoch();
                    tunnel::add(c, &human, &new?, None, 3600, tunnel::Caps::default(), now)
                };
                let r = self.write(add).map(|_| Value::Null);
                r.map_err(|e| format!("{e:#}"))
            }
            Step::Add(q, state, of) => {
                let before: Vec<i64> = of.iter().map(|t| id(*t)).collect();
                let body = json!({"title": "more", "state": state.name(), "owner": owner(q),
                    "blocked_by": before});
                ask("POST", "tasks".into(), body)
            }
            Step::Routine(every) => {
                let body = template(self.routines.len(), every, 1);
                ask("POST", "routines".into(), body)
            }
            Step::Save(r, every) => {
                let version = self.model.routines[r].version + 1;
                let path = format!("routines/{}", self.routines[r]);
                ask("PUT", path, template(r, every, version))
            }
            Step::Resume(r, on) => {
                let verb = if on { "resume" } else { "pause" };
                let path = format!("routines/{}/{verb}", self.routines[r]);
                ask("POST", path, json!({}))
            }
            Step::Archive(r) => {
                let path = format!("routines/{}", self.routines[r]);
                ask("DELETE", path, json!({}))
            }
            Step::Trigger(r, key) => {
                let path = format!("routines/{}/trigger", self.routines[r]);
                ask("POST", path, json!({"key": key.to_string()}))
            }
            Step::Routines => {
                // Housekeeping's part of the routines.
                let r = self.write(|c| routine::tick(c, remote::epoch()));
                r.map(|n| json!(n)).map_err(|e| format!("{e:#}"))
            }
            _ => return Ok(()),
        };
        let v = said.as_ref().ok().cloned().unwrap_or_default();
        self.let_in(step, said.map(|_| ()))?;
        if self.model.refuses(step).is_some() {
            return Ok(());
        }
        match *step {
            Step::Add(..) => self.tasks.push(v["id"].as_i64().ok_or("no id")?),
            Step::Routine(_) => self.routines.push(v["id"].as_i64().ok_or("no id")?),
            Step::Trigger(r, key) => {
                let got = v["task_id"].as_i64().ok_or("no task")?;
                match self.model.routines[r].ask(key) {
                    Some(Known::Same(t)) if got != self.tasks[t] => {
                        return Err(format!("another task {got}, not {}", self.tasks[t]));
                    }
                    Some(Known::Same(_)) => {}
                    _ => self.tasks.push(got),
                }
            }
            Step::Routines => self.find_new()?,
            _ => {}
        }
        Ok(())
    }

    /// Binds the tasks the routines made to those the model makes of them: in
    /// the order of the routines, each in a queue of its own.
    fn find_new(&mut self) -> Result<(), String> {
        let known = self.tasks.iter().copied().max().unwrap_or(0);
        let conn = self.st().conn();
        let sql = "SELECT task_id, routine_id FROM routine_occurrences
                    WHERE task_id > ?1 ORDER BY routine_id, task_id";
        let mut q = conn.prepare_cached(sql).unwrap();
        let rows = q.query_map([known], |r| r.get::<_, i64>(0)).unwrap();
        let new: Vec<i64> = rows.map(Result::unwrap).collect();
        drop(q);
        drop(conn);
        self.tasks.extend(new);
        Ok(())
    }

    /// The part of the database that only the tasks' own suite looks at.
    fn compare_tasks(&self, conn: &Connection) -> Result<(), String> {
        let same = |what: String, got: String, want: String| match got == want {
            true => Ok(()),
            false => Err(format!("{what} is {got}, not {want}")),
        };
        let numbers = |sql: &str, id: i64| -> Vec<i64> {
            let mut q = conn.prepare_cached(sql).unwrap();
            let rows = q.query_map([id], |r| r.get(0)).unwrap();
            rows.map(Result::unwrap).collect()
        };
        let count = |sql: &str, id: i64| numbers(sql, id)[0];
        same(
            "the number of tasks".into(),
            count("SELECT COUNT(*) FROM tasks WHERE id > ?1", 0).to_string(),
            self.model.tasks.len().to_string(),
        )?;
        for (t, m) in self.model.tasks.iter().enumerate() {
            let id = self.tasks[t];
            let mut after: Vec<i64> = m.after.keys().map(|of| self.tasks[*of]).collect();
            after.sort_unstable();
            same(
                format!("what task {t} follows"),
                format!(
                    "{:?}",
                    numbers(
                        "SELECT prereq_id FROM deps WHERE task_id=?1 ORDER BY prereq_id",
                        id
                    )
                ),
                format!("{after:?}"),
            )?;
            same(
                format!("how often task {t} was told that one before it is open again"),
                count(
                    "SELECT COUNT(*) FROM events WHERE task_id=?1 AND kind='dep_reopened'",
                    id,
                )
                .to_string(),
                m.told.to_string(),
            )?;
            same(
                format!("the number of open tunnels of task {t}"),
                count(
                    "SELECT COUNT(*) FROM tunnels WHERE owner='task:'||?1 AND state='open'",
                    id,
                )
                .to_string(),
                self.model.tunnels[t].to_string(),
            )?;
            // Everyone who puts it off says why; while another task is in
            // its way, that is all it waits for.
            let waits = matches!(m.state, TaskState::Pending(at) if at > self.model.now);
            let reason = db::get_task(conn, id).unwrap().wait_reason;
            same(
                format!("whether task {t} says why it waits for its time ({reason:?})"),
                reason.is_some().to_string(),
                (waits && m.clear()).to_string(),
            )?;
            let approved = "SELECT COALESCE((SELECT kind='approval' FROM events
                WHERE task_id=?1 AND kind IN ('approval', 'edit') ORDER BY id DESC LIMIT 1), 0)";
            same(
                format!("whether the approval of task {t} stands"),
                (count(approved, id) == 1).to_string(),
                m.approved.to_string(),
            )?;
            let made = conn
                .prepare_cached(
                    "SELECT o.routine_id, o.scheduled_at, t.title, t.owner
                       FROM routine_occurrences o JOIN tasks t ON t.id=o.task_id
                      WHERE o.task_id=?1",
                )
                .unwrap()
                .query_row([id], |r| {
                    let due: Option<i64> = r.get(1)?;
                    let (title, owner): (String, String) = (r.get(2)?, r.get(3)?);
                    Ok((r.get::<_, i64>(0)?, due.map(|d| d - BEGIN), title, owner))
                })
                .optional()
                .unwrap();
            let want = m.made.map(|m| {
                let (due, title) = (m.due.map(|d| d as i64), format!("v{}", m.version));
                (
                    self.routines[m.routine],
                    due,
                    title,
                    format!("bot:{}", BOT[m.routine]),
                )
            });
            same(
                format!("what made task {t} (routine, when due, how it read, for whom)"),
                format!("{made:?}"),
                format!("{want:?}"),
            )?;
        }
        // What may start now, with an owner that may be out of nodes.
        let now = self.model.now;
        let ready = self.model.tasks.iter().enumerate();
        let ready = ready.filter(|(_, m)| m.ready(now));
        let mut ready: Vec<(i64, &str)> =
            ready.map(|(t, m)| (self.tasks[t], BOT[m.queue])).collect();
        ready.sort_unstable();
        let got = db::ready_bot_owned(conn).map_err(|e| format!("{e:#}"))?;
        let got: Vec<(i64, &str)> = got.iter().map(|(b, t)| (*t, b.as_str())).collect();
        same(
            "what may start now".into(),
            format!("{got:?}"),
            format!("{ready:?}"),
        )?;
        for (r, m) in self.model.routines.iter().enumerate() {
            let got = routine::get(conn, self.routines[r]).map_err(|e| format!("{e:#}"))?;
            same(
                format!("routine {r} (on, archived, next time)"),
                format!("{} {} {}", got.enabled, got.archived, got.next_at - BEGIN),
                format!("{} {} {}", m.on, m.archived, m.next),
            )?;
        }
        Ok(())
    }

    /// The server answered request `c` of node `n` (its `body`) with `r`:
    /// that must be the model's answer. `lost`: it does not reach the node.
    pub fn answered_as(
        &mut self,
        n: Node,
        c: &Call,
        body: &Value,
        r: &Response,
        lost: bool,
    ) -> Result<Reply, String> {
        let id = c.id;
        let v = parsed(r);
        let stale = v["error"]
            .as_str()
            .is_some_and(|e| e.contains("stale_fence"));
        // The server's numbers of the runs are bound below.
        let mut run = None;
        let got = match r.status {
            503 => Reply::Unknown,
            409 if stale => Reply::Stale,
            200 => match c.ask {
                Ask::Claim if c.work.0 == Kind::Bot => match v["run"].as_i64() {
                    Some(r) => {
                        run = Some(r);
                        // Said again when the run's hold is over, what
                        // number it names is not looked at.
                        let holds = self.model.hold[&c.work].counts(n, c.number.unwrap());
                        if holds && v["fence"].as_i64() != c.number {
                            return Err(format!("run {r} is not told {:?}: {v}", c.number));
                        }
                        Reply::Claimed(Some(0))
                    }
                    None => Reply::NotClaimed,
                },
                Ask::Claim if v.get("Claimed").is_some() => {
                    let claim = body["body"]["claim"].as_str().unwrap();
                    let key = (c.work.1, c.number.unwrap());
                    self.claims.insert(key, claim.to_string());
                    Reply::Claimed(None)
                }
                Ask::Claim => Reply::NotClaimed,
                Ask::Start => {
                    run = v.as_i64();
                    Reply::Started(0)
                }
                Ask::Cut | Ask::GiveBack | Ask::Block | Ask::Skip => Reply::Said(v == true),
                Ask::Finish(_) => Reply::Said(v == true),
                Ask::Key => {
                    let secret = v["token"].as_str().unwrap().to_string();
                    self.keys.insert(c.run.unwrap(), (c.work, secret));
                    Reply::Done
                }
                _ => Reply::Done,
            },
            _ => refused(r, self.model.nodes[n].removed)?,
        };
        let removed = self.model.nodes[n].removed;
        let want = self.model.arrive(n, id, lost, got == Reply::Unknown)?;
        // Nothing of a removed node counts; which word says so is no matter.
        let none = |r: Reply| matches!(r, Reply::Stale | Reply::Refused | Reply::NotClaimed);
        if removed && none(want) && none(got) {
            return Ok(got);
        }
        let full = want;
        let (want, new) = match want {
            Reply::Claimed(Some(r)) => (Reply::Claimed(Some(0)), Some(r)),
            Reply::Started(r) => (Reply::Started(0), Some(r)),
            w => (w, None),
        };
        if want != got {
            return Err(format!(
                "request {id} ({:?} of {}) was answered {got:?} ({}), not {want:?}",
                c.ask,
                c.work,
                text(r)
            ));
        }
        if let Some(new) = new {
            let run = run.expect("its run");
            let task = c.work.0 == Kind::Task;
            self.known.insert((task, run), (c.work, new));
            let before = self.runs.insert(new, run);
            if before.is_some_and(|b| b != run) {
                return Err(format!(
                    "said again, request {id} got run {run}, not {before:?}"
                ));
            }
        }
        Ok(full)
    }

    /// The same for a request about a service.
    pub fn service_answered_as(
        &mut self,
        n: Node,
        c: &Call,
        r: &Response,
        lost: bool,
    ) -> Result<Reply, String> {
        let got = match r.status {
            200 => Reply::Done,
            _ if text(r).contains("stale_fence") => Reply::Stale,
            _ => refused(r, self.model.nodes[n].removed)?,
        };
        // Its owner is told once, of one that goes on.
        let tells = c.alert.is_some_and(|a| a.owner) && self.model.is_new(c);
        let want = self.model.arrive(n, c.id, lost, false)?;
        let told = parsed(r)["owner_text"].is_string();
        if told != (tells && want == Reply::Done) {
            return Err(format!("request {}: its owner is told: {told}", c.id));
        }
        match want == got {
            true => Ok(want),
            false => Err(format!(
                "request {} ({:?} of {}) was answered {}, not {want:?}",
                c.id,
                c.ask,
                c.work,
                text(r)
            )),
        }
    }
}
