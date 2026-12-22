//! The server's watch on its node (store doc
//! harvis/docs/decisions/axe-node-server-skew.md, section 1.7): the
//! `axe_node_state` gauge and one owner message per event, sent by the
//! server itself so that it works while the node and every bot are down.
//!
//! Events: the node is silent for `[server] node_silent_seconds` (again at
//! 1 h, then every 6 h); it registered below `min_protocol` and does not
//! upgrade itself (`auto_upgrade` off, or a node too old to say); its
//! self-upgrade failed. One "node back" message closes what was told, once
//! the node is `ok` again.
//!
//! Silence comes in episodes. One starts at the last report before a silent
//! gap and ends only when the node has reported for `node_silent_seconds`
//! without another: a sleeping laptop that wakes for a moment stays in the
//! same episode, sends nothing, and the 1 h and 6 h repeats count from the
//! episode's start.
//!
//! Silence is told only when something needs the node ([`needed`]), asked
//! again on every pass until it is: work that turns up later sends the
//! alert then. Otherwise the server only logs it, and its return too.
//!
//! The watch is pure: the server feeds it what it saw ([`Seen`]), the time
//! and [`needed`], and handles what [`Watch::step`] returns. Its memory is
//! the server process's: after a server restart a node still silent is
//! reported once more.

use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::Result;
use rusqlite::{Connection, OptionalExtension};
use serde::Deserialize;

use crate::node_bind::{self, Node};
use crate::{bot, db};

/// Every `state` value of `axe_node_state`.
pub const STATES: [&str; 4] = ["ok", "upgrade_required", "upgrading", "silent"];

/// Seconds without a report after which the node counts as silent in the
/// gauge: the node lease (`admission::REPORT_STALE`).
pub const STALE: u64 = crate::admission::REPORT_STALE.as_secs();

/// The second silence alert, at this much silence.
pub const REPEAT_FIRST: u64 = 3600;
/// Then one every this many seconds.
pub const REPEAT_EVERY: u64 = 6 * 3600;

/// A self-upgrade step the node reports (`POST /api/dispatcher/upgrade`).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Upgrade {
    /// `upgrading`, `failed` or `done`.
    pub state: String,
    /// The build it upgrades from and to (`build.artifact`, e.g.
    /// `sha-<commit>` or `v0.9.1`).
    #[serde(default)]
    pub from: Option<String>,
    #[serde(default)]
    pub to: Option<String>,
    /// Why it failed (fetch, digest or start check).
    #[serde(default)]
    pub error: Option<String>,
}

/// When a node report arrived, read once from both clocks: the wall time
/// names the report and never moves, the monotonic one ages it (it stands
/// still while this machine sleeps, so waking up is not a silent node).
#[derive(Debug, Clone, Copy)]
pub struct Heard {
    at: Instant,
    epoch: u64,
}

impl Heard {
    pub fn now() -> Heard {
        let wall = SystemTime::now().duration_since(UNIX_EPOCH);
        Heard::when(Instant::now(), wall.unwrap_or_default())
    }

    /// A report that arrived at `at`, `wall` after the epoch.
    pub fn when(at: Instant, wall: Duration) -> Heard {
        Heard {
            at,
            epoch: wall.as_secs(),
        }
    }

    /// [`Seen::last_report`] and [`Seen::silent_for`] at `at`.
    pub fn seen(&self, at: Instant) -> (u64, u64) {
        (self.epoch, at.duration_since(self.at).as_secs())
    }
}

/// What the server knows of one node at one moment.
#[derive(Debug, Clone, Default)]
pub struct Seen {
    /// The node's id; alerts name it.
    pub node: String,
    /// When the node last reported (epoch seconds); `None`: no node has
    /// ever connected (no lease and no report), so nothing is watched.
    pub last_report: Option<u64>,
    /// Seconds since that report.
    pub silent_for: u64,
    /// The protocol level of its last `register` (`None`: not since the
    /// server started).
    pub protocol: Option<u32>,
    pub min_protocol: u32,
    /// Its `auto_upgrade` mode is `breaking` or `match`: below
    /// `min_protocol` it upgrades itself (and says so) instead of waiting.
    pub self_upgrades: bool,
    /// Its last reported self-upgrade step, until it reports another or
    /// registers on the target build.
    pub upgrade: Option<Upgrade>,
}

