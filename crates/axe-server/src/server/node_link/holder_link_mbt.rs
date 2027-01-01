//! The real server beside the Holder and Link models (`axe_model::system`):
//! random sequences of what two nodes, the owner and the clock do, with
//! tasks, bots and services on the same nodes at once.
//!
//! The server code runs as it is, on a real database: the scheduler's pass,
//! the link's handshake and handlers, and the HTTP routes of the nodes. The
//! nodes are the model's. Only two things are the test's own:
//!
//! - the clock ([`clock::set`]): time stands still until a step moves it;
//! - the loop that carries frames over a socket (`multiplexed`): the test
//!   takes the queued frames itself, and keeps that loop's few rules (what
//!   it renews and when, what an answer does, when it gives up). So a loop
//!   that breaks one of those is not seen here, and neither is an owner's
//!   change that is not announced to the scheduler.
//!
//! After every step the leases, tasks, runs, wakes, services and keys in
//! the database must be the model's. A failing sequence is cut down and
//! printed with its seed.
//!
//! `AXE_MBT_CASES` sets the number of sequences, `AXE_MBT_SEED` (or
//! `PROPTEST_RNG_SEED`) adds a run with that seed to the pinned one, and
//! `AXE_MBT_REPORT` names a directory for the coverage report.
use std::collections::{BTreeMap, VecDeque};
use std::path::Path;
use std::sync::Arc;

use axe_model::coverage::{Coverage, Declared};
use axe_model::explore::{explore, Config, Subject};
use axe_model::parts::{End, Kind, Work};
use axe_model::system::{self, Ask, Call, Listed, Msg, Passed, Step, System, Tick, LAST, NODES};
use axe_model::{Node, Secs};
use serde_json::{json, Value};
use tokio::sync::mpsc;

use super::server_beside::{
    alert_key, call, keep_leases, request, status, text, Beside, BEGIN, BOT, NODE, SERVICE,
};
use super::test_clock as clock;
use super::{handshake, renew, unasked, Job, Link, Slot, MUX_QUEUE};
use crate::topic::{Topic, Topics};

/// The pinned seed: what it reaches is checked, at a tenth of the sequences
/// too (pull requests). When it misses something after a change, look first
/// why that no longer happens; then raise its weight ([`System::steps`]) or
/// pick a seed that reaches it.
const SEED: u64 = 8017;
const STEPS: u64 = 180;
const TITLE: &str = "Holder and Link";
type Answer = Box<dyn FnOnce(Value) + Send>;

/// The server's side of one connection, as its loop would hold it.
struct Wire {
    link: Link,
    jobs: mpsc::Receiver<Job>,
    /// Frames the node has not answered, oldest first (`None`: a heartbeat).
    waiting: VecDeque<Option<Answer>>,
    offers: BTreeMap<(Work, i64), Answer>,
}

pub(super) struct Rig {
    beside: Beside<Box<System>>,
    wires: [Option<Wire>; NODES],
    /// A link let in and not connected yet.
    dialled: [Option<Link>; NODES],
    /// The link before the present one.
    old: [Option<Link>; NODES],
    /// The body of each request made: said again, it is the same.
    bodies: BTreeMap<u64, Value>,
}

impl std::ops::Deref for Rig {
    type Target = Beside<Box<System>>;
    fn deref(&self) -> &Beside<Box<System>> {
        &self.beside
    }
}

impl std::ops::DerefMut for Rig {
    fn deref_mut(&mut self) -> &mut Beside<Box<System>> {
        &mut self.beside
    }
}

/// It has room for everything: how full a node is, is not the models'.
fn room() -> Value {
    json!({"tasks_free": 50, "bots_free": null, "tasks": true, "bots": true})
}

fn kind_name(k: Kind) -> &'static str {
    match k {
        Kind::Task => "task",
        Kind::Bot => "bot",
        Kind::Service => "service",
    }
}

impl Rig {
    pub(super) fn new(model: System) -> Rig {
        clock::set(Some(BEGIN));
        Rig {
            beside: Beside::new(Box::new(model)),
            wires: [None, None],
            dialled: [None, None],
            old: [None, None],
            bodies: BTreeMap::new(),
        }
    }

