//! Owner attention (`attention.rs`, the portal's Attention view): each kind
//! of owner interaction, asks by rating, the time range and buckets, the bot
//! filter, goal attention budgets, the activity heatmaps (local day and hour
//! boundaries) and `GET /api/stats/attention`.
mod common;

use axe::ask;
use axe::attention::{self, Query};
use axe::bot::{self, ts, NewBot, NewMessage};
use axe::db::{self, Actor, Changes, NewTask};
use axe::goal::{self, NewGoal};
use rusqlite::Connection;
use serde_json::json;

const DAY: i64 = 86_400;
const OWNER: i64 = 7;
const NOTE: &str = "blocked: x\nresolver: owner: approve the deploy\nresume: y";

fn human() -> Actor {
    Actor::new("human")
}

fn now() -> i64 {
    axe::remote::epoch()
}

fn setup() -> (tempfile::TempDir, Connection) {
    let dir = tempfile::tempdir().unwrap();
    let mut c = db::open(&dir.path().join("t.db")).unwrap();
    for name in ["a", "b"] {
        let b = NewBot {
            name: name.into(),
            agent: Some("fake".into()),
            identity: String::new(),
            conduct: String::new(),
            notes: String::new(),
            heartbeat: None,
            nudge_after: None,
            labels: vec!["p".into()],
        };
        bot::create(&mut c, &human(), &b, now()).unwrap();
    }
    (dir, c)
}

/// An inbound message of `kind` to bot `name` from user `from` at `at`.
fn inbound(c: &mut Connection, name: &str, mid: i64, kind: &str, from: i64, at: i64) {
    let m = NewMessage {
        direction: "in".into(),
        chat_id: 1,
        message_id: mid,
        from_id: Some(from),
        kind: kind.into(),
        text: "x".into(),
        attachments: json!([]),
        flags: json!({}),
        ..Default::default()
    };
    bot::record_message(c, &Actor::new("owner"), name, &m, at).unwrap();
}

/// An escalated task owned by `owner`.
fn escalated(c: &mut Connection, owner: Option<&str>) -> i64 {
    let t = NewTask {
        agent: None,
        title: "t",
        detail: "",
        state: "pending",
    };
    let id = common::add_task(c, &human(), &t).unwrap();
    let ch = Changes {
        owner: owner.map(Into::into),
        ..Default::default()
    };
    if owner.is_some() {
        db::set_task(c, &human(), id, &ch).unwrap();
    } else {
        // No bot's: a row from before every task had one (task 3390).
        c.execute("UPDATE tasks SET owner='human' WHERE id=?1", [id])
            .unwrap();
    }
    let ch = Changes {
        state: Some("escalated".into()),
        note: Some(NOTE.into()),
        ..Default::default()
    };
    db::set_task(c, &Actor::new("agent"), id, &ch).unwrap();
    id
}

fn query(since: i64, until: i64) -> Query<'static> {
    Query {
        since,
        until,
        step_days: Some(1),
        tz: None,
        owner: Some(OWNER),
        bot: None,
        now: now(),
        heatmap_days: None,
    }
}

fn kind(t: &attention::Tally, k: &str) -> u64 {
    t.kinds.get(k).copied().unwrap_or(0)
}

fn rating(t: &attention::Tally, r: &str) -> u64 {
    t.ratings.get(r).copied().unwrap_or(0)
}

