//! Model-based test of the per-context bot runtime (store doc
//! harvis/docs/decisions/axe-chat-channel.md §12, Tier 2, P3): random
//! interleavings of wakes (self-wakes and Telegram messages in several
//! contexts), claims, hook and prompt inbox takes, run ends (clean, failed,
//! stopped), `stop`/`reset` of one context, pause and resume, and notes
//! writes with fresh or stale revisions run against the real SQLite
//! implementation (`bot.rs`, `bot_context.rs`) beside a small reference
//! model. Every step checks the invariants:
//!
//! - live runs of the bot never exceed its `max_concurrent_runs`;
//! - a context has at most one live run, and its `live_run_id` is it;
//! - a run (its prompt or an inbox take) only ever gets wakes of its own
//!   context, and a wake is delivered at most once while it is out;
//! - no wake is lost: at the end, with the bot resumed and every run
//!   finished, claims deliver every wake still queued;
//! - a notes write with a stale `notes_rev` always fails with
//!   `NotesConflict` and changes nothing; a fresh one bumps the revision;
//! - a task event that only rides along never causes a run: it waits in no
//!   wake of its own, the next `background` run that starts for another
//!   reason gets all waiting ones in one digest, a run in a chat gets none,
//!   and a run that fails hands them back.
//!
//! Multi-node (store doc
//! harvis/docs/decisions/axe-multi-node-affinity-dispatch.md §4.3, Phase 3):
//! the bot is allowed on two nodes and claims come from either. Also:
//!
//! - a wake asking for a node (`axe bot wake --node`) only ever reaches a
//!   run on that node, and every claim delivers at least one wake;
//! - a claim resumes exactly when the context holds a session saved by a run
//!   on the claiming node (`session_node`); elsewhere it starts fresh;
//! - a claim names its node, and the node of the context's previous run
//!   when that was another (`prev_node`).
//!
//! `AXE_MBT_CASES` sets the number of sequences (default 1000).
use std::collections::{BTreeMap, BTreeSet};

use axe_core::bot::{self, NewMessage};
use axe_core::db::{self, Actor, Fields, NewTask};
use axe_core::subscription::{self, Change};
use proptest::prelude::*;
use rusqlite::Connection;

const T0: i64 = 1_900_000_000;
/// The contexts wakes go to: background and two Telegram chats.
const CONTEXTS: [&str; 3] = ["background", "telegram:11", "telegram:22"];
const CHATS: [i64; 3] = [0, 11, 22];
/// The bot's two allowed nodes (dispatcher ids).
const NODES: [&str; 2] = ["d0", "d1"];

#[derive(Debug, Clone)]
enum Action {
    /// A self-wake due now in context `CONTEXTS[i]`.
    Wake(usize),
    /// A self-wake due now in context `CONTEXTS[i]` for node `NODES[n]`.
    WakeOn(usize, usize),
    /// An owner message in chat `CHATS[i]` (i ≥ 1).
    Message(usize),
    /// A task event the bot's subscription only lets ride along.
    Ride,
    /// Node `NODES[n]` claims the bot's next ready context.
    Claim(usize),
    /// Live run `i` (mod live runs) takes its inbox through a hook.
    Take {
        run: usize,
        hook: usize,
    },
    /// Live run `i` ends: 0 clean, 1 failed, 2 stopped.
    Finish {
        run: usize,
        how: u8,
    },
    /// `stop` (or `reset`) of context `CONTEXTS[i]`.
    Stop(usize),
    Reset(usize),
    Pause,
    Resume,
    /// Notes written with the current revision, or a stale one.
    Notes {
        stale: bool,
    },
    /// The clock moves on, seconds.
    Advance(i64),
}

fn action() -> impl Strategy<Value = Action> {
    prop_oneof![
        3 => (0..3usize).prop_map(Action::Wake),
        2 => (0..3usize, 0..2usize).prop_map(|(i, n)| Action::WakeOn(i, n)),
        3 => (1..3usize).prop_map(Action::Message),
        2 => Just(Action::Ride),
        4 => (0..2usize).prop_map(Action::Claim),
        3 => (0..4usize, 0..3usize).prop_map(|(run, hook)| Action::Take { run, hook }),
        3 => (0..4usize, 0..3u8).prop_map(|(run, how)| Action::Finish { run, how }),
        1 => (0..3usize).prop_map(Action::Stop),
        1 => (0..3usize).prop_map(Action::Reset),
        1 => Just(Action::Pause),
        1 => Just(Action::Resume),
        2 => any::<bool>().prop_map(|stale| Action::Notes { stale }),
        2 => (1..4i64).prop_map(Action::Advance),
    ]
}

