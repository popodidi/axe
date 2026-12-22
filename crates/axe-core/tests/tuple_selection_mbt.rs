//! Model-based and property tests of flat (node, runtime) tuple selection
//! (store doc harvis/docs/decisions/axe-multi-node-affinity-dispatch.md,
//! "Flat tuple rules"; `placement.rs`, `rule_migrate.rs`), per store doc
//! harvis/docs/reference/axe-mbt.md:
//!
//! - resolution against a reference model: entries in order, a bare
//!   harness or runtime expanding over the allowed nodes in their order
//!   then each node's runtime order, an explicit tuple in place, kept only
//!   on an allowed (or the pinned) node, each (node, runtime) once, the
//!   session tuple first among its entry's tuples;
//! - selection: the chosen tuple is live, every earlier one is not (a
//!   harness's runtimes on one node share the load: the least busy of them
//!   goes), so work falls over across nodes when one node's runtimes are
//!   all out;
//! - migration equivalence: a v62 database (two-stage: `--on` rules,
//!   `node=` / `node-label=` rules, each bot's primary and backup) migrated
//!   to v63 picks the same (node, runtime) for its bot as two-stage did, on
//!   random runtime health, node liveness and room.
//!
//! `AXE_MBT_CASES` sets the number of cases (default 300).
use axe_core::db::{self, Actor};
use axe_core::node_bind;
use axe_core::placement::{self, NodeView, Plan, Status, Tuple};
use axe_core::rule::Use;
use axe_core::{bot, remote};
use proptest::prelude::*;
use serde_json::{json, Value};

const NODES: [&str; 3] = ["n1", "n2", "n3"];
/// (name, harness, agent template) of every runtime a node may have.
const RUNTIMES: [(&str, &str, &str); 3] = [
    ("claude-1", "claude-code", "claude"),
    ("codex-1", "codex", "codex"),
    ("claude-2", "claude-code", "claude"),
];

fn cases() -> u32 {
    std::env::var("AXE_MBT_CASES")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(300)
}

fn node(n: usize) -> String {
    format!("node:{}", NODES[n])
}

/// One node's report: which runtimes it has, each one's health and load.
#[derive(Debug, Clone)]
struct Report {
    has: [bool; 3],
    healthy: [bool; 3],
    in_use: [u64; 3],
}

impl Report {
    fn list(&self) -> Vec<Value> {
        (0..3)
            .filter(|&i| self.has[i])
            .map(|i| {
                let (name, harness, agent) = RUNTIMES[i];
                json!({
                    "name": name, "harness": harness, "agent": agent,
                    "healthy": self.healthy[i],
                    "state": if self.healthy[i] { "ok" } else { "limited" },
                    "until": if self.healthy[i] { Value::Null } else { json!(4_000_000_000i64) },
                    "in_use": self.in_use[i],
                })
            })
            .collect()
    }
}

fn report() -> impl Strategy<Value = Report> {
    (
        proptest::array::uniform3(any::<bool>()),
        proptest::array::uniform3(any::<bool>()),
        proptest::array::uniform3(0..3u64),
    )
        .prop_map(|(has, healthy, in_use)| Report {
            has,
            healthy,
            in_use,
        })
}

/// A node as the walk sees it: (live, room).
fn liveness() -> impl Strategy<Value = (bool, bool)> {
    (prop::bool::weighted(0.8), prop::bool::weighted(0.8))
}

fn allowed() -> impl Strategy<Value = Vec<usize>> {
    Just(vec![0usize, 1, 2])
        .prop_shuffle()
        .prop_flat_map(|order| (1..=3usize).prop_map(move |k| order[..k].to_vec()))
}

/// A list entry: a harness, a runtime name, a template, or a tuple on any
/// node (allowed or not).
fn entry() -> impl Strategy<Value = String> {
    let target = prop_oneof![
        Just("claude-code"),
        Just("codex"),
        Just("claude-1"),
        Just("codex-1"),
        Just("claude-2"),
        Just("claude"),
    ];
    (proptest::option::of(0..3usize), target).prop_map(|(n, t)| match n {
        Some(n) => format!("{}/{t}", NODES[n]),
        None => t.to_string(),
    })
}