    // --- Frames.

    /// Takes what the server queued for node `n`; its loop renews the
    /// node's leases before each frame goes out.
    fn take_frames(&mut self, n: Node) -> Vec<Msg> {
        let mut out = vec![];
        let mut queued = vec![];
        if let Some(w) = &mut self.wires[n] {
            while let Ok(job) = w.jobs.try_recv() {
                queued.push(job);
            }
        }
        for job in queued {
            let m = self.read_frame(&job.query);
            renew(self.st(), NODE[n]).unwrap();
            let w = self.wires[n].as_mut().unwrap();
            match &m {
                Msg::Offer { work, number } => {
                    w.offers.insert((*work, *number), job.reply);
                }
                _ => w.waiting.push_back(Some(job.reply)),
            }
            out.push(m);
        }
        out
    }

    /// A message of a node, as the frame it sends unasked.
    fn write_frame(&self, m: &Msg) -> Option<Value> {
        Some(match m {
            Msg::Room => json!({"kind": "node_telemetry", "telemetry": room()}),
            Msg::Runs(listed, open) => {
                let one = |l: &Listed| {
                    json!({"kind": kind_name(l.work.0), "run": self.runs[&l.run],
                        "fence": l.number})
                };
                let open: Vec<i64> = open.iter().map(|r| self.runs[r]).collect();
                json!({"kind": "reattach_runs",
                    "runs": listed.iter().map(one).collect::<Vec<_>>(), "open_tasks": open})
            }
            Msg::Report(r) => {
                let mut statuses = serde_json::Map::new();
                let mut fences = serde_json::Map::new();
                for (s, p) in &r.runs {
                    let state = if p.stopping { "stopping" } else { "running" };
                    let status = json!({"state": state, "pid": p.process,
                        "started_at": p.process.to_string()});
                    statuses.insert(SERVICE[*s].into(), status);
                    if let Some(f) = p.number {
                        fences.insert(SERVICE[*s].into(), json!(f));
                    }
                }
                for (s, d) in &r.doing {
                    let status = serde_json::to_value(status(d)).unwrap();
                    statuses.insert(SERVICE[*s].into(), status);
                }
                for (s, f) in &r.stopped {
                    let stopped = || json!({"state": "stopped"});
                    statuses.entry(SERVICE[*s]).or_insert_with(stopped);
                    if let Some(f) = f {
                        fences.insert(SERVICE[*s].into(), json!(f));
                    }
                }
                json!({"kind": "service_status", "seq": r.seq, "statuses": statuses,
                    "fences": fences})
            }
            _ => return None,
        })
    }

    /// The node answered a frame: the loop's part of it.
    fn answered(&mut self, n: Node, job: Option<Answer>, answer: Value) {
        let st = Arc::clone(self.st());
        let w = self.wires[n].as_ref().unwrap();
        super::heartbeat(&st, &w.link).unwrap();
        if let Some(reply) = job {
            reply(answer);
        }
    }

    fn hear(&mut self, n: Node, m: &Msg) {
        match m {
            Msg::Read => {
                let job = self.wires[n].as_mut().unwrap().waiting.pop_front();
                self.answered(n, job.expect("a frame it answers"), json!({"ok": true}));
            }
            Msg::Answer {
                work, number, yes, ..
            } => {
                let w = self.wires[n].as_mut().unwrap();
                if let Some(job) = w.offers.remove(&(*work, *number)) {
                    let status = if *yes { "accepted" } else { "busy" };
                    let answer = json!({"status": status, "telemetry": room()});
                    self.answered(n, Some(job), answer);
                }
            }
            _ => {
                let frame = self.write_frame(m).expect("an unasked frame");
                let w = self.wires[n].as_ref().unwrap();
                unasked(self.st(), &w.link, &frame).unwrap();
            }
        }
    }

    /// The link of `n` ended (`run`, after its loop).
    fn hang_up(&mut self, n: Node) {
        if let Some(w) = self.wires[n].take() {
            let st = self.st();
            st.push.parted(&w.link.connection);
            let mut relay = st.relay.lock().unwrap();
            if relay
                .get(NODE[n])
                .is_some_and(|s| s.connection == w.link.connection)
            {
                relay.remove(NODE[n]);
                st.live.link(NODE[n], false);
                drop(relay);
                st.push.disconnected(NODE[n], &w.link.connection);
                st.live.disconnected(&st.conn(), NODE[n]).unwrap();
                st.changes.bump(&Topics::of([Topic::Node]));
            }
        }
        self.old[n] = None;
    }

