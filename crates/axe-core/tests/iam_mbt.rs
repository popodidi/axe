//! Model-based test of the IAM and token state machine (store doc
//! harvis/docs/decisions/axe-chat-channel.md §12, Tier 2): random sequences
//! of mints, revokes, clock moves, runs that start and finish, login link
//! redeems, binding changes and calls run against the real SQLite
//! implementation (`iam.rs`) beside a small reference model, and every step
//! checks the invariants:
//!
//! - a revoked or expired token never authenticates, nor a finished run's;
//! - a login link authenticates nothing and redeems once, into a session
//!   with its role;
//! - `ops` (and any credential narrowed to its role) passes only
//!   `login_link.create` and `meta.read`;
//! - bots and task runs never pass `iam.admin` or the node's routes, never
//!   change a binding, and never write as `owner`, `human` or another bot;
//! - a bot reaches another bot only with an explicit `bot.reach` (or
//!   `bot.control`) binding, its own or `group:local_bots`'; it controls
//!   another bot (`bot.self` there, `bot.control`) only with `bot.control`;
//!   on its own bot it needs no binding (P2, task 3276).
//!
//! `AXE_MBT_CASES` sets the number of sequences (default 1000).
use std::collections::BTreeSet;

use axe_core::iam::{self, By, Ctx, NewToken};
use proptest::prelude::*;
use rusqlite::{params, Connection};

const PRINCIPALS: [&str; 6] = ["owner", "ops", "bot:a", "bot:b", "agent", "node:default"];
const PERMS_PROBED: [&str; 9] = [
    "meta.read",
    "login_link.create",
    "iam.admin",
    "dispatcher.claim",
    "task.rw",
    "bot.reach",
    "bot.self",
    "bot.control",
    "backup",
];
/// Who a binding may name: the two bots, task runs and every local bot.
const GRANTEES: [&str; 4] = ["bot:a", "bot:b", "agent", "group:local_bots"];
/// What a binding grants on a bot.
const BOT_GRANTS: [&str; 2] = ["bot.reach", "bot.control"];
const RESOURCES: [&str; 3] = ["*", "bot:a", "bot:b"];
const ROLES: [Option<&str>; 4] = [
    None,
    Some(iam::ROLE_OPS),
    Some(iam::ROLE_BOT),
    Some(iam::ROLE_STATS),
];

#[derive(Debug, Clone)]
enum Action {
    /// An API key (or a login link with `link`) for a principal.
    Mint {
        who: usize,
        link: bool,
        role: usize,
        ttl: Option<i64>,
    },
    Revoke(usize),
    Advance(i64),
    /// A bot run (`bot` 0 or 1) or a task run, with its run token.
    StartRun(Option<usize>),
    FinishRun(usize),
    Redeem(usize),
    /// A credential grants (or revokes) `BOT_GRANTS[perm]` on bot `to` to
    /// `GRANTEES[from]`.
    Grant {
        caller: usize,
        from: usize,
        perm: usize,
        to: usize,
        add: bool,
    },
    /// A credential calls `perm` on `resource`, writing as `actor`.
    Call {
        token: usize,
        perm: usize,
        resource: usize,
        actor: usize,
    },
}

fn action() -> impl Strategy<Value = Action> {
    prop_oneof![
        3 => (0..PRINCIPALS.len(), any::<bool>(), 0..ROLES.len(), proptest::option::of(1i64..200))
            .prop_map(|(who, link, role, ttl)| Action::Mint { who, link, role, ttl }),
        1 => (0usize..64).prop_map(Action::Revoke),
        1 => (1i64..120).prop_map(Action::Advance),
        2 => proptest::option::of(0usize..2).prop_map(Action::StartRun),
        1 => (0usize..64).prop_map(Action::FinishRun),
        1 => (0usize..64).prop_map(Action::Redeem),
        3 => (0usize..64, 0..GRANTEES.len(), 0..BOT_GRANTS.len(), 0usize..2, any::<bool>())
            .prop_map(|(caller, from, perm, to, add)| Action::Grant { caller, from, perm, to, add }),
        6 => (0usize..64, 0..PERMS_PROBED.len(), 0..RESOURCES.len(), 0usize..6)
            .prop_map(|(token, perm, resource, actor)| Action::Call { token, perm, resource, actor }),
    ]
}