/// The reference resolution: `entries` over `nodes` (`reports` by node
/// index, `None`: unreported), each (node, runtime) once, the session
/// first. (node index, runtime, filtered).
fn model_tuples(
    entries: &[Use],
    nodes: &[usize],
    reports: &[Option<Report>; 3],
    session: Option<(usize, &str)>,
) -> Vec<(usize, Option<String>, bool)> {
    let mut out: Vec<(usize, Option<String>, bool)> = Vec::new();
    let names = |n: usize, e: &Use| -> Option<Vec<String>> {
        let r = reports[n].as_ref()?;
        let have: Vec<usize> = (0..3).filter(|&i| r.has[i]).collect();
        let t = e.harness.as_str();
        Some(match t {
            "claude-code" | "codex" => have
                .iter()
                .filter(|&&i| RUNTIMES[i].1 == t)
                .map(|&i| RUNTIMES[i].0.to_string())
                .collect(),
            "claude" => {
                // A template resolves as a pin: a healthy one first.
                let of: Vec<usize> = have
                    .iter()
                    .copied()
                    .filter(|&i| RUNTIMES[i].2 == t)
                    .collect();
                of.iter()
                    .find(|&&i| r.healthy[i])
                    .or(of.first())
                    .map(|&i| vec![RUNTIMES[i].0.to_string()])
                    .unwrap_or_default()
            }
            name => have
                .iter()
                .filter(|&&i| RUNTIMES[i].0 == name)
                .map(|&i| RUNTIMES[i].0.to_string())
                .collect(),
        })
    };
    // Each tuple's entry, for session first within its entry.
    let mut of_entry: Vec<usize> = Vec::new();
    for (k, e) in entries.iter().enumerate() {
        let on: Vec<usize> = match &e.node {
            Some(n) => {
                let i = NODES.iter().position(|x| x == n).unwrap();
                if !nodes.contains(&i) {
                    out.push((i, None, true));
                    of_entry.push(k);
                    continue;
                }
                vec![i]
            }
            None => nodes.to_vec(),
        };
        for n in on {
            match names(n, e) {
                None => {
                    out.push((n, None, false));
                    of_entry.push(k);
                }
                Some(rs) => {
                    for r in rs {
                        if !out
                            .iter()
                            .any(|(m, x, f)| *m == n && x.as_deref() == Some(&r) && !f)
                        {
                            out.push((n, Some(r), false));
                            of_entry.push(k);
                        }
                    }
                }
            }
        }
    }
    if let Some((sn, sr)) = session {
        if let Some(i) = out
            .iter()
            .position(|(n, r, f)| !f && *n == sn && r.as_deref() == Some(sr))
        {
            let at = of_entry.iter().position(|&k| k == of_entry[i]).unwrap();
            let t = out.remove(i);
            out.insert(at, t);
            let k = of_entry.remove(i);
            of_entry.insert(at, k);
        }
    }
    out
}

fn idx(t: &Tuple) -> usize {
    NODES
        .iter()
        .position(|n| node_bind::dispatcher_of(&t.node) == Some(n))
        .unwrap()
}

fn views<'a>(
    reports: &'a [Option<Report>; 3],
    live: &'a [(bool, bool); 3],
) -> impl Fn(&str) -> NodeView + 'a {
    move |n: &str| {
        let i = NODES
            .iter()
            .position(|x| node_bind::dispatcher_of(n) == Some(x))
            .unwrap();
        NodeView {
            live: live[i].0,
            room: live[i].1,
            runtimes: reports[i].as_ref().map(Report::list),
        }
    }
}