    // --- Requests.

    fn body(&self, n: Node, c: &Call) -> Value {
        let run = c.run.map(|r| self.runs[&r]);
        let number = c.number;
        let bot = c.work.0 == Kind::Bot;
        let claim = || {
            let key = (c.work.1, number.unwrap_or_default());
            self.claims.get(&key).cloned().unwrap_or("none".into())
        };
        let (op, mut b) = match c.ask {
            Ask::Claim if bot => (
                "bot_claim",
                json!({"bot": BOT[c.work.1], "context": "background", "agent": "x",
                    "claim": format!("dispatch:{}", c.id)}),
            ),
            Ask::Claim => (
                "claim",
                json!({"task": self.tasks[c.work.1], "claim": format!("dispatch:{}", c.id),
                    "max_runs": self.model.most}),
            ),
            Ask::Start => (
                "prepare",
                json!({"task": self.tasks[c.work.1], "claim": claim(), "agent": "x",
                    "mode": "fresh", "log": "/unused", "event": {}}),
            ),
            Ask::Key if bot => ("run_token", json!({ "run": run })),
            Ask::Key => (
                "run_token",
                json!({"run": run, "task": self.tasks[c.work.1]}),
            ),
            Ask::Activity => (
                if bot { "bot_activity" } else { "activity" },
                json!({"run": run, "activity": c.id.to_string()}),
            ),
            Ask::Cut => ("drain_abort", json!({ "run": run })),
            Ask::Finish(end) if bot => {
                let (code, reason) = match end {
                    End::Clean => (Some(0), "exit"),
                    End::Stopped => (None, "stop"),
                    End::NodeStopped => (None, "dispatcher_stopped"),
                    other => panic!("a bot's run does not end with {other:?} here"),
                };
                (
                    "bot_finish",
                    json!({"run": run, "code": code, "reason": reason}),
                )
            }
            Ask::Finish(end) => {
                let mut b = json!({"run": run, "code": 0, "resumed": false, "event": {},
                    "note": "session exited"});
                match end {
                    End::Clean => {}
                    End::ResumeCrash => (b["code"], b["resumed"]) = (json!(1), json!(true)),
                    End::Crash => b["code"] = json!(1),
                    End::Outage { again } => {
                        b["code"] = json!(1);
                        b["api_error"] = json!({"class": axe_core::failure::QUOTA_EXHAUSTED,
                            "retry_at": BEGIN + again as i64});
                    }
                    End::Moved => {
                        b["code"] = json!(1);
                        b["api_error"] = json!({"class": axe_core::failure::QUOTA_EXHAUSTED,
                            "retry_at": BEGIN + LAST as i64});
                        b["quota_fallback"] = json!(true);
                    }
                    End::NoLogin => {
                        b["code"] = json!(1);
                        b["api_error"] = json!({"class": axe_core::failure::AUTH_INVALID});
                    }
                    End::Drained => (b["code"], b["drained"]) = (json!(null), json!(true)),
                    End::Stopped => (b["code"], b["aborted"]) = (json!(null), json!(true)),
                    End::NodeStopped => {
                        (b["code"], b["note"]) = (json!(null), json!("dispatcher stopped"));
                    }
                    End::Settled => (b["code"], b["settled"]) = (json!(null), json!(true)),
                }
                ("finish", b)
            }
            Ask::GiveBack => (
                "release",
                json!({"task": self.tasks[c.work.1], "claim": claim(), "wait": 1,
                    "note": "no runtime"}),
            ),
            Ask::Block | Ask::Skip => (
                if c.ask == Ask::Skip {
                    "pre_check_done"
                } else {
                    "block"
                },
                json!({"task": self.tasks[c.work.1], "claim": claim(), "note": "n"}),
            ),
            Ask::Notice => unreachable!("not made up"),
        };
        b["fence"] = json!(number);
        json!({"dispatcher": NODE[n], "generation": self.generation[n],
            "operation_id": format!("op-{}", c.id), "op": op, "body": b})
    }