impl Seen {
    fn below_min(&self) -> bool {
        self.protocol.is_some_and(|p| p < self.min_protocol)
    }

    fn failed(&self) -> Option<&Upgrade> {
        self.upgrade.as_ref().filter(|u| u.state == "failed")
    }

    fn upgrading(&self) -> bool {
        self.upgrade
            .as_ref()
            .is_some_and(|u| u.state == "upgrading")
    }
}

/// The gauge's state, or `None` when no node is known. Silent:
/// no report for [`STALE`], or for `silent_after` when that is shorter
/// (the moment the first silence alert is due).
pub fn state(seen: &Seen, silent_after: u64) -> Option<&'static str> {
    seen.last_report?;
    Some(if seen.silent_for >= STALE.min(silent_after) {
        "silent"
    } else if seen.upgrading() {
        "upgrading"
    } else if seen.below_min() || seen.failed().is_some() {
        "upgrade_required"
    } else {
        "ok"
    })
}

/// How many silence alerts are due after `age` seconds of silence: the
/// first at `after`, then at [`REPEAT_FIRST`] and every [`REPEAT_EVERY`]
/// after it (repeats at or before `after` are skipped).
pub fn silence_alerts_due(age: u64, after: u64) -> u64 {
    if age < after {
        return 0;
    }
    if age < REPEAT_FIRST {
        return 1;
    }
    let reached = (age - REPEAT_FIRST) / REPEAT_EVERY + 1;
    let skipped = if after >= REPEAT_FIRST {
        (after - REPEAT_FIRST) / REPEAT_EVERY + 1
    } else {
        0
    };
    1 + reached.saturating_sub(skipped)
}

/// Why silent node `n`, last heard at `last_report` (epoch seconds), needs
/// the owner; `None`: nothing depends on it. `others_up`: another active
/// node is still reporting.
pub fn needed(
    conn: &Connection,
    n: &Node,
    last_report: u64,
    others_up: bool,
    now_ms: i64,
) -> Result<Option<&'static str>> {
    if !others_up {
        return Ok(Some("no other node is connected"));
    }
    if n.tunnels > 0 {
        return Ok(Some("open tunnels"));
    }
    let me = node_bind::of_dispatcher(&n.name);
    let services: bool = conn.query_row(
        "SELECT EXISTS (SELECT 1 FROM services s JOIN bots b ON s.owner = 'bot:' || b.name
          WHERE s.enabled=1 AND COALESCE(s.node, b.node)=?1)",
        [&me],
        |r| r.get(0),
    )?;
    if services {
        return Ok(Some("services"));
    }
    // Its task runs stay open while it is silent; its bot runs are fenced
    // about a minute in (`lease::sweep`).
    let fenced = || {
        conn.query_row(
            "SELECT 1 FROM bots b CROSS JOIN bot_runs r ON r.bot_id=b.id AND r.ended_at >= ?2
              WHERE r.dispatcher=?1 AND r.stop_reason='fenced' LIMIT 1",
            rusqlite::params![n.name, bot::ts(last_report as i64)],
            |_| Ok(()),
        )
        .optional()
    };
    if n.live_runs > 0 || n.live_bot_runs > 0 || fenced()?.is_some() {
        return Ok(Some("live runs"));
    }
    // Ready work that may run nowhere else.
    for (owner, task) in db::ready_bot_owned(conn)? {
        if n.bots.contains(&owner) && node_bind::task_nodes(conn, task)? == [me.clone()] {
            return Ok(Some("ready tasks"));
        }
    }
    for name in bot::ready_ms(conn, now_ms)? {
        if n.bots.contains(&name) && node_bind::allowed(conn, &name)? == [me.clone()] {
            return Ok(Some("ready bot wakes"));
        }
    }
    Ok(None)
}