struct Rig {
    conn: Connection,
    now: i64,
    /// Live runs: run id -> context key.
    live: BTreeMap<i64, String>,
    /// Wakes created (id -> context key) and those out to a run.
    wakes: BTreeMap<i64, String>,
    out: BTreeMap<i64, i64>,
    msg_id: i64,
    notes_rev: i64,
    max: i64,
    claims: i64,
    /// Live run -> its node; wake -> the node it asked for.
    live_node: BTreeMap<i64, String>,
    wake_node: BTreeMap<i64, String>,
    /// Context -> the node of the run that saved its session, and the node
    /// of its latest run.
    saved_by: BTreeMap<String, String>,
    last_node: BTreeMap<String, String>,
    /// Ride-along events no run has, and those a live run got.
    riding: usize,
    rode: BTreeMap<i64, usize>,
    _dir: tempfile::TempDir,
}

fn who() -> Actor {
    Actor::new("human")
}

impl Rig {
    fn new(max: i64) -> Rig {
        let dir = tempfile::tempdir().unwrap();
        let mut conn = db::open(&dir.path().join("t.db")).unwrap();
        let nb: bot::NewBot = serde_json::from_value(serde_json::json!({"name":"b"})).unwrap();
        bot::create(&mut conn, &who(), &nb, T0).unwrap();
        conn.execute("UPDATE bots SET max_concurrent_runs=?1", [max])
            .unwrap();
        let all = Change {
            all: true,
            ..Default::default()
        };
        subscription::subscribe(&mut conn, &who(), "b", &all, "test", T0).unwrap();
        let tx = conn.transaction().unwrap();
        let allowed: Vec<String> = NODES.iter().map(|n| format!("node:{n}")).collect();
        axe_core::node_bind::set_allowed(&tx, "b", &allowed).unwrap();
        tx.commit().unwrap();
        let mut rig = Rig {
            conn,
            now: T0,
            live: BTreeMap::new(),
            wakes: BTreeMap::new(),
            out: BTreeMap::new(),
            msg_id: 0,
            notes_rev: 0,
            max,
            claims: 0,
            live_node: BTreeMap::new(),
            wake_node: BTreeMap::new(),
            saved_by: BTreeMap::new(),
            last_node: BTreeMap::new(),
            riding: 0,
            rode: BTreeMap::new(),
            _dir: dir,
        };
        // Wakes `create` queued (the first run's).
        let ids: Vec<(i64, String)> = rig
            .conn
            .prepare(
                "SELECT w.id, c.context_key FROM bot_wakes w JOIN bot_contexts c
                 ON c.id=w.context_id",
            )
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        rig.wakes.extend(ids);
        rig
    }

    fn live_nth(&self, i: usize) -> Option<(i64, String)> {
        if self.live.is_empty() {
            return None;
        }
        self.live
            .iter()
            .nth(i % self.live.len())
            .map(|(r, c)| (*r, c.clone()))
    }

    /// Records wakes delivered to `run` (of context `ctx`), checking each
    /// belongs to the context and was not out already.
    fn delivered(&mut self, run: i64, ctx: &str, ids: &[(i64, Option<String>)]) {
        for (id, wctx) in ids {
            if let Some(n) = self.wake_node.get(id) {
                assert_eq!(
                    Some(n),
                    self.live_node.get(&run),
                    "wake {id} for {n} delivered to run {run}"
                );
            }
            assert_eq!(
                wctx.as_deref(),
                Some(ctx),
                "wake {id} of {wctx:?} delivered to run {run} of {ctx}"
            );
            if let Some(c) = self.wakes.get(id) {
                assert_eq!(c, ctx, "wake {id} created in {c}, delivered in {ctx}");
            }
            assert!(
                self.out.insert(*id, run).is_none(),
                "wake {id} delivered twice"
            );
        }
    }

    /// Wakes a run handed back to the queue (a failed or stopped run's
    /// prompt wakes) are no longer out.
    fn returned(&mut self, run: i64) {
        let back: BTreeSet<i64> = self
            .out
            .iter()
            .filter(|(_, r)| **r == run)
            .map(|(w, _)| *w)
            .collect();
        for w in back {
            let still: Option<i64> = self
                .conn
                .query_row("SELECT run_id FROM bot_wakes WHERE id=?1", [w], |r| {
                    r.get(0)
                })
                .unwrap();
            if still.is_none() {
                self.out.remove(&w);
            }
        }
    }