    fn arrive(&mut self, n: Node, id: u64, lost: bool) -> Result<(), String> {
        let c = self.model.nodes[n]
            .calls
            .iter()
            .find(|c| c.id == id)
            .unwrap()
            .clone();
        if c.work.0 == Kind::Service {
            return self.service_arrive(n, &c, lost);
        }
        let body = match self.bodies.get(&id) {
            Some(b) => b.clone(),
            None => self.body(n, &c),
        };
        self.bodies.insert(id, body.clone());
        let r = call(self.st(), "POST", "/api/dispatcher/operation", &body);
        self.answered_as(n, &c, &body, &r, lost).map(|_| ())
    }

    fn service_arrive(&mut self, n: Node, c: &Call, lost: bool) -> Result<(), String> {
        let name = SERVICE[c.work.1];
        let r = match c.ask {
            Ask::Key => call(
                self.st(),
                "POST",
                "/api/dispatcher/service-token",
                &json!({"id": NODE[n], "generation": self.generation[n], "service": name,
                    "fence": c.number}),
            ),
            _ => {
                let fences: BTreeMap<&str, i64> = c.number.iter().map(|f| (name, *f)).collect();
                let goes_on = c.alert.is_some_and(|a| a.owner);
                let kind = if goes_on { "escalate" } else { "crash_loop" };
                let key = match &c.alert {
                    Some(a) => alert_key(c.work.1, a),
                    None => format!("k{}", c.id),
                };
                call(
                    self.st(),
                    "POST",
                    "/api/dispatcher/service-notice",
                    &json!({"bot": BOT[0], "kind": kind, "services": [name],
                        "text": "it fails", "key": key, "id": NODE[n], "fences": fences}),
                )
            }
        };
        self.service_answered_as(n, c, &r, lost).map(|_| ())
    }

    // --- Steps.

    fn pass(&mut self) -> Result<(), String> {
        super::super::scheduler::pass(self.st()).map_err(|e| format!("the pass failed: {e:#}"))?;
        let mut seen = Passed::default();
        for (kind, id, node, number, state, until) in self.leases() {
            if kind == "service" {
                let w = self.work(&kind, &id);
                seen.services[w.1] = Some((node, number, until, state == "running"));
            }
        }
        for (s, known) in seen.known.iter_mut().enumerate() {
            let conn = self.st().conn();
            // What the model knows of one that is not there says nothing.
            *known = match self.there(&conn, s) {
                true => self.service(&conn, s).1,
                false => self.model.services.get(s).and_then(|v| v.seen),
            };
        }
        for (n, sent) in seen.sent.iter_mut().enumerate() {
            *sent = self.take_frames(n);
        }
        if self.model.only_services {
            seen.words = Some(self.heard(&self.st().conn())?);
        }
        self.model.passed(&seen)
    }

    fn later(&mut self, secs: Secs) {
        for _ in 0..secs {
            for t in self.model.second() {
                match t {
                    Tick::Second => {
                        clock::set(Some(BEGIN + self.model.now as i64));
                        keep_leases(self.st());
                    }
                    Tick::Beat { node, answered } => {
                        renew(self.st(), NODE[node]).unwrap();
                        match answered {
                            true => self.answered(node, None, json!({})),
                            false => {
                                let w = self.wires[node].as_mut().unwrap();
                                w.waiting.push_back(None);
                            }
                        }
                    }
                    Tick::Cut { node } => self.hang_up(node),
                    Tick::Unanswered { node, work, number } => {
                        let w = self.wires[node].as_mut().unwrap();
                        let job = w.offers.remove(&(work, number)).unwrap();
                        job(json!({"status": "timeout"}));
                    }
                }
            }
        }
    }