#[test]
fn counts_each_owner_interaction_kind_and_asks_by_rating() {
    let (_d, mut c) = setup();
    let t = now();
    // Bot a: one of each message kind, two days and one day ago.
    inbound(&mut c, "a", 1, "text", OWNER, t - 2 * DAY);
    inbound(&mut c, "a", 2, "photo", OWNER, t - 2 * DAY + 60);
    inbound(&mut c, "a", 3, "voice", OWNER, t - 2 * DAY + 120);
    inbound(&mut c, "a", 4, "button", OWNER, t - DAY);
    inbound(&mut c, "a", 5, "reaction", OWNER, t - DAY);
    // Not counted: an edit of a sent message, and someone else's message.
    inbound(&mut c, "a", 6, "edit", OWNER, t - DAY);
    inbound(&mut c, "a", 7, "text", 99, t - DAY);
    // Outside the window.
    inbound(&mut c, "b", 8, "text", OWNER, t - 10 * DAY);

    // Asks: bot a's escalation, approved by a person (one approval) and
    // rated needed; bot b's, with an approval bot b recorded on the owner's
    // message before approvals became human-only (no approval counted) and
    // rated could_decide; one with no bot, unrated.
    let ta = escalated(&mut c, Some("bot:a"));
    db::approve(&mut c, &human(), ta, "abc", "main", None, None).unwrap();
    let tb = escalated(&mut c, Some("bot:b"));
    c.execute(
        "INSERT INTO events(task_id, at, actor, kind, body)
         SELECT ?1, at, 'bot:b', kind, body FROM events WHERE task_id=?2 AND kind='approval'",
        [tb, ta],
    )
    .unwrap();
    escalated(&mut c, None);
    ask::rate(&mut c, &Actor::new("owner"), &format!("t{ta}.1"), "needed").unwrap();
    ask::rate(
        &mut c,
        &Actor::new("owner"),
        &format!("t{tb}.1"),
        "could_decide",
    )
    .unwrap();

    let s = attention::stats(&c, &query(t - 3 * DAY, t + 3600)).unwrap();
    assert_eq!(s.total.interactions, 6, "{s:#?}");
    assert_eq!(kind(&s.total, "message"), 2);
    assert_eq!(kind(&s.total, "voice"), 1);
    assert_eq!(kind(&s.total, "press"), 1);
    assert_eq!(kind(&s.total, "reaction"), 1);
    assert_eq!(kind(&s.total, "approval"), 1);
    assert_eq!(s.total.asks, 3);
    assert_eq!(rating(&s.total, "needed"), 1);
    assert_eq!(rating(&s.total, "avoidable"), 1);
    assert_eq!(rating(&s.total, "unrated"), 1);
    assert_eq!(s.needed_share, Some(0.5));
    assert_eq!(s.bots["a"].interactions, 6);
    assert_eq!(s.bots["a"].asks, 1);
    assert_eq!(s.bots["b"].interactions, 0);
    assert_eq!(s.bots["b"].asks, 1);
    assert_eq!(s.bots[attention::NO_BOT].asks, 1);
    assert_eq!(s.bot_options, vec!["a", "b", attention::NO_BOT]);

    // Day buckets from `since`: two days ago, yesterday, today (with the
    // approval and the asks).
    let b = &s.series.as_ref().unwrap().buckets;
    assert_eq!(b.len(), 4);
    assert_eq!(b[0].tally.interactions, 0);
    assert_eq!(b[1].tally.interactions, 3);
    assert_eq!(b[1].bots["a"], 3);
    assert_eq!(
        kind(&b[2].tally, "press") + kind(&b[2].tally, "reaction"),
        2
    );
    assert_eq!(kind(&b[3].tally, "approval"), 1);
    assert_eq!(b[3].tally.asks, 3);
    let sum: u64 = b.iter().map(|b| b.tally.interactions).sum();
    assert_eq!(sum, s.total.interactions);

    // The window bounds every kind: since 36 h ago drops the three messages
    // of two days ago; until 12 h ago drops the approval and the asks.
    let s = attention::stats(&c, &query(t - 36 * 3600, t + 3600)).unwrap();
    assert_eq!(s.total.interactions, 3);
    let s = attention::stats(&c, &query(t - 3 * DAY, t - 12 * 3600)).unwrap();
    assert_eq!(s.total.interactions, 5);
    assert_eq!(kind(&s.total, "approval"), 0);
    assert_eq!(s.total.asks, 0);
    // A wider window takes the old message to bot b.
    let s = attention::stats(&c, &query(t - 11 * DAY, t + 3600)).unwrap();
    assert_eq!(s.bots["b"].interactions, 1);

    // Without an owner id every inbound message counts.
    let mut q = query(t - 3 * DAY, t + 3600);
    q.owner = None;
    assert_eq!(attention::stats(&c, &q).unwrap().total.interactions, 7);
    // One bot: its interactions and asks only.
    let mut q = query(t - 3 * DAY, t + 3600);
    q.bot = Some("b");
    let s = attention::stats(&c, &q).unwrap();
    assert_eq!((s.total.interactions, s.total.asks), (0, 1));
    // No step: no series.
    let mut q = query(t - 3 * DAY, t + 3600);
    q.step_days = None;
    assert!(attention::stats(&c, &q).unwrap().series.is_none());
    assert!(attention::stats(&c, &query(t, t)).is_err());
}

#[test]
fn lists_active_goals_with_an_attention_budget() {
    let (_d, mut c) = setup();
    for (name, budget) in [("g", Some(3)), ("h", None)] {
        let g = NewGoal {
            name: name.into(),
            budget_attention_week: budget,
            labels: vec!["p".into()],
            ..Default::default()
        };
        common::propose_goal(&mut c, &human(), &g, None, now()).unwrap();
        goal::change(&mut c, &human(), name, "activate", "go", None).unwrap();
    }
    let t = now();
    let s = attention::stats(&c, &query(t - DAY, t + 1)).unwrap();
    assert_eq!(s.goals.len(), 1);
    assert_eq!(
        (s.goals[0].name.as_str(), s.goals[0].spent, s.goals[0].week),
        ("g", 0, 3)
    );
}