proptest! {
    #![proptest_config(ProptestConfig { cases: cases(), failure_persistence: None, ..ProptestConfig::default() })]

    /// Expansion order, the allowed-node and pinned-task filters, session
    /// first, and the walk's choice (cross-node fallover).
    #[test]
    fn tuples_resolve_in_order_and_the_first_usable_one_runs(
        allowed in allowed(),
        pin in proptest::option::of(0..3usize),
        entries in proptest::collection::vec(entry(), 1..6),
        reports in proptest::array::uniform3(proptest::option::weighted(0.9, report())),
        live in proptest::array::uniform3(liveness()),
        session in proptest::option::of((0..3usize, 0..3usize)),
    ) {
        let entries: Vec<Use> = entries.iter().map(|e| Use::rule_entry(e)).collect();
        // A started task keeps only its pinned node (OD-2); one its owner
        // no longer allows leaves it nowhere.
        let nodes: Vec<usize> = match pin {
            Some(p) if allowed.contains(&p) => vec![p],
            Some(_) => vec![],
            None => allowed.clone(),
        };
        let session = session.map(|(n, r)| (n, RUNTIMES[r].0));
        let plan = Plan {
            allowed: allowed.iter().map(|&n| node(n)).collect(),
            nodes: match (pin, nodes.is_empty()) {
                (_, false) => nodes.iter().map(|&n| node(n)).collect(),
                (_, true) => vec![node_bind::UNBOUND.to_string()],
            },
            pinned: pin.map(node),
            held: pin.is_some(),
            narrowed: pin.map(|p| format!("started task pinned to {}", NODES[p])),
            entries: entries.clone(),
            session: session.map(|(n, r)| (node(n), r.to_string())),
            ..Plan::default()
        };
        let report_of = |n: &str| -> Option<Vec<Value>> {
            let i = NODES.iter().position(|x| node_bind::dispatcher_of(n) == Some(x))?;
            reports[i].as_ref().map(Report::list)
        };
        let got = placement::tuples(&plan, &report_of);
        let want = model_tuples(&entries, &nodes, &reports, session);
        let seen: Vec<(usize, Option<String>, bool)> = got
            .iter()
            .map(|t| (idx(t), t.runtime.clone(), t.filtered.is_some()))
            .collect();
        prop_assert_eq!(&seen, &want, "entries {:?} on {:?}", entries, nodes);
        // The ceiling: no candidate tuple outside the plan's nodes.
        for t in got.iter().filter(|t| t.filtered.is_none()) {
            prop_assert!(nodes.contains(&idx(t)), "{:?} outside {:?}", t, nodes);
        }
        // The walk.
        let (status, chosen) = placement::walk(&got, &views(&reports, &live), 0);
        let first = status.iter().position(|s| *s == Status::Live);
        match (first, chosen) {
            (None, None) => {}
            (Some(f), Some(c)) => {
                prop_assert_eq!(&status[c], &Status::Live);
                prop_assert!(c >= f);
                if c != f {
                    // A harness's runtimes on one node: the least busy.
                    prop_assert_eq!(got[c].index, got[f].index);
                    prop_assert_eq!(&got[c].node, &got[f].node);
                    prop_assert!(!got[f].session && !got[f].entry.names_runtime());
                }
                for (i, s) in status.iter().enumerate().take(f) {
                    prop_assert!(*s != Status::Live, "tuple {} was live before the choice", i);
                }
            }
            other => prop_assert!(false, "first live {:?}", other),
        }
        for (t, s) in got.iter().zip(&status) {
            let i = idx(t);
            // A runtime out by its report is out, its node live or not.
            let healthy = t.runtime.as_ref().is_none_or(|r| {
                let k = RUNTIMES.iter().position(|x| x.0 == r).unwrap();
                reports[i].as_ref().is_none_or(|rep| rep.healthy[k])
            });
            let want = if t.filtered.is_some() {
                "filtered"
            } else if !healthy {
                "out"
            } else if !live[i].0 {
                "offline"
            } else if !live[i].1 {
                "full"
            } else {
                "live"
            };
            let got = serde_json::to_value(s).unwrap();
            prop_assert_eq!(got["status"].as_str(), Some(want), "{:?}", t);
        }
    }
}