    fn dial(&mut self, n: Node) {
        let st = Arc::clone(self.st());
        let me = json!({"id": NODE[n], "generation": self.generation[n], "relay_ids": true,
            "protocol": crate::version::PROTOCOL});
        let r = call(&st, "POST", "/api/dispatcher/register", &me);
        let removed = self.model.nodes[n].removed;
        match removed {
            true => assert!(text(&r).contains("was removed"), "{}", text(&r)),
            false => assert_eq!(r.status, 200, "{}", text(&r)),
        }
        let path = format!(
            "/api/dispatcher/connect?id={}&generation={}&instance=i",
            NODE[n], self.generation[n]
        );
        let mut req = request("GET", &path, &json!({}));
        for (k, v) in [
            ("sec-websocket-key", "dGhlIHNhbXBsZSBub25jZQ=="),
            ("sec-websocket-version", "13"),
            ("upgrade", "websocket"),
        ] {
            req.headers.insert(k.into(), v.into());
        }
        let link = handshake(&st, &req);
        self.dialled[n] = match removed {
            true => {
                let why = format!("{:#}", link.err().expect("a removed node is let in"));
                assert!(why.contains("stale dispatcher ownership"), "{why}");
                None
            }
            false => Some(link.unwrap()),
        };
    }

    /// What `run` does before its loop.
    fn connect(&mut self, n: Node) {
        let st = Arc::clone(self.st());
        let link = self.dialled[n].take().expect("it dialled");
        let (sender, jobs) = mpsc::channel(MUX_QUEUE);
        {
            let mut relay = st.relay.lock().unwrap();
            let slot = Slot {
                connection: link.connection.clone(),
                instance: link.instance.clone(),
                sender,
            };
            st.live.link(&link.id, true);
            relay.insert(link.id.clone(), slot);
            let scope = link.scope.clone();
            st.push
                .connected(&link.id, &link.connection, &link.generation, scope);
        }
        st.changes.bump(&Topics::of([Topic::Node]));
        let wire = Wire {
            link,
            jobs,
            waiting: VecDeque::new(),
            offers: BTreeMap::new(),
        };
        self.old[n] = self.wires[n].replace(wire).map(|w| w.link);
    }

    fn take(&mut self, step: &Step) -> Result<(), String> {
        match *step {
            Step::Pass => return self.pass(),
            Step::Later(s) => {
                self.later(s);
                return Ok(());
            }
            Step::Arrive(n, id, lost) => return self.arrive(n, id, lost),
            Step::Restart => {
                self.wires = [None, None];
                self.dialled = [None, None];
                self.old = [None, None];
                self.restart();
            }
            Step::Crash(n) => self.hang_up(n),
            Step::Dial(n) => self.dial(n),
            Step::Connect(n) => self.connect(n),
            Step::Hear(n) => {
                let m = self.model.nodes[n].link.up[0].message.clone();
                self.hear(n, &m);
            }
            Step::HearOld(n) => {
                let m = self.model.nodes[n].old.clone().unwrap();
                let frame = self.write_frame(&m).expect("an unasked frame");
                unasked(self.st(), self.old[n].as_ref().unwrap(), &frame).unwrap();
            }
            _ => {
                self.owner(step)?;
                if let Step::Remove(n, force) = *step {
                    if self.model.removes(n, force) {
                        self.old[n] = None;
                        let wire = self.wires[n].iter_mut();
                        wire.for_each(|w| w.offers.clear());
                    }
                }
            }
        }
        let mut want: [Vec<Msg>; NODES] = Default::default();
        for (n, m) in self.model.take(step) {
            want[n].push(m);
        }
        for n in 0..NODES {
            // Its loop ends when a removed node said its last word.
            let p = &self.model.nodes[n];
            let (parts, open) = (p.removed, p.link.open());
            let waits = |w: &Wire| self.st().push.dismissed(&w.link.connection);
            let waits = self.wires[n].as_ref().is_some_and(waits);
            if parts && waits != open {
                return Err(format!("the server waits for removed node {n}: {waits}"));
            }
            if parts && !open {
                self.hang_up(n);
            }
        }
        for (n, want) in want.iter().enumerate() {
            let got = self.take_frames(n);
            if got != *want {
                return Err(format!("node {n} was told {got:?} at once, not {want:?}"));
            }
        }
        Ok(())
    }

    // --- The database, beside the model.

    fn checked(&mut self, step: &Step) -> Result<(), String> {
        let before = self.model.shape();
        self.take(step)?;
        let changed = before != self.model.shape();
        self.model.cov.step(&step.kind(), changed);
        self.compare()?;
        self.forget_keys();
        self.model.check()
    }
}

