//! Model-based test of the tunnel lifecycle, per-owner and global capacity
//! limits, expiry/extension/close transitions, bulk owner/node revocation,
//! service-held tunnel renewal/reopen, and `AllowEntry` matching against the
//! real SQLite implementation (`axe_core::tunnel`).
//!
//! `AXE_MBT_CASES` sets the number of sequences (default 300).

use std::collections::BTreeMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

use axe_core::bot;
use axe_core::db::{self, Actor};
use axe_core::tunnel::{self, AllowEntry, Caps, Held, NewTunnel};
use proptest::prelude::*;
use rusqlite::Connection;

const T0: i64 = 1_760_000_000;
const OWNERS: [&str; 4] = ["bot:alpha", "bot:beta", "task:1", "human"];
const NODES: [Option<&str>; 3] = [None, Some("node-1"), Some("node-2")];
const TARGETS: [&str; 3] = ["127.0.0.1:8080", "127.0.0.1:9090", "localhost:3000"];

#[derive(Debug, Clone)]
enum Action {
    Add {
        owner: usize,
        node: usize,
        target: usize,
        ttl: i64,
        public: bool,
    },
    Extend {
        idx: usize,
        ttl: i64,
    },
    Close {
        idx: usize,
    },
    CloseOwned {
        owner: usize,
    },
    CloseOnNode {
        node: usize,
    },
    HoldService {
        owner: usize,
        node: usize,
        port: u16,
        ttl: i64,
        public: bool,
    },
    Advance(i64),
    ExpireDue,
}

fn action() -> impl Strategy<Value = Action> {
    prop_oneof![
        4 => (0..OWNERS.len(), 0..NODES.len(), 0..TARGETS.len(), -5i64..120, any::<bool>())
            .prop_map(|(owner, node, target, ttl, public)| Action::Add { owner, node, target, ttl, public }),
        3 => (0usize..16, -5i64..120)
            .prop_map(|(idx, ttl)| Action::Extend { idx, ttl }),
        2 => (0usize..16).prop_map(|idx| Action::Close { idx }),
        1 => (0..OWNERS.len()).prop_map(|owner| Action::CloseOwned { owner }),
        1 => (1..NODES.len()).prop_map(|node| Action::CloseOnNode { node }),
        3 => (0usize..2, 0..NODES.len(), 8000u16..8004, 20i64..120, any::<bool>())
            .prop_map(|(owner, node, port, ttl, public)| Action::HoldService { owner, node, port, ttl, public }),
        3 => (1i64..80).prop_map(Action::Advance),
        2 => Just(Action::ExpireDue),
    ]
}

#[derive(Debug, Clone)]
struct ModelTunnel {
    owner: String,
    node: Option<String>,
    target: String,
    state: &'static str, // "open" | "closed" | "expired"
    expires_at: i64,
    visibility: &'static str,
}

struct Model {
    now: i64,
    caps: Caps,
    tunnels: BTreeMap<String, ModelTunnel>,
    ids: Vec<String>,
    /// Held tunnel id per bot owner index (0 or 1).
    held: BTreeMap<usize, String>,
}

impl Model {
    fn new(caps: Caps) -> Self {
        Self {
            now: T0,
            caps,
            tunnels: BTreeMap::new(),
            ids: Vec::new(),
            held: BTreeMap::new(),
        }
    }

    fn expire_in_model(&mut self) -> usize {
        let mut n = 0;
        for t in self.tunnels.values_mut() {
            if t.state == "open" && t.expires_at <= self.now {
                t.state = "expired";
                n += 1;
            }
        }
        n
    }

    fn effective_open_counts(&self, owner: &str) -> (u32, u32) {
        let mut mine = 0u32;
        let mut all = 0u32;
        for t in self.tunnels.values() {
            if t.state == "open" && t.expires_at > self.now {
                all += 1;
                if t.owner == owner {
                    mine += 1;
                }
            }
        }
        (mine, all)
    }

    fn pick_id(&self, idx: usize) -> Option<String> {
        if self.ids.is_empty() {
            None
        } else {
            Some(self.ids[idx % self.ids.len()].clone())
        }
    }
}

struct Rig {
    conn: Connection,
    model: Model,
    _dir: tempfile::TempDir,
}

fn human() -> Actor {
    Actor::new("human")
}