    fn claim(&mut self, n: usize) -> bool {
        self.claims += 1;
        let node = format!("node:{}", NODES[n]);
        let tx = self.conn.transaction().unwrap();
        let c = bot::claim_context_ms(
            &tx,
            "b",
            None,
            None,
            &format!("c{}", self.claims),
            NODES[n],
            "g",
            self.now * 1000,
        )
        .unwrap();
        tx.commit().unwrap();
        let Some(c) = c else {
            return false;
        };
        let ctx = c.context.clone().expect("a v40 claim names its context");
        assert!(
            !self.live.values().any(|x| *x == ctx),
            "context {ctx} claimed twice"
        );
        assert!(!c.wakes.is_empty(), "run {} on {node} got no wake", c.run);
        // Resumes exactly a session saved on this node.
        let stored: Option<String> = self
            .conn
            .query_row(
                "SELECT session_id FROM bot_contexts WHERE context_key=?1",
                [&ctx],
                |r| r.get(0),
            )
            .unwrap();
        let resumable = stored.is_some() && self.saved_by.get(&ctx) == Some(&node);
        assert_eq!(
            c.session.is_some(),
            resumable,
            "claim on {node} of {ctx}: stored {stored:?}, saved by {:?}",
            self.saved_by.get(&ctx)
        );
        assert_eq!(c.node.as_deref(), Some(node.as_str()));
        let prev = self.last_node.get(&ctx).filter(|p| **p != node).cloned();
        assert_eq!(c.prev_node, prev, "claim on {node} of {ctx}");
        self.last_node.insert(ctx.clone(), node.clone());
        self.live_node.insert(c.run, node);
        let (digests, caused): (Vec<_>, Vec<_>) = c
            .wakes
            .iter()
            .partition(|w| w.body.starts_with("Task events since"));
        assert!(!caused.is_empty(), "only ride-alongs caused run {}", c.run);
        let got: Vec<&str> = digests.iter().map(|w| w.body.as_str()).collect();
        if ctx == "background" && self.riding > 0 {
            assert_eq!(got.len(), 1, "run {} in {ctx}: {got:?}", c.run);
            let all = format!("new {} (", self.riding);
            assert!(got[0].contains(&all), "{all:?} not in {got:?}");
            self.rode.insert(c.run, std::mem::take(&mut self.riding));
        } else {
            assert!(got.is_empty(), "run {} in {ctx}: {got:?}", c.run);
        }
        let ids: Vec<(i64, Option<String>)> =
            caused.iter().map(|w| (w.id, w.context.clone())).collect();
        self.delivered(c.run, &ctx, &ids);
        self.live.insert(c.run, ctx);
        true
    }

    /// After run `run` ends: the node that saved its context's session, when
    /// the run's session is the one stored now.
    fn saved(&mut self, run: i64) {
        let Some(ctx) = self.live.get(&run).cloned() else {
            return;
        };
        let stored: Option<String> = self
            .conn
            .query_row(
                "SELECT session_id FROM bot_contexts WHERE context_key=?1",
                [&ctx],
                |r| r.get(0),
            )
            .unwrap();
        if stored == Some(format!("s-{run}")) {
            let node = self.live_node[&run].clone();
            self.saved_by.insert(ctx, node);
        }
    }

    fn finish(&mut self, run: i64, how: u8) {
        let (code, reason) = match how {
            0 => (Some(0), "exit"),
            1 => (Some(1), "exit"),
            _ => (None, "stop"),
        };
        let sid = format!("s-{run}");
        bot::finish(&self.conn, run, code, reason, Some(&sid), None, self.now).unwrap();
        self.saved(run);
        self.live.remove(&run);
        self.live_node.remove(&run);
        self.returned(run);
        let rode = self.rode.remove(&run).unwrap_or(0);
        if how == 1 {
            self.riding += rode;
        }
    }