impl Subject for Rig {
    type Step = Step;

    fn steps(&self) -> Vec<(u64, Step)> {
        self.model.steps()
    }

    fn can(&self, step: &Step) -> bool {
        self.model.can(step)
    }

    fn step(&mut self, step: &Step) -> Result<(), String> {
        self.checked(step)
    }

    fn end(&mut self) -> Result<(), String> {
        let said = |e: String| format!("then, with every node back and all said: {e}");
        // What a removed node left goes on for as long as a hold lasts.
        let left = |rig: &Rig| rig.model.hold.values().any(|h| h.name() == "left");
        // One that will not stop is made to before it goes elsewhere.
        let rounds = if self.model.only_services { 7 } else { 4 };
        let (mut calm, mut waited) = (0, 0);
        while calm < rounds {
            match left(self) && waited < 16 {
                true => waited += 1,
                false => calm += 1,
            }
            for _ in 0..500 {
                let Some(s) = self.model.calm() else { break };
                self.checked(&s).map_err(|e| said(format!("{s}: {e}")))?;
            }
            // Long enough for the server to look at everything by itself.
            for s in [Step::Pass, Step::Later(6), Step::Pass] {
                self.checked(&s).map_err(|e| said(format!("{s}: {e}")))?;
            }
        }
        self.model.calmed().map_err(said)
    }
}

impl Drop for Rig {
    fn drop(&mut self) {
        clock::set(None);
    }
}

/// The loop of a link (`multiplexed`) is not run here; the test takes its
/// place. At least the two agree on how long they wait.
#[test]
fn the_loop_waits_as_long_as_the_model() {
    assert_eq!(super::IDLE.as_secs(), system::PATIENCE);
    assert_eq!(axe_core::lease::DISPATCH_TTL as u64, system::PATIENCE);
    assert_eq!(axe_core::lease::RUN_TTL as u64, system::GRACE);
}

/// A task waits: the one node it may run on refused it a moment ago. Each
/// change that lets it run elsewhere counts in the server's next pass, at the
/// same instant, and not when that wait or the kept plan is over.
#[test]
fn a_waiting_task_is_offered_as_soon_as_it_may_run_elsewhere() {
    use axe_core::db::{apply_changes, Actor, Changes};
    use axe_core::rule::{self, parse_uses};

    type Change = fn(&Rig);
    fn set(rig: &Rig, f: impl FnOnce(&mut Changes)) {
        let mut c = Changes::default();
        f(&mut c);
        let done = rig.write(|conn| {
            let tx = conn.unchecked_transaction()?;
            apply_changes(&tx, &Actor::new("human"), rig.tasks[0], &c, None)?;
            Ok(tx.commit()?)
        });
        done.unwrap();
    }
    fn ruled(rig: &Rig) {
        let new = json!({"match": {"label": "here"}, "use": [{"node": NODE[0],
            "harness": "claude-code"}]});
        let new = serde_json::from_value(new).unwrap();
        let done = rig.write(|c| rule::add(c, &Actor::new("human"), &new));
        done.unwrap();
        set(rig, |c| c.add_labels = vec!["here".into()]);
    }
    let cases: [(&str, Change, Change); 6] = [
        (
            "its bot may use one more node",
            |rig| rig.allow(&[NODE[0]]).unwrap(),
            |rig| rig.allow(&NODE).unwrap(),
        ),
        (
            "it goes to a bot that may use another node",
            |rig| rig.allow(&[NODE[0]]).unwrap(),
            |rig| set(rig, |c| c.owner = Some(format!("bot:{}", BOT[1]))),
        ),
        (
            "it asks for no node any more",
            |rig| set(rig, |c| c.node = Some(NODE[0].into())),
            |rig| set(rig, |c| c.node = Some("none".into())),
        ),
        ("its own list names another node", ruled, |rig| {
            set(rig, |c| {
                c.uses = Some(parse_uses(&["nb/claude-code"]).unwrap())
            })
        }),
        ("its rule is gone", ruled, |rig| {
            let done = rig.write(|c| {
                let id = rule::list(c)?[0].id;
                rule::remove(c, &Actor::new("human"), id)
            });
            done.unwrap();
        }),
        ("its rule does not match any more", ruled, |rig| {
            set(rig, |c| c.remove_labels = vec!["here".into()]);
        }),
    ];
    let mut late = vec![];
    for (what, before, change) in cases {
        let mut rig = Rig::new(System::of_tasks(2));
        for n in 0..NODES {
            rig.take(&Step::Dial(n)).unwrap();
            rig.take(&Step::Connect(n)).unwrap();
            while rig.model.can(&Step::Hear(n)) {
                rig.take(&Step::Hear(n)).unwrap();
            }
        }
        // From here on the model is not asked: it has no rules.
        before(&rig);
        let others = "UPDATE tasks SET state='done' WHERE id<>?1";
        let id = rig.tasks[0];
        rig.write(|c| Ok(c.execute(others, [id])?)).unwrap();
        clock::set(Some(BEGIN + 1));
        let st = Arc::clone(rig.st());
        let pass = || crate::server::scheduler::pass(&st).unwrap();
        let on = |rig: &Rig| rig.leases().iter().find(|l| l.0 == "task").map(|l| l.2);
        pass();
        assert_eq!(on(&rig), Some(0), "{what}: first");
        let jobs = &mut rig.wires[0].as_mut().unwrap().jobs;
        let mut jobs = std::iter::from_fn(|| jobs.try_recv().ok());
        let offer = jobs.find(|j| j.query["kind"] == "dispatch_task");
        (offer.expect("the offer").reply)(json!({"status": "busy", "telemetry": room()}));
        pass();
        pass();
        assert_eq!(on(&rig), None, "{what}: before");
        change(&rig);
        pass();
        if on(&rig) != Some(1) {
            late.push(what);
        }
    }
    assert!(late.is_empty(), "it still waits: {late:#?}");
}