impl Rig {
    fn new(per_owner: u32, open: u32) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let mut conn = db::open(&dir.path().join("tunnels.db")).unwrap();
        for name in ["alpha", "beta"] {
            let nb: bot::NewBot =
                serde_json::from_value(serde_json::json!({ "name": name })).unwrap();
            bot::create(&mut conn, &human(), &nb, T0).unwrap();
        }
        // Seed an open task so `task:1` is a valid tunnel owner.
        let tid = db::add_task(
            &mut conn,
            &Actor::new("bot:alpha"),
            &db::NewTask {
                agent: None,
                title: "tunnel owner task",
                detail: "open task for tunnel MBT",
                state: "pending",
            },
        )
        .unwrap();
        assert_eq!(tid, 1);
        Self {
            conn,
            model: Model::new(Caps { per_owner, open }),
            _dir: dir,
        }
    }

    fn apply(&mut self, a: &Action) {
        match *a {
            Action::Add {
                owner,
                node,
                target,
                ttl,
                public,
            } => {
                let owner_s = OWNERS[owner];
                let vis = if public { "public" } else { "private" };
                let req = NewTunnel {
                    name: Some("mbt".into()),
                    owner: owner_s.into(),
                    target: TARGETS[target].into(),
                    host_header: None,
                    ttl_seconds: Some(ttl),
                    visibility: Some(vis.into()),
                    node: None,
                };
                let res = tunnel::add(
                    &mut self.conn,
                    &human(),
                    &req,
                    NODES[node],
                    60,
                    self.model.caps,
                    self.model.now,
                );
                if ttl <= 0 || owner_s == "human" {
                    assert!(
                        res.is_err(),
                        "invalid ttl={ttl} or owner={owner_s} must fail"
                    );
                    return;
                }
                // SUT runs expire_in before check_caps, but rolls back the tx on Err.
                let (mine, all) = self.model.effective_open_counts(owner_s);
                let over_cap = mine >= self.model.caps.per_owner || all >= self.model.caps.open;
                if over_cap {
                    assert!(
                        res.is_err(),
                        "add past caps (mine={mine}/{}, all={all}/{}) must fail",
                        self.model.caps.per_owner,
                        self.model.caps.open
                    );
                } else {
                    let t = res.unwrap_or_else(|e| panic!("valid tunnel::add failed: {e}"));
                    self.model.expire_in_model();
                    self.model.ids.push(t.id.clone());
                    self.model.tunnels.insert(
                        t.id,
                        ModelTunnel {
                            owner: owner_s.into(),
                            node: NODES[node].map(str::to_string),
                            target: tunnel::parse_target(TARGETS[target]).unwrap(),
                            state: "open",
                            expires_at: self.model.now + ttl,
                            visibility: vis,
                        },
                    );
                }
            }
            Action::Extend { idx, ttl } => {
                let Some(id) = self.model.pick_id(idx) else {
                    return;
                };
                let res = tunnel::extend(&mut self.conn, &human(), &id, ttl, self.model.now);
                if ttl <= 0 {
                    assert!(res.is_err(), "extend with non-positive ttl {ttl} must fail");
                    return;
                }
                let effectively_open = {
                    let mt = &self.model.tunnels[&id];
                    mt.state == "open" && mt.expires_at > self.model.now
                };
                if !effectively_open {
                    assert!(
                        res.is_err(),
                        "extend on non-open/expired tunnel {id} must fail"
                    );
                } else {
                    res.unwrap_or_else(|e| panic!("extend on open tunnel {id} failed: {e}"));
                    self.model.expire_in_model();
                    self.model.tunnels.get_mut(&id).unwrap().expires_at = self.model.now + ttl;
                }
            }
            Action::Close { idx } => {
                let Some(id) = self.model.pick_id(idx) else {
                    return;
                };
                let t = tunnel::close(&mut self.conn, &human(), &id, self.model.now).unwrap();
                self.model.expire_in_model();
                let mt = self.model.tunnels.get_mut(&id).unwrap();
                if mt.state == "open" {
                    mt.state = "closed";
                }
                assert_eq!(t.state, mt.state);
            }
            Action::CloseOwned { owner } => {
                let owner_s = OWNERS[owner];
                let tx = self.conn.transaction().unwrap();
                let closed = tunnel::close_owned(&tx, &human(), owner_s, "owner cleanup").unwrap();
                tx.commit().unwrap();
                let mut expected = 0;
                for t in self.model.tunnels.values_mut() {
                    if t.owner == owner_s && t.state == "open" {
                        t.state = "closed";
                        expected += 1;
                    }
                }
                assert_eq!(closed, expected, "close_owned count mismatch for {owner_s}");
            }
            Action::CloseOnNode { node } => {
                let node_s = NODES[node].unwrap();
                let tx = self.conn.transaction().unwrap();
                let closed = tunnel::close_on_node(&tx, &human(), node_s, "node removed").unwrap();
                tx.commit().unwrap();
                let mut expected = 0;
                for t in self.model.tunnels.values_mut() {
                    if t.node.as_deref() == Some(node_s) && t.state == "open" {
                        t.state = "closed";
                        expected += 1;
                    }
                }
                assert_eq!(
                    closed, expected,
                    "close_on_node count mismatch for {node_s}"
                );
            }
            Action::HoldService {
                owner,
                node,
                port,
                ttl,
                public,
            } => {
                let owner_s = OWNERS[owner];
                let vis = if public { "public" } else { "private" };
                let existing = self.model.held.get(&owner).cloned();
                let tx = self.conn.transaction().unwrap();
                let res = tunnel::hold_in(
                    &tx,
                    &human(),
                    existing.as_deref(),
                    &Held {
                        owner: owner_s,
                        name: "svc-mbt",
                        port,
                        node: NODES[node],
                        ttl,
                        caps: self.model.caps,
                        visibility: vis,
                    },
                    self.model.now,
                );
                let vis_changed = existing
                    .as_ref()
                    .is_some_and(|id| self.model.tunnels[id].visibility != vis);
                let prev_was_open = existing.as_ref().is_some_and(|id| {
                    let mt = &self.model.tunnels[id];
                    mt.state == "open" && mt.expires_at > self.model.now
                });
                // When visibility changes on an open tunnel, SUT closes the old one first
                // (freeing its slot) before checking caps for the new id.
                let needs_slot = match &existing {
                    None => true,
                    Some(_) if vis_changed => !prev_was_open,
                    Some(_) => !prev_was_open,
                };
                let (mine, all) = self.model.effective_open_counts(owner_s);
                let over_cap = needs_slot
                    && (mine >= self.model.caps.per_owner || all >= self.model.caps.open);
                if over_cap {
                    assert!(res.is_err(), "hold_in past caps must fail");
                    drop(tx);
                } else {
                    let id = res.unwrap_or_else(|e| panic!("hold_in failed: {e}"));
                    tx.commit().unwrap();
                    self.model.expire_in_model();
                    let effective_node = if let Some(prev) = &existing {
                        if vis_changed {
                            assert_ne!(
                                &id, prev,
                                "hold_in must rotate tunnel id when visibility changes"
                            );
                            if let Some(old_mt) = self.model.tunnels.get_mut(prev) {
                                if old_mt.state == "open" {
                                    old_mt.state = "closed";
                                }
                            }
                            self.model.ids.push(id.clone());
                            self.model.held.insert(owner, id.clone());
                            NODES[node].map(str::to_string)
                        } else {
                            assert_eq!(
                                &id, prev,
                                "hold_in must preserve service tunnel id when visibility is unchanged"
                            );
                            NODES[node]
                                .map(str::to_string)
                                .or_else(|| self.model.tunnels[prev].node.clone())
                        }
                    } else {
                        self.model.ids.push(id.clone());
                        self.model.held.insert(owner, id.clone());
                        NODES[node].map(str::to_string)
                    };
                    let expected_target = format!("http://127.0.0.1:{port}");
                    let expected_exp = if let Some(prev) = &existing {
                        if vis_changed || !prev_was_open {
                            self.model.now + ttl
                        } else {
                            let prev_mt = &self.model.tunnels[prev];
                            if prev_mt.target != expected_target
                                || prev_mt.expires_at.saturating_sub(self.model.now) < ttl / 2
                            {
                                self.model.now + ttl
                            } else {
                                prev_mt.expires_at
                            }
                        }
                    } else {
                        self.model.now + ttl
                    };
                    self.model.tunnels.insert(
                        id,
                        ModelTunnel {
                            owner: owner_s.into(),
                            node: effective_node,
                            target: expected_target,
                            state: "open",
                            expires_at: expected_exp,
                            visibility: vis,
                        },
                    );
                }
            }
            Action::Advance(dt) => {
                self.model.now += dt;
            }
            Action::ExpireDue => {
                let n = tunnel::expire_due(&mut self.conn, self.model.now).unwrap();
                let exp = self.model.expire_in_model();
                assert_eq!(n, exp, "expire_due count mismatch");
            }
        }
    }

    fn check(&self) {
        // Capacity invariants must hold for all currently open (non-expired) tunnels.
        let mut by_owner: BTreeMap<&str, u32> = BTreeMap::new();
        let mut total_open = 0u32;
        for (id, mt) in &self.model.tunnels {
            let sut = tunnel::get(&self.conn, id).unwrap();
            let effectively_open = mt.state == "open" && mt.expires_at > self.model.now;
            assert_eq!(
                sut.is_open(self.model.now),
                effectively_open,
                "tunnel {id} is_open({}) mismatch (sut.state={}, sut.exp={}, model.state={}, model.exp={})",
                self.model.now,
                sut.state,
                sut.expires_at,
                mt.state,
                mt.expires_at
            );
            let open_lookup = tunnel::open(&self.conn, id, self.model.now).unwrap();
            assert_eq!(
                open_lookup.is_some(),
                effectively_open,
                "tunnel::open({id}) mismatch"
            );
            assert_eq!(
                sut.visibility, mt.visibility,
                "tunnel {id} visibility mismatch"
            );
            assert_eq!(sut.node, mt.node, "tunnel {id} node binding mismatch");
            assert_eq!(sut.target, mt.target, "tunnel {id} target mismatch");
            assert_eq!(
                tunnel::epoch_of(&sut.expires_at).unwrap(),
                mt.expires_at,
                "tunnel {id} expires_at mismatch"
            );
            if effectively_open {
                total_open += 1;
                *by_owner.entry(mt.owner.as_str()).or_default() += 1;
            }
        }
        assert!(
            total_open <= self.model.caps.open,
            "global open tunnel cap violated: {total_open} > {}",
            self.model.caps.open
        );
        for (owner, cnt) in by_owner {
            assert!(
                cnt <= self.model.caps.per_owner,
                "per-owner open tunnel cap violated for {owner}: {cnt} > {}",
                self.model.caps.per_owner
            );
        }
    }
}