/// Cross-node fallover, the gap two-stage had: every runtime on the first
/// node is out, so the walk goes on to the next node.
#[test]
fn every_runtime_out_on_one_node_falls_over_to_the_next() {
    let plan = Plan {
        allowed: vec![node(0), node(1)],
        nodes: vec![node(0), node(1)],
        entries: vec![
            "claude-code:opus".parse().unwrap(),
            "codex".parse().unwrap(),
        ],
        ..Plan::default()
    };
    let out = Report {
        has: [true, true, false],
        healthy: [false, false, false],
        in_use: [0; 3],
    };
    let ok = Report {
        healthy: [true, true, false],
        ..out.clone()
    };
    let reports = [Some(out), Some(ok), None];
    let report_of = |n: &str| {
        let i = NODES
            .iter()
            .position(|x| node_bind::dispatcher_of(n) == Some(x))?;
        reports[i].as_ref().map(Report::list)
    };
    let t = placement::tuples(&plan, &report_of);
    let labels: Vec<String> = t.iter().map(Tuple::label).collect();
    assert_eq!(
        labels,
        ["n1/claude-1", "n2/claude-1", "n1/codex-1", "n2/codex-1"]
    );
    let live = [(true, true); 3];
    let (status, chosen) = placement::walk(&t, &views(&reports, &live), 0);
    assert_eq!(chosen, Some(1), "{status:?}");
    // An explicit tuple list goes where it says, in its order.
    let plan = Plan {
        entries: vec![
            "n2/codex-1".parse().unwrap(),
            "n1/claude-1".parse().unwrap(),
        ],
        ..plan
    };
    let t = placement::tuples(&plan, &report_of);
    assert_eq!(t[0].label(), "n2/codex-1");
    assert_eq!(placement::walk(&t, &views(&reports, &live), 0).1, Some(0));
}

// --- Migration equivalence --------------------------------------------

/// A v62 bot setup: what two-stage selected on.
#[derive(Debug, Clone)]
struct Setup {
    allowed: Vec<usize>,
    primary: &'static str,
    backup: Option<&'static str>,
    /// The `bot=b` rule's entries, if any.
    base: Option<Vec<&'static str>>,
    /// An `--on` rule: (naming the bot, targets, its own entries).
    on: Option<(bool, Vec<&'static str>, Vec<&'static str>)>,
    /// A node rule: (node index or the `remote` label, entries).
    node_rule: Option<(Option<usize>, Vec<&'static str>)>,
    reports: [Report; 3],
    live: [(bool, bool); 3],
}

const LABELS: [&[&str]; 3] = [&["local"], &["remote"], &["remote", "zone=eu"]];

fn uses() -> impl Strategy<Value = Vec<&'static str>> {
    proptest::collection::vec(
        prop_oneof![
            Just("claude-code:opus"),
            Just("codex:gpt-5"),
            Just("claude-2"),
            Just("codex-1"),
        ],
        1..3,
    )
}

fn setup() -> impl Strategy<Value = Setup> {
    let target = prop_oneof![
        Just("n1"),
        Just("n2"),
        Just("n3"),
        Just("label:remote"),
        Just("any")
    ];
    (
        allowed(),
        prop_oneof![Just("claude"), Just("claude-1"), Just("codex-1")],
        proptest::option::of(prop_oneof![
            Just("claude-2"),
            Just("codex-1"),
            Just("claude-1")
        ]),
        proptest::option::of(uses()),
        proptest::option::of((
            any::<bool>(),
            proptest::collection::vec(target, 1..3),
            prop_oneof![Just(vec![]), uses()],
        )),
        proptest::option::of((proptest::option::of(0..3usize), uses())),
        proptest::array::uniform3(report()),
        proptest::array::uniform3(liveness()),
    )
        .prop_map(
            |(allowed, primary, backup, base, on, node_rule, reports, live)| Setup {
                allowed,
                primary,
                backup: backup.filter(|b| *b != primary),
                base,
                on,
                node_rule,
                reports,
                live,
            },
        )
}

/// A rule of the reference: (match, entries, `--on`, id).
struct OldRule {
    id: i64,
    bot: bool,
    node: Option<usize>,
    node_label: Option<&'static str>,
    uses: Vec<Use>,
    on: Vec<&'static str>,
}