/// A run started at `at`: of bot `bot`, or of a task owned by `owner`.
fn run(c: &mut Connection, bot: Option<&str>, owner: Option<&str>, at: i64) {
    if let Some(b) = bot {
        c.execute(
            "INSERT INTO bot_runs (bot_id, agent, mode, claim, dispatcher, generation, started_at)
             SELECT id, 'fake', 'new', 'c', 'd', 'g', ?2 FROM bots WHERE name=?1",
            rusqlite::params![b, ts(at)],
        )
        .unwrap();
        return;
    }
    let t = NewTask {
        agent: None,
        title: "t",
        detail: "",
        state: "pending",
    };
    let id = common::add_task(c, &human(), &t).unwrap();
    if owner.is_some() {
        let ch = Changes {
            owner: owner.map(Into::into),
            ..Default::default()
        };
        db::set_task(c, &human(), id, &ch).unwrap();
    } else {
        c.execute("UPDATE tasks SET owner='human' WHERE id=?1", [id])
            .unwrap();
    }
    c.execute(
        "INSERT INTO runs (task_id, agent, mode, claim, started_at, log_path)
         VALUES (?1, 'fake', 'new', 'c', ?2, '')",
        rusqlite::params![id, ts(at)],
    )
    .unwrap();
}

/// Epoch seconds of a UTC `YYYY-MM-DDTHH:MM:SSZ`.
fn at(s: &str) -> i64 {
    bot::epoch_of(s).unwrap()
}

/// The (day, hour) cells with a count, as `(date, hour, count)`.
fn cells(days: &[String], grid: &[[u64; 24]]) -> Vec<(String, usize, u64)> {
    let mut out = Vec::new();
    for (d, row) in grid.iter().enumerate() {
        for (h, n) in row.iter().enumerate() {
            if *n > 0 {
                out.push((days[d].clone(), h, *n));
            }
        }
    }
    out
}

#[test]
fn heatmap_buckets_by_local_day_and_hour() {
    let (_d, mut c) = setup();
    // 11:00 on 2026-12-08 in Taipei (UTC+8), so the 14 days start 2026-11-25.
    let now = at("2026-12-08T03:00:00Z");
    let msgs = [
        ("2026-11-24T15:59:59Z", OWNER, "text"), // Taipei 11-24 23:59: before the window
        ("2026-11-24T16:00:00Z", OWNER, "text"), // Taipei 11-25 00:00: first cell
        ("2026-12-07T15:59:59Z", OWNER, "button"), // Taipei 12-07 23:59
        ("2026-12-07T16:00:00Z", OWNER, "voice"), // Taipei 12-08 00:00
        ("2026-12-07T16:30:00Z", OWNER, "edit"), // an edit: not counted
        ("2026-12-07T16:40:00Z", 99, "text"),    // not the owner
        ("2026-12-08T02:59:59Z", OWNER, "text"), // Taipei 12-08 10:59
    ];
    for (i, (t, from, kind)) in msgs.iter().enumerate() {
        inbound(&mut c, "a", i as i64 + 1, kind, *from, at(t));
    }
    run(&mut c, Some("a"), None, at("2026-12-07T15:00:00Z")); // Taipei 12-07 23:00
    run(&mut c, None, Some("bot:b"), at("2026-12-07T16:05:00Z")); // Taipei 12-08 00:05
    run(&mut c, None, None, at("2026-12-07T16:10:00Z")); // a task no bot owns
    run(&mut c, Some("b"), None, at("2026-12-08T03:00:01Z")); // after now
    let q = |tz, bot| Query {
        tz: Some(tz),
        bot,
        now,
        heatmap_days: Some(14),
        ..query(now - 30 * DAY, now + 1)
    };
    let h = attention::stats(&c, &q(chrono_tz::Asia::Taipei, None))
        .unwrap()
        .heatmap
        .unwrap();
    assert_eq!(h.days.len(), 14);
    assert_eq!(
        (h.days[0].as_str(), h.days[13].as_str()),
        ("2026-11-25", "2026-12-08")
    );
    let cell = |d: &str, h: usize, n: u64| (d.to_string(), h, n);
    assert_eq!(
        cells(&h.days, &h.owner),
        vec![
            cell("2026-11-25", 0, 1),
            cell("2026-12-07", 23, 1),
            cell("2026-12-08", 0, 1),
            cell("2026-12-08", 10, 1),
        ]
    );
    assert_eq!(
        cells(&h.days, &h.runs),
        vec![cell("2026-12-07", 23, 1), cell("2026-12-08", 0, 2)]
    );

    // The same instants in UTC: other days and hours.
    let h = attention::stats(&c, &q(chrono_tz::UTC, None))
        .unwrap()
        .heatmap
        .unwrap();
    assert_eq!(
        (h.days[0].as_str(), h.days[13].as_str()),
        ("2026-11-25", "2026-12-08")
    );
    assert_eq!(
        cells(&h.days, &h.owner),
        vec![
            cell("2026-12-07", 15, 1),
            cell("2026-12-07", 16, 1),
            cell("2026-12-08", 2, 1),
        ]
    );
    assert_eq!(
        cells(&h.days, &h.runs),
        vec![cell("2026-12-07", 15, 1), cell("2026-12-07", 16, 2)]
    );

    // A bot filter keeps that bot's runs and the runs of tasks it owns.
    let h = attention::stats(&c, &q(chrono_tz::Asia::Taipei, Some("b")))
        .unwrap()
        .heatmap
        .unwrap();
    assert!(cells(&h.days, &h.owner).is_empty());
    assert_eq!(cells(&h.days, &h.runs), vec![cell("2026-12-08", 0, 1)]);

    // No heatmap unless asked.
    assert!(attention::stats(&c, &query(now - DAY, now))
        .unwrap()
        .heatmap
        .is_none());
}