fn cases() -> u32 {
    std::env::var("AXE_MBT_CASES")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(300)
}

proptest! {
    #![proptest_config(ProptestConfig { cases: cases(), failure_persistence: None, ..ProptestConfig::default() })]
    #[test]
    fn tunnels_keep_caps_expiry_and_revocation_invariants(
        per_owner in 1u32..4,
        extra in 0u32..3,
        actions in proptest::collection::vec(action(), 1..45),
    ) {
        let mut rig = Rig::new(per_owner, per_owner + extra);
        rig.check();
        for a in &actions {
            rig.apply(a);
            rig.check();
        }
    }
}

/// Fault-detection & allow-list canonicalization proof:
/// verifies the oracle catches cap/state drift and `AllowEntry` canonicalizes
/// IPv4-mapped IPv6 addresses consistently.
#[test]
fn tunnel_oracle_catches_seeded_faults_and_allow_entry_canonicalizes() {
    let mut rig = Rig::new(1, 2);
    rig.apply(&Action::Add {
        owner: 0,
        node: 1,
        target: 0,
        ttl: 60,
        public: false,
    });
    rig.check();

    // Seed a fault: pretend the open tunnel is closed in the model -> oracle must panic.
    let id = rig.model.ids[0].clone();
    rig.model.tunnels.get_mut(&id).unwrap().state = "closed";
    let caught = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        rig.check();
    }));
    assert!(
        caught.is_err(),
        "oracle must catch open/closed tunnel state drift"
    );
    rig.model.tunnels.get_mut(&id).unwrap().state = "open";
    rig.check();

    // AllowEntry IPv4-mapped IPv6 canonicalization invariant.
    let entry = AllowEntry::parse("127.0.0.1/8:8080").unwrap();
    let mapped = IpAddr::V6(Ipv4Addr::new(127, 0, 0, 1).to_ipv6_mapped());
    assert!(entry.matches("localhost", mapped, 8080));
    assert!(!entry.matches("localhost", mapped, 9090));
    assert!(!entry.matches("localhost", IpAddr::V6(Ipv6Addr::LOCALHOST), 8080));
}