impl Setup {
    fn rules(&self) -> Vec<OldRule> {
        let parse = |v: &[&str]| v.iter().map(|u| Use::rule_entry(u)).collect::<Vec<Use>>();
        let mut out = Vec::new();
        if let Some(b) = &self.base {
            out.push(OldRule {
                id: 1,
                bot: true,
                node: None,
                node_label: None,
                uses: parse(b),
                on: vec![],
            });
        }
        if let Some((bot, on, u)) = &self.on {
            out.push(OldRule {
                id: 2,
                bot: *bot,
                node: None,
                node_label: None,
                uses: parse(u),
                on: on.clone(),
            });
        }
        if let Some((n, u)) = &self.node_rule {
            out.push(OldRule {
                id: 3,
                bot: true,
                node: *n,
                node_label: n.is_none().then_some("remote"),
                uses: parse(u),
                on: vec![],
            });
        }
        out
    }

    fn spec(r: &OldRule) -> usize {
        usize::from(r.bot) + usize::from(r.node.is_some() || r.node_label.is_some())
    }

    /// Two-stage's choice (P2 as built, `placement.rs` / `scheduler.rs` /
    /// the node's `pick` before v63): (node, runtime), or none.
    fn two_stage(&self) -> Option<(usize, String)> {
        let rules = self.rules();
        // Stage 1.
        let on = rules
            .iter()
            .filter(|r| !r.on.is_empty() && r.node.is_none() && r.node_label.is_none())
            .max_by_key(|r| (Self::spec(r), r.id));
        let mut order: Vec<usize> = Vec::new();
        if let Some(r) = on {
            for t in &r.on {
                let ns: Vec<usize> = match *t {
                    "any" => self.allowed.clone(),
                    "label:remote" => (0..3).filter(|&n| LABELS[n].contains(&"remote")).collect(),
                    n => vec![NODES.iter().position(|x| x == &n).unwrap()],
                };
                for n in ns {
                    if self.allowed.contains(&n) && !order.contains(&n) {
                        order.push(n);
                    }
                }
            }
        }
        if order.is_empty() {
            order = self.allowed.clone();
        }
        // Stage 2's list on node n: (pins, uses).
        let stage2 = |n: usize| -> (Vec<&str>, Vec<Use>) {
            let won = rules
                .iter()
                .filter(|r| !r.uses.is_empty() && r.bot)
                .filter(|r| r.node.is_none_or(|x| x == n))
                .filter(|r| r.node_label.is_none_or(|l| LABELS[n].contains(&l)))
                .max_by_key(|r| (Self::spec(r), r.id));
            match won {
                Some(r) if r.node.is_some() || r.node_label.is_some() => (vec![], r.uses.clone()),
                Some(r) => (
                    std::iter::once(self.primary).chain(self.backup).collect(),
                    r.uses.clone(),
                ),
                None => (
                    std::iter::once(self.primary).chain(self.backup).collect(),
                    vec![],
                ),
            }
        };
        let rep = |n: usize| -> Vec<usize> { (0..3).filter(|&i| self.reports[n].has[i]).collect() };
        let ok = |n: usize, i: usize| self.reports[n].healthy[i];
        // A pin resolves like `Dispatcher::pin_runtime`.
        let pin = |n: usize, name: &str| -> Option<usize> {
            let have = rep(n);
            have.iter()
                .copied()
                .find(|&i| RUNTIMES[i].0 == name)
                .or_else(|| {
                    let of: Vec<usize> = have
                        .iter()
                        .copied()
                        .filter(|&i| RUNTIMES[i].2 == name)
                        .collect();
                    of.iter()
                        .copied()
                        .find(|&i| ok(n, i))
                        .or(of.first().copied())
                })
        };
        let serves = |u: &Use, i: usize| RUNTIMES[i].1 == u.harness || RUNTIMES[i].0 == u.harness;
        // The node's pick on n: pins, then each entry's least-used healthy.
        let pick = |n: usize| -> Option<String> {
            let (pins, uses) = stage2(n);
            for p in &pins {
                if let Some(i) = pin(n, p).filter(|&i| ok(n, i)) {
                    return Some(RUNTIMES[i].0.to_string());
                }
            }
            for u in &uses {
                if let Some(i) = rep(n)
                    .into_iter()
                    .filter(|&i| serves(u, i) && ok(n, i))
                    .min_by_key(|&i| (self.reports[n].in_use[i], RUNTIMES[i].0))
                {
                    return Some(RUNTIMES[i].0.to_string());
                }
            }
            None
        };
        let k = order.len();
        for (j, &n) in order.iter().enumerate() {
            let (live, room) = self.live[n];
            if !live || !room {
                continue;
            }
            let p = pick(n);
            if p.is_none() && j + 1 < k {
                continue;
            }
            // The last candidate holds the work on its own runtimes.
            return p.map(|r| (n, r));
        }
        None
    }