/// A line of [`Watch::step`]: a message to the owner, or (`tell` false) one
/// only for the server's log.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Alert {
    pub text: String,
    pub tell: bool,
}

fn tell(text: String) -> Alert {
    Alert { text, tell: true }
}

/// A silent episode: its silent gaps and the short returns between them.
#[derive(Debug)]
struct Episode {
    /// The last report before its first gap.
    start: u64,
    /// Thresholds told, and only logged ([`silence_alerts_due`]).
    told: u64,
    logged: u64,
    /// The first report since the last gap, while the node is back.
    back: Option<u64>,
    /// It has come back and gone silent again.
    flapped: bool,
}

/// What the owner has been told of a node.
#[derive(Debug, Default)]
pub struct Watch {
    silence: Option<Episode>,
    below_min_told: bool,
    /// The failed upgrade already reported.
    failed_told: Option<Upgrade>,
    /// Any alert went out since the node was last `ok` (the open silent
    /// episode's are its own until it closes).
    told: bool,
}

impl Watch {
    /// What is due at `now` (oldest event first), each once. `silent_after`
    /// is `[server] node_silent_seconds`; `needed` says whether silence
    /// matters now, asked only while a silence alert is due and none of the
    /// episode was told.
    pub fn step(
        &mut self,
        seen: &Seen,
        now: u64,
        silent_after: u64,
        needed: impl FnOnce() -> bool,
    ) -> Vec<Alert> {
        let Some(last) = seen.last_report else {
            return Vec::new();
        };
        let mut out = Vec::new();
        let after = silent_after.max(1);
        if seen.silent_for >= after {
            let ep = self.silence.get_or_insert(Episode {
                start: last,
                told: 0,
                logged: 0,
                back: None,
                flapped: false,
            });
            ep.flapped |= ep.back.take().is_some();
            let age = now.saturating_sub(ep.start).max(seen.silent_for);
            let due = silence_alerts_due(age, after);
            if due > ep.told {
                let tell = ep.told > 0 || needed();
                if tell || due > ep.logged {
                    let text = silent_text(&seen.node, seen.silent_for, ep, age);
                    out.push(Alert { text, tell });
                }
                match tell {
                    true => ep.told = due,
                    false => ep.logged = due,
                }
            }
            return out;
        }
        // Reporting: the episode closes once it has for `after` seconds.
        let stable = self.silence.as_mut().is_some_and(|ep| {
            let back = *ep.back.get_or_insert(last);
            last.saturating_sub(back) >= after
        });
        let closed = self.silence.take_if(|_| stable);
        self.told |= closed.as_ref().is_some_and(|ep| ep.told > 0);
        if seen.below_min() && !seen.self_upgrades && !seen.upgrading() {
            if !self.below_min_told {
                out.push(tell(below_min_text(seen)));
                self.below_min_told = true;
                self.told = true;
            }
        } else if !seen.below_min() {
            self.below_min_told = false;
        }
        match seen.failed() {
            Some(u) if self.failed_told.as_ref() != Some(u) => {
                out.push(tell(failed_text(&seen.node, u)));
                self.failed_told = Some(u.clone());
                self.told = true;
            }
            Some(_) => {}
            None => self.failed_told = None,
        }
        if (self.told || closed.is_some())
            && self.silence.is_none()
            && out.is_empty()
            && state(seen, silent_after) == Some("ok")
        {
            out.push(Alert {
                text: back_text(&seen.node, closed.as_ref()),
                tell: self.told,
            });
            *self = Watch::default();
        }
        out
    }
}

fn span(secs: u64) -> String {
    match secs {
        s if s < 120 => format!("{s} s"),
        s if s < 2 * 3600 => format!("{} min", s / 60),
        s if s < 2 * 86400 => format!("{} h", s / 3600),
        s => format!("{} d", s / 86400),
    }
}

/// `axe node` or `axe node <id>`: how an alert names its node.
fn who(node: &str) -> String {
    if node.is_empty() {
        "axe node".into()
    } else {
        format!("axe node {node}")
    }
}