pub(super) fn number(var: &str) -> Option<u64> {
    std::env::var(var).ok().and_then(|v| v.parse().ok())
}

/// The sequences of one seed on `model`; what they reached, or the one that
/// failed.
pub(super) fn run(seed: u64, cases: u64, mut model: impl FnMut() -> System) -> Coverage {
    let mut all = Coverage::default();
    let config = Config {
        seed,
        cases,
        part: (0, 1),
        steps: STEPS,
        tries: u64::MAX,
    };
    clock::set(Some(BEGIN));
    let r = explore(
        config,
        || Rig::new(model()),
        |rig: Rig| all.merge(&rig.model.cov),
    );
    clock::set(None);
    if let Err(f) = r {
        panic!("the server and the model disagree\n{f}");
    }
    all
}

pub(super) fn cases() -> u64 {
    std::env::var("AXE_MBT_CASES")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(600)
}

/// The report on what `seed` reached, printed and (`AXE_MBT_REPORT`) kept as
/// `name`.
pub(super) fn report(name: &str, title: &str, seed: u64, reached: &Coverage, want: &Declared) {
    let title = format!("{title}, on the server (seed {seed})");
    let report = reached.report(&title, want);
    if let Ok(dir) = std::env::var("AXE_MBT_REPORT") {
        std::fs::create_dir_all(&dir).unwrap();
        let file = format!("{name}-{seed}.md");
        std::fs::write(Path::new(&dir).join(file), &report).unwrap();
    }
    println!("{report}");
}

/// The pinned seed: every declared state, transition, guard, fault and join
/// must really have happened.
#[test]
fn a_task_a_bot_and_a_service_are_each_held_by_one_node() {
    let reached = run(SEED, cases(), System::new);
    let want = system::declared();
    report("holder-link", TITLE, SEED, &reached, &want);
    let missing = reached.missing(&want);
    assert!(missing.is_empty(), "never happened: {missing:#?}");
}

/// Another seed whenever one is given: it only has to agree.
#[test]
fn another_seed_agrees_too() {
    let seed = number("AXE_MBT_SEED").or_else(|| number("PROPTEST_RNG_SEED"));
    if let Some(seed) = seed.filter(|s| *s != SEED) {
        let reached = run(seed, cases(), System::new);
        report("holder-link", TITLE, seed, &reached, &system::declared());
    }
}