#[test]
fn api_serves_the_aggregate_and_checks_its_parameters() {
    let dir = tempfile::tempdir().unwrap();
    let srv = common::Server::start(dir.path());
    srv.ok(&[
        "task",
        "add",
        "--owner",
        common::OWNER,
        "--project",
        "p",
        "--title",
        "t",
    ]);
    let v = srv.get(&format!(
        "/api/stats/attention?since=7d&until={}&step_days=1&tz=Asia/Taipei",
        ts(now() + 60)
    ));
    assert_eq!(v["total"]["interactions"], 0);
    assert_eq!(v["series"]["step_days"], 1);
    assert_eq!(v["series"]["buckets"].as_array().unwrap().len(), 8);
    assert!(v.get("heatmap").is_none());
    let v = srv.get("/api/stats/attention?since=7d&heatmap_days=14&tz=Asia/Taipei");
    assert_eq!(v["heatmap"]["days"].as_array().unwrap().len(), 14);
    assert_eq!(v["heatmap"]["owner"][0].as_array().unwrap().len(), 24);
    assert_eq!(v["heatmap"]["runs"].as_array().unwrap().len(), 14);
    for bad in [
        "step_days=0",
        "tz=Nowhere",
        "since=1d&until=2d",
        "heatmap_days=0",
        "heatmap_days=91",
    ] {
        let r = srv.request(&format!("/api/stats/attention?{bad}")).call();
        assert!(
            matches!(r, Err(ureq::Error::Status(400, _))),
            "{bad}: {r:?}"
        );
    }
}

/// An archived bot (task 3032) leaves Who, the per-bucket split and the
/// bot filter; the totals keep its interactions, and naming it still works.
#[test]
fn archived_bots_leave_who_and_the_filter() {
    let (_d, mut c) = setup();
    let t = now();
    inbound(&mut c, "a", 1, "text", OWNER, t - DAY);
    inbound(&mut c, "b", 2, "text", OWNER, t - DAY);
    axe::bot_archive::archive(&mut c, &human(), "b", None, None).unwrap();
    let s = attention::stats(&c, &query(t - 7 * DAY, t + 60)).unwrap();
    assert_eq!(s.total.interactions, 2);
    assert_eq!(s.bots.keys().collect::<Vec<_>>(), ["a"]);
    assert_eq!(s.bot_options, ["a"]);
    for b in &s.series.as_ref().unwrap().buckets {
        assert!(!b.bots.contains_key("b"), "{:?}", b.bots);
    }
    let q = Query {
        bot: Some("b"),
        ..query(t - 7 * DAY, t + 60)
    };
    let s = attention::stats(&c, &q).unwrap();
    assert_eq!(s.bots.keys().collect::<Vec<_>>(), ["b"]);
    axe::bot_archive::unarchive(&mut c, &human(), "b", None).unwrap();
    let s = attention::stats(&c, &query(t - 7 * DAY, t + 60)).unwrap();
    assert_eq!(s.bot_options, ["a", "b"]);
}