/// `gap`: seconds since the last report; `age`: since the episode began.
fn silent_text(node: &str, gap: u64, ep: &Episode, age: u64) -> String {
    let still = if ep.told > 0 { " (still)" } else { "" };
    let flaps = match ep.flapped {
        true => format!(" (on and off for {})", span(age)),
        false => String::new(),
    };
    format!(
        "{} silent{still}: no report for {}{flaps}. No task or bot runs on it until it is back. \
         Check the node on its host (is `axe node` running? its log names the error).",
        who(node),
        span(gap)
    )
}

fn below_min_text(seen: &Seen) -> String {
    format!(
        "{} needs an upgrade: it speaks protocol {}, this server needs {} or newer, \
         and it does not upgrade itself (auto_upgrade off). It takes no new work; what it \
         runs finishes. Run `axe upgrade` on the node's host, then restart the node.",
        who(&seen.node),
        seen.protocol.unwrap_or(0),
        seen.min_protocol
    )
}

fn failed_text(node: &str, u: &Upgrade) -> String {
    let from = u.from.as_deref().unwrap_or("its build");
    let to = u.to.as_deref().unwrap_or("the server's build");
    let why = u.error.as_deref().unwrap_or("no reason given");
    format!(
        "{} self-upgrade failed ({from} -> {to}): {why}. It stays paused on {from}. \
         Upgrade it by hand (`axe upgrade` on its host), then restart the node.",
        who(node)
    )
}