    fn apply(&mut self, a: &Action) {
        match a {
            Action::Wake(i) => {
                let (id, _) = bot::add_wake_in(
                    &mut self.conn,
                    &who(),
                    "b",
                    self.now,
                    "w",
                    None,
                    None,
                    Some(CONTEXTS[*i]),
                    self.now,
                )
                .unwrap();
                self.wakes.insert(id, CONTEXTS[*i].to_string());
            }
            Action::WakeOn(i, n) => {
                let w = bot::WakeRequest {
                    now: true,
                    note: "on".into(),
                    context: Some(CONTEXTS[*i].into()),
                    node: Some(NODES[*n].into()),
                    ..Default::default()
                };
                let (id, _) =
                    bot::request_wake(&mut self.conn, &Actor::new("bot:b"), "b", &w, self.now)
                        .unwrap();
                self.wakes.insert(id, CONTEXTS[*i].to_string());
                self.wake_node.insert(id, format!("node:{}", NODES[*n]));
            }
            Action::Message(i) => {
                self.msg_id += 1;
                let m = NewMessage {
                    direction: "in".into(),
                    chat_id: CHATS[*i],
                    message_id: self.msg_id,
                    kind: "text".into(),
                    text: "hi".into(),
                    ..Default::default()
                };
                let (_, wake) =
                    bot::record_message(&mut self.conn, &Actor::new("owner"), "b", &m, self.now)
                        .unwrap();
                self.wakes
                    .insert(wake.unwrap(), format!("telegram:{}", CHATS[*i]));
            }
            Action::Ride => {
                let t = NewTask {
                    title: "t",
                    detail: "",
                    state: "pending",
                    agent: None,
                };
                let f = Fields {
                    owner: Some("bot:b".into()),
                    ..Default::default()
                };
                db::add_task_full(&mut self.conn, &who(), &t, &[], None, None, &f).unwrap();
                self.riding += 1;
            }
            Action::Claim(n) => {
                self.claim(*n);
            }
            Action::Take { run, hook } => {
                let Some((run, ctx)) = self.live_nth(*run) else {
                    return;
                };
                let hook = ["pre-tool", "post-tool", "stop"][*hook];
                let inbox = bot::inbox(
                    &mut self.conn,
                    &Actor::new("bot:b"),
                    "b",
                    Some(run),
                    true,
                    Some(hook),
                    None,
                    self.now,
                )
                .unwrap();
                let ids: Vec<(i64, Option<String>)> = inbox
                    .wakes
                    .iter()
                    .map(|w| (w.id, w.context.clone()))
                    .collect();
                self.delivered(run, &ctx, &ids);
            }
            Action::Finish { run, how } => {
                if let Some((run, _)) = self.live_nth(*run) {
                    self.finish(run, *how);
                }
            }
            Action::Stop(i) | Action::Reset(i) => {
                let action = if matches!(a, Action::Stop(_)) {
                    "stop"
                } else {
                    "reset"
                };
                let key = CONTEXTS[*i];
                let live_here = self.live.iter().find(|(_, c)| *c == key).map(|(r, _)| *r);
                let before: Vec<(i64, Option<String>, i64)> = self.contexts();
                let r = bot::change_in(&mut self.conn, &who(), "b", action, Some(key));
                let after = self.contexts();
                match (action, live_here) {
                    ("stop", Some(run)) => {
                        r.unwrap();
                        // Only the target's run is asked to stop.
                        let asked: Vec<i64> = self
                            .conn
                            .prepare(
                                "SELECT id FROM bot_runs WHERE stop_requested=1 AND ended_at IS NULL",
                            )
                            .unwrap()
                            .query_map([], |r| r.get(0))
                            .unwrap()
                            .collect::<rusqlite::Result<_>>()
                            .unwrap();
                        assert_eq!(asked, [run], "stop {key}");
                        self.finish(run, 2);
                    }
                    ("stop", None) => assert!(r.is_err(), "stop with no live run in {key}"),
                    (_, Some(_)) => {
                        assert!(r.is_err(), "reset of a live context {key}");
                        assert_eq!(before, after);
                    }
                    (_, None) => {
                        if r.is_ok() {
                            // Only the target's session is forgotten.
                            for (b, a) in before.iter().zip(&after) {
                                let target = self.key_of(b.0) == key;
                                if target {
                                    assert_eq!(a.1, None, "reset {key}");
                                } else {
                                    assert_eq!(a, b, "reset {key} touched context {}", b.0);
                                }
                            }
                        }
                    }
                }
            }
            Action::Pause => {
                bot::change(&mut self.conn, &who(), "b", "pause").unwrap();
                // The node kills every live run of a paused bot.
                for run in self.live.keys().copied().collect::<Vec<_>>() {
                    bot::finish(&self.conn, run, None, "pause", None, None, self.now).unwrap();
                    self.saved(run);
                    self.live.remove(&run);
                    self.live_node.remove(&run);
                    self.returned(run);
                }
            }
            Action::Resume => {
                bot::change(&mut self.conn, &who(), "b", "resume").unwrap();
            }
            Action::Notes { stale } => {
                let base = if *stale && self.notes_rev > 0 {
                    self.notes_rev - 1
                } else if *stale {
                    self.notes_rev + 1
                } else {
                    self.notes_rev
                };
                let text = format!("n{}", self.now + self.claims);
                let before = bot::get(&self.conn, "b").unwrap().notes;
                let r = bot::set_notes_at(&mut self.conn, &who(), "b", &text, "w", Some(base));
                if *stale {
                    let e = r.expect_err("a stale revision is refused");
                    assert!(e.downcast_ref::<bot::NotesConflict>().is_some(), "{e:#}");
                    assert_eq!(bot::get(&self.conn, "b").unwrap().notes, before);
                } else {
                    let b = r.unwrap();
                    if before != text {
                        self.notes_rev += 1;
                    }
                    assert_eq!(b.notes, text);
                }
                assert_eq!(bot::get(&self.conn, "b").unwrap().notes_rev, self.notes_rev);
            }
            Action::Advance(s) => self.now += s,
        }
    }