/// The model's view of one minted secret.
#[derive(Debug, Clone)]
struct Tok {
    secret: String,
    principal: String,
    kind: &'static str,
    role: Option<&'static str>,
    expires: Option<i64>,
    revoked: bool,
    /// A run token's run: its table and id.
    run: Option<(bool, i64)>,
}

struct Model {
    now: i64,
    toks: Vec<Tok>,
    /// Live runs: (is task run, id).
    live: BTreeSet<(bool, i64)>,
    runs: Vec<(bool, i64)>,
    /// Bot bindings: (grantee, granted perm, to bot).
    bound: BTreeSet<(usize, usize, usize)>,
}

impl Model {
    /// Whether `principal`'s bindings give `perm` (reach 0, control 1) on
    /// bot `to`: its own or, for a bot, `group:local_bots`'. Control
    /// covers reach.
    fn has(&self, principal: &str, perm: usize, to: usize) -> bool {
        let me = GRANTEES.iter().position(|g| *g == principal);
        let group = principal.starts_with("bot:").then_some(3);
        [me, group].into_iter().flatten().any(|g| {
            self.bound.contains(&(g, 1, to)) || (perm == 0 && self.bound.contains(&(g, 0, to)))
        })
    }
}

impl Model {
    fn live(&self, t: &Tok) -> bool {
        !t.revoked
            && t.kind != iam::LOGIN_LINK
            && t.expires.is_none_or(|e| e > self.now)
            && t.run.is_none_or(|r| self.live.contains(&r))
    }
    fn pick(&self, i: usize) -> Option<usize> {
        (!self.toks.is_empty()).then(|| i % self.toks.len())
    }
}

fn setup() -> Connection {
    let conn = axe_core::db::open(std::path::Path::new(":memory:")).unwrap();
    // Two bots and a task the runs belong to.
    conn.execute_batch(
        "INSERT INTO bots(name, agent, state, created_at, updated_at, node)
          VALUES('a','x','active','2026-12-11T00:00:00Z','2026-12-11T00:00:00Z','node:default'),
                ('b','x','active','2026-12-11T00:00:00Z','2026-12-11T00:00:00Z','node:default');",
    )
    .unwrap();
    // The task its runs belong to is no bot's: a row from before every task
    // had a bot (task 3390), which no API write makes any more.
    conn.execute(
        "INSERT INTO tasks(title, detail, state, created_at, updated_at, owner, labels)
          VALUES('t','','pending','2026-12-11T00:00:00Z','2026-12-11T00:00:00Z','human','[]')",
        [],
    )
    .unwrap();
    conn
}

fn start_run(conn: &Connection, bot: Option<usize>) -> (bool, i64) {
    match bot {
        Some(b) => {
            let bot_id: i64 = conn
                .query_row("SELECT id FROM bots WHERE name=?1", [["a", "b"][b]], |r| {
                    r.get(0)
                })
                .unwrap();
            conn.execute(
                "INSERT INTO bot_runs(bot_id, agent, mode, claim, dispatcher, generation, started_at)
                 VALUES(?1,'x','fresh','c','d','g','2026-12-11T00:00:00Z')",
                [bot_id],
            )
            .unwrap();
            (false, conn.last_insert_rowid())
        }
        None => {
            conn.execute(
                "INSERT INTO runs(task_id, agent, mode, claim, started_at, log_path)
                 VALUES(1,'x','fresh','c','2026-12-11T00:00:00Z','/dev/null')",
                [],
            )
            .unwrap();
            (true, conn.last_insert_rowid())
        }
    }
}