    /// The v62 database for this setup, migrated by `db::open`, and the
    /// flat choice it makes.
    fn flat(&self) -> (Option<(usize, String)>, Vec<String>) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("v62.db");
        {
            let mut conn = db::open(&path).unwrap();
            for (i, n) in NODES.iter().enumerate() {
                remote::register(&conn, &json!({"id": n, "generation": ""})).unwrap();
                conn.execute(
                    "UPDATE nodes SET labels=?1 WHERE name=?2",
                    rusqlite::params![json!(LABELS[i]).to_string(), n],
                )
                .unwrap();
            }
            let nb: bot::NewBot = serde_json::from_value(json!({"name": "b"})).unwrap();
            bot::create_on(
                &mut conn,
                &Actor::new("human"),
                &nb,
                Some(NODES[self.allowed[0]]),
                remote::epoch(),
            )
            .unwrap();
            let tx = conn.transaction().unwrap();
            let list: Vec<String> = self.allowed.iter().map(|&n| node(n)).collect();
            node_bind::set_allowed(&tx, "b", &list).unwrap();
            tx.commit().unwrap();
            // Back to v62: the two-stage columns and rows.
            conn.execute_batch(
                "ALTER TABLE rules ADD COLUMN on_nodes TEXT;
                 ALTER TABLE bots ADD COLUMN agent TEXT NOT NULL DEFAULT 'claude';
                 ALTER TABLE bots ADD COLUMN backup TEXT;
                 DELETE FROM rules;",
            )
            .unwrap();
            conn.execute(
                "UPDATE bots SET agent=?1, backup=?2 WHERE name='b'",
                rusqlite::params![self.primary, self.backup],
            )
            .unwrap();
            for r in self.rules() {
                let mut m = serde_json::Map::new();
                if r.bot {
                    m.insert("bot".into(), json!("b"));
                }
                if let Some(n) = r.node {
                    m.insert("node".into(), json!(node(n)));
                }
                if let Some(l) = r.node_label {
                    m.insert("node-label".into(), json!(l));
                }
                let on: Option<String> = (!r.on.is_empty()).then(|| {
                    let t: Vec<String> =
                        r.on.iter()
                            .map(|t| match *t {
                                "any" | "label:remote" => t.to_string(),
                                n => node(NODES.iter().position(|x| x == &n).unwrap()),
                            })
                            .collect();
                    json!(t).to_string()
                });
                conn.execute(
                    "INSERT INTO rules(id, matcher, uses, priority, created_at, owner, on_nodes)
                     VALUES (?1, ?2, ?3, 0, '2026-12-20T00:00:00Z', NULL, ?4)",
                    rusqlite::params![
                        r.id,
                        Value::Object(m).to_string(),
                        json!(r.uses).to_string(),
                        on
                    ],
                )
                .unwrap();
            }
            conn.pragma_update(None, "user_version", 62).unwrap();
        }
        let conn = db::open(&path).unwrap();
        for (t, c) in [("rules", "on_nodes"), ("bots", "agent"), ("bots", "backup")] {
            let has: bool = conn
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name=?2)",
                    [t, c],
                    |r| r.get(0),
                )
                .unwrap();
            assert!(!has, "{t}.{c} dropped");
        }
        let plan = placement::for_bot(&conn, "b", None).unwrap();
        let reports: [Option<Report>; 3] = self.reports.clone().map(Some);
        let report_of = |n: &str| {
            let i = NODES
                .iter()
                .position(|x| node_bind::dispatcher_of(n) == Some(x))?;
            reports[i].as_ref().map(Report::list)
        };
        let t = placement::tuples(&plan, &report_of);
        let (_, chosen) = placement::walk(&t, &views(&reports, &self.live), 0);
        let rules: Vec<String> = axe_core::rule::list(&conn)
            .unwrap()
            .iter()
            .map(|r| format!("{} {}", r.matcher, axe_core::rule::join_uses(&r.uses)))
            .collect();
        (
            chosen.map(|c| (idx(&t[c]), t[c].runtime.clone().unwrap())),
            rules,
        )
    }
}