    fn key_of(&self, ctx: i64) -> String {
        self.conn
            .query_row(
                "SELECT context_key FROM bot_contexts WHERE id=?1",
                [ctx],
                |r| r.get(0),
            )
            .unwrap()
    }

    /// (id, session, live run) of every context.
    fn contexts(&self) -> Vec<(i64, Option<String>, i64)> {
        self.conn
            .prepare("SELECT id, session_id, COALESCE(live_run_id,0) FROM bot_contexts ORDER BY id")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap()
    }

    fn check(&self) {
        let live: Vec<(i64, Option<i64>)> = self
            .conn
            .prepare("SELECT id, context_id FROM bot_runs WHERE ended_at IS NULL ORDER BY id")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert!(
            live.len() as i64 <= self.max,
            "{} live runs, max {}",
            live.len(),
            self.max
        );
        assert_eq!(
            live.iter().map(|(r, _)| *r).collect::<BTreeSet<_>>(),
            self.live.keys().copied().collect::<BTreeSet<_>>()
        );
        let mut per_ctx = BTreeSet::new();
        for (run, ctx) in &live {
            let ctx = ctx.expect("every run has a context");
            assert!(per_ctx.insert(ctx), "two live runs in context {ctx}");
            let slot: Option<i64> = self
                .conn
                .query_row(
                    "SELECT live_run_id FROM bot_contexts WHERE id=?1",
                    [ctx],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(slot, Some(*run), "context {ctx} slot");
        }
        let stray: i64 = self
            .conn
            .query_row(
                "SELECT COUNT(*) FROM bot_contexts c WHERE live_run_id IS NOT NULL
                 AND NOT EXISTS (SELECT 1 FROM bot_runs r WHERE r.id=c.live_run_id
                   AND r.ended_at IS NULL AND r.context_id=c.id)",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(stray, 0, "a context slot holds an ended run");
        let orphans: i64 = self
            .conn
            .query_row(
                "SELECT COUNT(*) FROM bot_wakes WHERE context_id IS NULL",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(orphans, 0, "a wake without a context");
        let digests: i64 = self
            .conn
            .query_row(
                "SELECT COUNT(*) FROM bot_wakes WHERE run_id IS NULL AND key LIKE 'ride:%'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(digests, 0, "a ride-along digest waits to cause a run");
    }

    /// No lost wakes: resumed, with every run ended, claims (as the node
    /// makes them, finishing each cleanly) deliver every queued wake.
    fn drain(&mut self) {
        bot::change(&mut self.conn, &who(), "b", "resume").unwrap();
        for run in self.live.keys().copied().collect::<Vec<_>>() {
            self.finish(run, 0);
        }
        self.now += 60;
        for _ in 0..64 {
            // Either node: wakes for one wait for a claim from it.
            if !self.claim(0) && !self.claim(1) {
                break;
            }
            for run in self.live.keys().copied().collect::<Vec<_>>() {
                self.finish(run, 0);
            }
            self.check();
        }
        let queued: i64 = self
            .conn
            .query_row(
                "SELECT COUNT(*) FROM bot_wakes WHERE run_id IS NULL",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(queued, 0, "wakes left undelivered after the drain");
    }
}

fn cases() -> u32 {
    std::env::var("AXE_MBT_CASES")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(1000)
}

proptest! {
    #![proptest_config(ProptestConfig { cases: cases(), failure_persistence: None, ..ProptestConfig::default() })]
    #[test]
    fn bot_contexts_keep_their_invariants(
        max in 1..4i64,
        actions in proptest::collection::vec(action(), 1..60),
    ) {
        let mut rig = Rig::new(max);
        rig.check();
        for a in &actions {
            rig.apply(a);
            rig.check();
        }
        rig.drain();
    }
}