fn run(actions: Vec<Action>) -> Result<(), TestCaseError> {
    let conn = setup();
    let mut m = Model {
        now: 1_800_000_000,
        toks: Vec::new(),
        live: BTreeSet::new(),
        runs: Vec::new(),
        bound: BTreeSet::new(),
    };
    let ops_file = "axe_o_the-boot-ops-token".to_string();
    for a in actions {
        match a {
            Action::Mint {
                who,
                link,
                role,
                ttl,
            } => {
                let principal = PRINCIPALS[who];
                // Login links are the owner's; a role narrows them.
                let (principal, kind) = if link {
                    ("owner", iam::LOGIN_LINK)
                } else {
                    (principal, iam::API_KEY)
                };
                let role = ROLES[role];
                let new = NewToken {
                    principal: principal.into(),
                    kind: kind.into(),
                    role_override: role.map(str::to_string),
                    ttl,
                    ..Default::default()
                };
                let (_, secret) = iam::mint(&conn, &new, &By::system(), m.now).unwrap();
                m.toks.push(Tok {
                    secret,
                    principal: principal.into(),
                    kind,
                    role,
                    expires: ttl.map(|t| m.now + t),
                    revoked: false,
                    run: None,
                });
            }
            Action::Revoke(i) => {
                if let Some(i) = m.pick(i) {
                    let id = conn
                        .query_row(
                            "SELECT id FROM tokens WHERE hash=?1",
                            [iam::hash(&m.toks[i].secret)],
                            |r| r.get::<_, i64>(0),
                        )
                        .unwrap();
                    iam::revoke(&conn, id, &By::system(), None, m.now).unwrap();
                    m.toks[i].revoked = true;
                }
            }
            Action::Advance(s) => m.now += s,
            Action::StartRun(bot) => {
                let r = start_run(&conn, bot);
                let task = r.0.then_some(1);
                let secret = iam::mint_run(&conn, r.1, task, m.now).unwrap();
                m.live.insert(r);
                m.runs.push(r);
                let principal = match bot {
                    Some(b) => format!("bot:{}", ["a", "b"][b]),
                    None => "agent".into(),
                };
                m.toks.push(Tok {
                    secret,
                    principal,
                    kind: iam::RUN,
                    role: None,
                    expires: Some(m.now + iam::RUN_TTL),
                    revoked: false,
                    run: Some(r),
                });
            }
            Action::FinishRun(i) => {
                if !m.runs.is_empty() {
                    let r = m.runs[i % m.runs.len()];
                    let table = if r.0 { "runs" } else { "bot_runs" };
                    conn.execute(
                        &format!("UPDATE {table} SET ended_at='2026-12-11T01:00:00Z' WHERE id=?1"),
                        [r.1],
                    )
                    .unwrap();
                    // As the node's finish does; even without it the token is dead.
                    if i % 2 == 0 {
                        iam::revoke_run(&conn, r.1, r.0, m.now).unwrap();
                    }
                    m.live.remove(&r);
                }
            }
            Action::Redeem(i) => {
                if let Some(i) = m.pick(i) {
                    let t = m.toks[i].clone();
                    let got = iam::redeem_login(&conn, &t.secret, 3600, m.now).unwrap();
                    let redeemable = t.kind == iam::LOGIN_LINK
                        && !t.revoked
                        && t.expires.is_none_or(|e| e > m.now);
                    prop_assert_eq!(got.is_some(), redeemable, "redeem {:?}", t);
                    if let Some((session, secret)) = got {
                        prop_assert_eq!(session.role_override.as_deref(), t.role);
                        m.toks[i].revoked = true;
                        m.toks.push(Tok {
                            secret,
                            principal: "owner".into(),
                            kind: iam::SESSION,
                            role: t.role,
                            expires: Some(m.now + 3600),
                            revoked: false,
                            run: None,
                        });
                    }
                }
            }
            Action::Grant {
                caller,
                from,
                perm,
                to,
                add,
            } => {
                let Some(i) = m.pick(caller) else { continue };
                let t = m.toks[i].clone();
                let Some(r) = iam::resolve(&conn, &t.secret, m.now).unwrap() else {
                    prop_assert!(!m.live(&t));
                    continue;
                };
                let from_p = GRANTEES[from];
                let to_r = format!("bot:{}", ["a", "b"][to]);
                let f = if add { iam::grant } else { iam::ungrant };
                let by = By {
                    token_id: Some(r.id),
                    actor: r.principal.clone(),
                };
                let res = f(
                    &conn,
                    &r.ctx(),
                    &by,
                    from_p,
                    false,
                    BOT_GRANTS[perm],
                    &to_r,
                    None,
                    m.now,
                );
                let admin = t.principal == "owner" && t.role.is_none();
                prop_assert_eq!(res.is_ok(), admin, "{:?} changing bindings: {:?}", t, res);
                if admin {
                    if add {
                        m.bound.insert((from, perm, to));
                    } else {
                        m.bound.remove(&(from, perm, to));
                    }
                }
            }
            Action::Call {
                token,
                perm,
                resource,
                actor,
            } => {
                let perm = PERMS_PROBED[perm];
                let resource = RESOURCES[resource];
                // The boot ops token has the ops role and nothing else.
                let ops = Ctx {
                    principal: iam::OPS.into(),
                    role_override: Some(iam::ROLE_OPS.into()),
                    task: None,
                };
                let ops_may = iam::check(&conn, &ops, perm, resource).unwrap();
                prop_assert_eq!(
                    ops_may,
                    matches!(perm, "login_link.create" | "meta.read"),
                    "ops ({}) on {}",
                    perm,
                    resource
                );
                prop_assert!(!ops_file.is_empty());
                let Some(i) = m.pick(token) else { continue };
                let t = m.toks[i].clone();
                let r = iam::resolve(&conn, &t.secret, m.now).unwrap();
                prop_assert_eq!(r.is_some(), m.live(&t), "auth of {:?} at {}", t, m.now);
                let Some(r) = r else { continue };
                prop_assert_eq!(&r.principal, &t.principal);
                let may = iam::check(&conn, &r.ctx(), perm, resource).unwrap();
                let kind = iam::kind_of(&t.principal);
                // A narrowed credential never exceeds its role (on its own
                // bot, a wake needs only `bot.self`; control covers reach).
                if let Some(role) = t.role {
                    let own = t
                        .principal
                        .starts_with("bot:")
                        .then_some(t.principal.as_str());
                    let need = iam::effective_perm(own, perm, resource);
                    let in_role = iam::role_perms(role)
                        .unwrap()
                        .iter()
                        .any(|p| *p == need || (need == "bot.reach" && *p == "bot.control"));
                    prop_assert!(!may || in_role, "{:?} passed {} beyond {}", t, perm, role);
                }
                if kind != "owner" || t.role.is_some() {
                    prop_assert!(!may || perm != "iam.admin", "{:?} passed iam.admin", t);
                }
                if kind == "ops" {
                    prop_assert!(!may || matches!(perm, "login_link.create" | "meta.read"));
                }
                if kind == "bot" {
                    prop_assert!(
                        perm != "dispatcher.claim" || !may,
                        "{:?} passed the node's route",
                        t
                    );
                    let to = match resource {
                        "bot:a" => Some(0),
                        "bot:b" => Some(1),
                        _ => None,
                    };
                    if let (Some(to), true) = (to, perm.starts_with("bot.")) {
                        // The task run's task has no owner: it is no bot's.
                        let own = t.principal == resource;
                        // What the call needs after the own-bot rule.
                        let need = match (perm, own) {
                            ("bot.reach" | "bot.self", true) => "bot.self",
                            ("bot.reach", false) => "bot.reach",
                            _ => "bot.control",
                        };
                        let role_ok = t.role.is_none_or(|r| {
                            iam::role_perms(r)
                                .unwrap()
                                .iter()
                                .any(|p| *p == need || (need == "bot.reach" && *p == "bot.control"))
                        });
                        let granted = match need {
                            "bot.self" => true,
                            "bot.reach" => m.has(&t.principal, 0, to),
                            _ => m.has(&t.principal, 1, to),
                        };
                        prop_assert_eq!(
                            may,
                            role_ok && granted,
                            "{:?} {} on {} (needs {})",
                            t,
                            perm,
                            resource,
                            need
                        );
                    }
                }
                if kind == "owner" && t.role.is_none() {
                    prop_assert!(may, "the owner was refused {}", perm);
                }
                // Writes name only the principal's own actor.
                let names = ["owner", "human", "bot:a", "bot:b", "agent", "dispatcher"];
                let a = names[actor];
                let ok = iam::actor_ok(&t.principal, Some(a));
                let expected = match kind {
                    "owner" => matches!(a, "owner" | "human"),
                    "node" => a == "dispatcher",
                    _ => a == t.principal,
                };
                prop_assert_eq!(ok, expected, "{} writing as {}", t.principal, a);
            }
        }
    }
    Ok(())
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
    fn iam_and_tokens_keep_their_invariants(actions in proptest::collection::vec(action(), 1..60)) {
        run(actions)?;
    }
}

/// The seeded bindings a fresh database starts with, as the model assumes.
#[test]
fn a_fresh_database_seeds_owner_and_ops_only() {
    let conn = setup();
    let n: i64 = conn
        .query_row("SELECT count(*) FROM iam_bindings", params![], |r| r.get(0))
        .unwrap();
    assert_eq!(n, 2);
}