proptest! {
    #![proptest_config(ProptestConfig { cases: cases() / 3 + 1, failure_persistence: None, ..ProptestConfig::default() })]

    /// Old two-stage choice == new flat choice, for a migrated bot.
    #[test]
    fn migration_keeps_every_bots_choice(s in setup()) {
        let old = s.two_stage();
        let (new, rules) = s.flat();
        prop_assert_eq!(old, new, "setup {:?}\nmigrated rules {:?}", s, rules);
    }
}

/// A task's two-stage choice under an `--on`-only rule: Stage 1 took its
/// node order (`owner=bot:x --on n1 --on n2`), Stage 2 the most specific
/// rule with entries (`label=writing` over the default). Migrated, each
/// subject's winning rule lists those entries in that node order.
#[test]
fn an_on_only_rule_keeps_the_node_order_of_every_rule_it_ordered() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("v62.db");
    {
        let conn = db::open(&path).unwrap();
        conn.execute_batch(
            "ALTER TABLE rules ADD COLUMN on_nodes TEXT;
             ALTER TABLE bots ADD COLUMN agent TEXT NOT NULL DEFAULT 'claude';
             ALTER TABLE bots ADD COLUMN backup TEXT;",
        )
        .unwrap();
        let rows = [
            (
                1,
                json!({}),
                json!([{"harness": "claude-code"}, {"harness": "codex"}]),
                None,
            ),
            (
                2,
                json!({"label": "writing"}),
                json!([{"harness": "codex"}, {"harness": "claude-code"}]),
                None,
            ),
            (
                3,
                json!({"owner": "bot:x"}),
                json!([]),
                Some(json!(["node:n1", "node:n2"])),
            ),
        ];
        for (id, m, u, on) in rows {
            conn.execute(
                "INSERT INTO rules(id, matcher, uses, priority, created_at, owner, on_nodes)
                 VALUES (?1, ?2, ?3, 0, '2026-12-20T00:00:00Z', NULL, ?4)",
                rusqlite::params![id, m.to_string(), u.to_string(), on.map(|o| o.to_string())],
            )
            .unwrap();
        }
        conn.pragma_update(None, "user_version", 62).unwrap();
    }
    let conn = db::open(&path).unwrap();
    let rules = axe_core::rule::list(&conn).unwrap();
    let pick = |owner: Option<&str>, labels: &[&str]| -> String {
        let s = axe_core::rule::Subject {
            owner: owner.map(str::to_string),
            labels: labels.iter().map(|l| l.to_string()).collect(),
            ..Default::default()
        };
        let r = axe_core::rule::select(&rules, &s).unwrap();
        axe_core::rule::join_uses(&r.uses)
    };
    assert_eq!(
        pick(Some("bot:x"), &["writing"]),
        "n1/codex,n1/claude-code,n2/codex,n2/claude-code"
    );
    assert_eq!(
        pick(Some("bot:x"), &[]),
        "n1/claude-code,n1/codex,n2/claude-code,n2/codex"
    );
    assert_eq!(pick(None, &["writing"]), "codex,claude-code");
    assert_eq!(pick(Some("bot:y"), &[]), "claude-code,codex");
}