fn back_text(node: &str, silence: Option<&Episode>) -> String {
    match silence {
        Some(ep) => format!(
            "{} back: reporting again after {} of silence{}.",
            who(node),
            span(ep.back.unwrap_or(ep.start).saturating_sub(ep.start)),
            if ep.flapped { ", on and off" } else { "" }
        ),
        None => format!("{} back: reporting normally again.", who(node)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// A node last heard at `last`, seen at `now`.
    fn seen(last: u64, now: u64) -> Seen {
        Seen {
            last_report: Some(last),
            silent_for: now - last,
            protocol: Some(1),
            min_protocol: 0,
            ..Seen::default()
        }
    }

    /// `s`, heard again at `last` and seen at `now`.
    fn seen_at(s: &Seen, last: u64, now: u64) -> Seen {
        Seen {
            last_report: Some(last),
            silent_for: now - last,
            ..s.clone()
        }
    }

    /// The owner's messages of one pass over a node something needs.
    fn told(w: &mut Watch, s: &Seen, now: u64) -> Vec<String> {
        texts(w.step(s, now, 600, || true))
    }

    fn texts(alerts: Vec<Alert>) -> Vec<String> {
        assert!(alerts.iter().all(|a| a.tell), "{alerts:?}");
        alerts.into_iter().map(|a| a.text).collect()
    }

    /// A node and its watch on a simulated clock: passes every 5.4 s, so
    /// both clocks' fractions of a second move from pass to pass.
    struct Sim {
        at: Instant,
        wall: Duration,
        t: Duration,
        heard: Heard,
        watch: Watch,
        /// What went out: seconds since the start, and the alert.
        out: Vec<(u64, Alert)>,
    }

    impl Sim {
        fn new() -> Sim {
            let (at, wall) = (Instant::now(), Duration::from_millis(1_800_000_000_700));
            Sim {
                at,
                wall,
                t: Duration::ZERO,
                heard: Heard::when(at, wall),
                watch: Watch::default(),
                out: Vec::new(),
            }
        }

        fn report(&mut self) {
            self.heard = Heard::when(self.at + self.t, self.wall + self.t);
        }

        /// Passes for `secs`, the node reporting before each one or not.
        fn run(&mut self, secs: u64, reports: bool, mut needed: impl FnMut() -> bool) {
            let end = self.t + Duration::from_secs(secs);
            while self.t < end {
                self.t += Duration::from_millis(5400);
                if reports {
                    self.report();
                }
                let (last, age) = self.heard.seen(self.at + self.t);
                let mut s = seen(0, 0);
                (s.last_report, s.silent_for) = (Some(last), age);
                let now = (self.wall + self.t).as_secs();
                for a in self.watch.step(&s, now, 600, &mut needed) {
                    self.out.push((self.t.as_secs(), a));
                }
            }
        }

        /// The owner's messages, by the minute they went out.
        fn told(&self) -> Vec<(u64, &str)> {
            let told = self.out.iter().filter(|(_, a)| a.tell);
            told.map(|(t, a)| (t / 60, a.text.as_str())).collect()
        }

        fn minutes(&self) -> Vec<u64> {
            self.told().iter().map(|(m, _)| *m).collect()
        }
    }

    #[test]
    fn a_long_silence_on_drifting_clocks_alerts_once_per_threshold() {
        let mut sim = Sim::new();
        sim.run(14 * 3600, false, || true);
        assert_eq!(sim.minutes(), [10, 60, 7 * 60, 13 * 60], "{:?}", sim.out);
        assert!(!sim.told()[0].1.contains("(still)"));
        assert!(sim.told()[1..].iter().all(|(_, m)| m.contains("(still)")));
    }

    #[test]
    fn a_flapping_node_is_one_episode_until_it_is_stable() {
        let mut sim = Sim::new();
        // Asleep, awake for half a minute every 15 min, for 8 h.
        for _ in 0..32 {
            sim.run(870, false, || true);
            sim.run(30, true, || true);
        }
        let told = sim.told();
        // 10 min; then 1 h and 7 h of the episode, each on the first pass
        // that finds the node silent.
        assert_eq!(sim.minutes(), [10, 70, 420], "{told:?}");
        assert!(told.iter().all(|(_, m)| m.contains(" silent")), "{told:?}");
        assert!(
            told[1]
                .1
                .contains("silent (still): no report for 10 min (on and off for 70 min)"),
            "{told:?}"
        );
        // Awake for good: one "back", after 10 min of reports, and a new
        // silence is a new episode.
        let n = sim.out.len();
        sim.run(560, true, || true);
        assert_eq!(sim.out.len(), n, "{:?}", sim.out);
        sim.run(3600, true, || true);
        assert_eq!(sim.out.len(), n + 1, "{:?}", sim.out);
        let back = &sim.out[n].1;
        assert!(back.tell, "{back:?}");
        assert!(
            back.text
                .contains("back: reporting again after 8 h of silence, on and off"),
            "{back:?}"
        );
        sim.run(660, false, || true);
        assert_eq!(sim.out.len(), n + 2, "{:?}", sim.out);
        assert!(!sim.out[n + 1].1.text.contains("(still)"));
    }

    #[test]
    fn one_report_is_no_stable_return() {
        let mut sim = Sim::new();
        sim.run(700, false, || true);
        sim.run(5, true, || true);
        sim.run(1200, false, || true);
        assert_eq!(sim.minutes(), [10], "{:?}", sim.out);
    }

    #[test]
    fn silence_nothing_needs_is_only_logged() {
        let mut sim = Sim::new();
        for _ in 0..12 {
            sim.run(1500, false, || false);
            sim.run(30, true, || false);
        }
        assert!(sim.told().is_empty(), "{:?}", sim.out);
        // Logged once per threshold, and so is its return.
        assert_eq!(sim.out.len(), 2, "{:?}", sim.out);
        sim.run(1200, true, || false);
        assert!(sim.told().is_empty(), "{:?}", sim.out);
        assert_eq!(sim.out.len(), 3, "{:?}", sim.out);
        assert!(sim.out[2].1.text.contains(" back"));
    }

    #[test]
    fn work_that_appears_during_the_silence_sends_the_alert() {
        let mut sim = Sim::new();
        sim.run(2 * 3600, false, || false);
        assert!(sim.told().is_empty(), "{:?}", sim.out);
        sim.run(7200, false, || true);
        let told = sim.told();
        assert_eq!(told.len(), 1, "{told:?}");
        assert!(told[0].1.contains("silent: no report for 2 h"), "{told:?}");
        // Told once, it goes on whether or not the work is still there.
        sim.run(4 * 3600, false, || false);
        assert_eq!(sim.minutes(), [120, 7 * 60]);
        sim.run(700, true, || false);
        assert!(sim.told()[2].1.contains(" back"), "{:?}", sim.out);
    }

    #[test]
    fn a_server_restart_mid_silence_neither_repeats_nor_restarts_the_schedule() {
        // The new process has no report, only the node's lease, whose last
        // heartbeat is a few seconds off the last report.
        let mut w = Watch::default();
        let mut sent = Vec::new();
        for now in (3 * 3600..14 * 3600).step_by(5) {
            sent.extend(told(&mut w, &seen(3, now), now).iter().map(|_| now / 60));
        }
        assert_eq!(sent, [180, 7 * 60, 13 * 60]);
        // It reports: heard by this process from now on, still one episode.
        assert!(told(&mut w, &seen(50_400, 50_401), 50_401).is_empty());
        assert!(told(&mut w, &seen(50_400, 51_010), 51_010).is_empty());
    }

    /// The owner's work as [`needed`] reads it: bot `b` lives on `mac`,
    /// bot `c` on `vm`.
    struct Db {
        conn: Connection,
        _dir: tempfile::TempDir,
    }

    const NOW: i64 = 1_800_000_000;

    impl Db {
        fn new() -> Db {
            let dir = tempfile::tempdir().unwrap();
            let mut conn = db::open(&dir.path().join("w.db")).unwrap();
            // Bots first: with no node yet none has to be named.
            for b in ["b", "c"] {
                let new = serde_json::from_value(json!({"name": b})).unwrap();
                bot::create(&mut conn, &db::Actor::new("test"), &new, NOW - 9000).unwrap();
            }
            for n in ["mac", "vm"] {
                crate::remote::register(&conn, &json!({"id": n, "generation": ""})).unwrap();
                node_bind::enroll(&conn, n).unwrap();
            }
            for (b, n) in [("b", "node:mac"), ("c", "node:vm")] {
                let tx = conn.transaction().unwrap();
                node_bind::set_allowed(&tx, b, &[n.to_string()]).unwrap();
                tx.commit().unwrap();
            }
            // A new bot's first wake.
            conn.execute("DELETE FROM bot_wakes", []).unwrap();
            Db { conn, _dir: dir }
        }

        /// Why `mac`, last heard 700 s ago, is needed.
        fn why(&self, others_up: bool) -> Option<&'static str> {
            let n = node_bind::get(&self.conn, "mac").unwrap();
            let last = (NOW - 700) as u64;
            needed(&self.conn, &n, last, others_up, NOW * 1000).unwrap()
        }

        fn task(&mut self, owner: &str) -> i64 {
            let new = db::NewTask {
                agent: None,
                title: "t",
                detail: "",
                state: "pending",
            };
            db::add_task(&mut self.conn, &db::Actor::new(owner), &new).unwrap()
        }

        fn run(&self, sql: &str) {
            self.conn.execute_batch(sql).unwrap();
        }
    }

    #[test]
    fn an_idle_second_node_is_not_needed_and_a_lone_one_is() {
        let mut d = Db::new();
        assert_eq!(d.why(true), None);
        assert_eq!(d.why(false), Some("no other node is connected"));
        // Work of a bot elsewhere is not its own.
        d.task("bot:c");
        assert_eq!(d.why(true), None);
    }

    #[test]
    fn a_node_with_a_service_or_tunnel_is_needed() {
        let mut d = Db::new();
        let new = serde_json::from_value(json!({"command": "sleep 30"})).unwrap();
        let by = db::Actor::new("bot:b");
        crate::service::put(&mut d.conn, &by, "b", "web", &new, None).unwrap();
        assert_eq!(d.why(true), Some("services"));
        d.run("UPDATE services SET enabled=0");
        assert_eq!(d.why(true), None);
        d.run(
            "INSERT INTO tunnels(id,owner,node,target,host_header,expires_at,created_by,created_at,state)
             VALUES ('t','bot:b','mac','127.0.0.1:1','target','2099-01-01T00:00:00Z','x','x','open')",
        );
        assert_eq!(d.why(true), Some("open tunnels"));
    }

    #[test]
    fn a_run_live_when_the_node_went_silent_needs_it_after_its_fence_too() {
        let d = Db::new();
        d.run(
            "INSERT INTO bot_runs(id,bot_id,agent,mode,claim,dispatcher,generation,started_at)
              SELECT 1,id,'a','fresh','c','mac','g','2027-01-15T07:40:00Z' FROM bots WHERE name='b';
             UPDATE bot_contexts SET live_run_id=1 WHERE bot_id=(SELECT id FROM bots WHERE name='b')
              AND context_key='background';",
        );
        assert_eq!(d.why(true), Some("live runs"));
        let end = |ago: i64, why: &str| {
            bot::finish(&d.conn, 1, None, why, None, None, NOW - ago).unwrap();
            d.run("DELETE FROM bot_wakes");
        };
        end(640, "fenced");
        assert_eq!(d.why(true), Some("live runs"));
        // One that ended by itself, or in an earlier gap, was not live.
        d.run("UPDATE bot_runs SET stop_reason='exit'");
        assert_eq!(d.why(true), None);
        d.run("UPDATE bot_runs SET stop_reason='fenced', ended_at='2027-01-15T07:00:00Z'");
        assert_eq!(d.why(true), None);
    }

    #[test]
    fn ready_work_that_can_run_nowhere_else_needs_the_node() {
        let mut d = Db::new();
        // `c` may run on both: only a task pinned to the silent one waits.
        let tx = d.conn.transaction().unwrap();
        let both = ["node:vm".to_string(), "node:mac".to_string()];
        node_bind::set_allowed(&tx, "c", &both).unwrap();
        tx.commit().unwrap();
        let t = d.task("bot:c");
        assert_eq!(d.why(true), None);
        d.run(&format!(
            "UPDATE tasks SET pinned_node='node:mac' WHERE id={t}"
        ));
        assert_eq!(d.why(true), Some("ready tasks"));
        d.run("UPDATE tasks SET not_before='2099-01-01T00:00:00Z'");
        assert_eq!(d.why(true), None);
        d.run("UPDATE tasks SET not_before=NULL, state='done'");
        assert_eq!(d.why(true), None);
        // A wake of a bot that lives only there.
        d.run(
            "INSERT INTO bot_wakes(bot_id,context_id,key,kind,actor,body,due_at,created_at)
              SELECT b.id,x.id,'k','wake','human','go','2027-01-15T07:50:00Z','2027-01-15T07:50:00Z'
              FROM bots b JOIN bot_contexts x ON x.bot_id=b.id
              WHERE b.name='b' AND x.context_key='background'",
        );
        assert_eq!(d.why(true), Some("ready bot wakes"));
    }

    #[test]
    fn silence_schedule_is_10_min_1_h_then_every_6_h() {
        let at = |age| silence_alerts_due(age, 600);
        assert_eq!(
            [at(599), at(600), at(3599), at(3600), at(3600 + 21599)],
            [0, 1, 1, 2, 2]
        );
        assert_eq!([at(3600 + 21600), at(3600 + 2 * 21600)], [3, 4]);
        // A threshold past the first repeat skips the repeats before it.
        assert_eq!(silence_alerts_due(7200, 7200), 1);
        assert_eq!(silence_alerts_due(3600 + 21600, 7200), 2);
    }

    #[test]
    fn one_alert_per_threshold_and_one_back() {
        let mut w = Watch::default();
        assert!(told(&mut w, &seen(1000, 1005), 1005).is_empty());
        assert_eq!(state(&seen(1000, 1005), 600), Some("ok"));
        assert_eq!(state(&seen(1000, 1061), 600), Some("silent"));
        assert!(told(&mut w, &seen(1000, 1599), 1599).is_empty());
        let m = told(&mut w, &seen(1000, 1600), 1600);
        assert_eq!(m.len(), 1);
        assert!(m[0].contains("no report for 10 min"), "{m:?}");
        // Every tick until the next threshold says nothing.
        for t in (1601..4600).step_by(7) {
            assert!(told(&mut w, &seen(1000, t), t).is_empty(), "{t}");
        }
        let m = told(&mut w, &seen(1000, 4600), 4600);
        assert!(m[0].contains("still") && m[0].contains("60 min"), "{m:?}");
        // It reports again: one "back" once it has for 10 min.
        let mut back = Vec::new();
        for t in 5000..7000 {
            back.extend(told(&mut w, &seen(t, t), t).into_iter().map(|m| (t, m)));
        }
        assert_eq!(back.len(), 1, "{back:?}");
        assert_eq!(back[0].0, 5600);
        assert!(back[0].1.starts_with("axe node back"), "{back:?}");
        assert!(back[0].1.contains("after 66 min of silence."), "{back:?}");
        // A short gap under the threshold sends nothing at all.
        assert!(told(&mut w, &seen(7000, 7500), 7500).is_empty());
        assert!(told(&mut w, &seen(7501, 7502), 7502).is_empty());
    }

    #[test]
    fn below_min_alerts_once_only_when_the_node_will_not_upgrade_itself() {
        let mut w = Watch::default();
        let mut s = seen(100, 101);
        s.min_protocol = 2;
        assert_eq!(state(&s, 600), Some("upgrade_required"));
        let m = told(&mut w, &s, 101);
        assert_eq!(m.len(), 1);
        assert!(
            m[0].contains("protocol 1") && m[0].contains("needs 2"),
            "{m:?}"
        );
        // It keeps registering (a restart loop): still one message.
        assert!(told(&mut w, &seen_at(&s, 200, 201), 201).is_empty());
        // Upgraded by hand: back.
        let mut up = seen_at(&s, 300, 301);
        up.protocol = Some(2);
        let m = told(&mut w, &up, 301);
        assert!(m.len() == 1 && m[0].starts_with("axe node back"), "{m:?}");
        // A self-upgrading node below min says nothing: it upgrades (and a
        // failure is its own alert).
        let mut w = Watch::default();
        let mut s = seen(100, 101);
        s.min_protocol = 2;
        s.self_upgrades = true;
        assert!(told(&mut w, &s, 101).is_empty());
    }

    #[test]
    fn upgrading_then_failed_then_back() {
        let mut w = Watch::default();
        let mut s = seen(100, 101);
        s.upgrade = Some(Upgrade {
            state: "upgrading".into(),
            from: Some("sha-a".into()),
            to: Some("sha-b".into()),
            error: None,
        });
        assert_eq!(state(&s, 600), Some("upgrading"));
        assert!(told(&mut w, &s, 101).is_empty());
        s.upgrade = Some(Upgrade {
            state: "failed".into(),
            error: Some("sha256 mismatch".into()),
            ..s.upgrade.clone().unwrap()
        });
        assert_eq!(state(&s, 600), Some("upgrade_required"));
        let m = told(&mut w, &s, 102);
        assert!(
            m.len() == 1 && m[0].contains("sha-a -> sha-b") && m[0].contains("sha256 mismatch"),
            "{m:?}"
        );
        assert!(told(&mut w, &s, 103).is_empty());
        // A retry that fails the same way is the same failure; a new one is told.
        s.upgrade.as_mut().unwrap().error = Some("start check failed".into());
        assert_eq!(told(&mut w, &s, 104).len(), 1);
        // Registered on the target build: the failure clears, back.
        s.upgrade = None;
        let m = told(&mut w, &s, 105);
        assert!(m.len() == 1 && m[0].starts_with("axe node back"), "{m:?}");
    }

    #[test]
    fn no_node_no_state_no_alerts() {
        let mut w = Watch::default();
        let s = Seen::default();
        assert_eq!(state(&s, 600), None);
        assert!(told(&mut w, &s, 10_000).is_empty());
    }
}
