//! The read-only owner commands `/cost`, `/goals`, `/services`, `/routines`,
//! `/status` and `/node` (`owner_views`): the 7-day cost of one bot, its
//! goals, services, routines and schedules.
mod common;
use axe::bot::{self, ts, NewBot};
use axe::db::{self, Actor, Changes, NewTask};
use axe::owner_views::{self, COST_DAYS};
use axe::usage::{self, Parsed, Totals};
use rusqlite::{params, Connection};
use serde_json::{json, Value};

const WEB: &str = "http://axe.example/";
const DAY: i64 = 86_400;

fn human() -> Actor {
    Actor::new("human")
}

fn now() -> i64 {
    axe::remote::epoch()
}

fn new_bot(name: &str, label: &str) -> NewBot {
    NewBot {
        name: name.into(),
        agent: Some("fake".into()),
        identity: String::new(),
        conduct: String::new(),
        notes: String::new(),
        heartbeat: None,
        nudge_after: None,
        labels: vec![label.into()],
    }
}

/// Bots `a` (label `p`) and `b` (label `q`).
fn setup() -> (tempfile::TempDir, Connection) {
    let dir = tempfile::tempdir().unwrap();
    let mut c = db::open(&dir.path().join("t.db")).unwrap();
    bot::create(&mut c, &human(), &new_bot("a", "p"), now()).unwrap();
    bot::create(&mut c, &human(), &new_bot("b", "q"), now()).unwrap();
    (dir, c)
}

fn add(c: &mut Connection, label: &str, title: &str, detail: &str) -> i64 {
    let t = NewTask {
        agent: None,
        title,
        detail,
        state: "pending",
    };
    let f = db::Fields {
        labels: vec![label.into()],
        ..Default::default()
    };
    common::add_task_full(c, &human(), &t, &[], None, None, &f).unwrap()
}

fn set(c: &mut Connection, id: i64, ch: Changes) {
    db::set_task(c, &human(), id, &ch).unwrap();
}

fn known(session: String, cost: f64) -> Parsed {
    Parsed {
        unknown: None,
        session_id: Some(session),
        models: [(
            "m".to_owned(),
            Totals {
                cost,
                ..Default::default()
            },
        )]
        .into_iter()
        .collect(),
        turns: Some(1),
        context_tokens: Some(1),
        cache_start: Some("warm".into()),
        ..Default::default()
    }
}

fn bot_run(c: &Connection, id: i64, bot: i64, ended: i64, cost: Option<f64>) {
    c.execute(
        "INSERT INTO bot_runs (id, bot_id, agent, mode, session_id, claim, dispatcher, generation,
           started_at, ended_at, log_path)
         VALUES (?1, ?2, 'claude', 'resume', 'b', 'c', 'd', 'g', ?3, ?3, 'x')",
        params![id, bot, ts(ended)],
    )
    .unwrap();
    if let Some(cost) = cost {
        usage::record(c, "bot", id, &known(format!("b{id}"), cost), "test").unwrap();
    }
}

#[test]
fn cost_sums_the_bots_runs_over_the_last_seven_days() {
    let (_d, c) = setup();
    // Midday UTC, so the runs below stay on the days they are meant for.
    let now = now().div_euclid(DAY) * DAY + DAY / 2;
    let empty = owner_views::cost(&c, "a", now).unwrap();
    assert_eq!(empty, "<b>bot a cost, last 7 days: $0.00</b>");

    let today = now.div_euclid(DAY) * DAY;
    bot_run(&c, 1, 1, now - 60, Some(1.25));
    bot_run(&c, 2, 1, now - 120, None);
    bot_run(&c, 3, 1, today - DAY + 60, Some(0.5));
    // Outside the window, or another bot's: not counted.
    bot_run(&c, 4, 1, today - COST_DAYS * DAY + 60 - DAY, Some(100.0));
    bot_run(&c, 5, 2, now - 60, Some(7.0));
    // `Nov 25` for the UTC day `n` days before today.
    let day = |n: i64| {
        let d = time::OffsetDateTime::from_unix_timestamp(today - n * DAY)
            .unwrap()
            .date();
        format!(
            "{:<6}",
            format!("{} {}", &format!("{}", d.month())[..3], d.day())
        )
    };
    let out = owner_views::cost(&c, "a", now).unwrap();
    // A bar per day, newest first, scaled to the costliest day: today's
    // $1.25 fills it, yesterday's $0.50 is 4 of 10 cells, a day without
    // spend is empty.
    let mut want = "<b>bot a cost, last 7 days: $1.75</b> · 1 unknown cost".to_string();
    want.push_str(&format!("\n<code>{} ▓▓▓▓▓▓▓▓▓▓  $1.25</code>", day(0)));
    want.push_str(&format!("\n<code>{} ▓▓▓▓░░░░░░  $0.50</code>", day(1)));
    for n in 2..COST_DAYS {
        want.push_str(&format!("\n<code>{} ░░░░░░░░░░  $0.00</code>", day(n)));
    }
    assert_eq!(out, want);
    // The same figure the Cost view shows for that bot and range.
    let web = usage::cost_stats(
        &c,
        today + DAY - COST_DAYS * DAY,
        today + DAY,
        None,
        &usage::CostQuery {
            bot: Some("a"),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(web["total"]["cost"].as_f64(), Some(1.75));
    assert!(owner_views::cost(&c, "nope", now).is_err());
}

/// A run on a model with no price shows as unpriced, not $0: in the
/// headline, and as its model's amount (task 4213).
#[test]
fn cost_shows_a_model_with_no_price_as_unpriced() {
    let (_d, c) = setup();
    let now = now().div_euclid(DAY) * DAY + DAY / 2;
    bot_run(&c, 1, 1, now - 60, Some(1.0));
    bot_run(&c, 2, 1, now - 60, None);
    let spent = Totals {
        input: 100,
        output: 10,
        ..Default::default()
    };
    let mut p = known("b2".into(), 0.0);
    p.models = [("acme/new".to_owned(), spent)].into_iter().collect();
    usage::record(&c, "bot", 2, &p, "test").unwrap();
    let head = "<b>bot a cost, last 7 days: $1.00</b> · 1 unpriced";
    let out = owner_views::cost(&c, "a", now).unwrap();
    assert!(out.starts_with(&format!("{head}\n")), "{out}");
    let out = owner_views::cost(&c, "a by=model", now).unwrap();
    assert!(out.contains("<code>acme/new  unpriced</code>"), "{out}");
    assert!(out.contains("<code>m            $1.00</code>"), "{out}");
}

#[test]
fn cost_bars_align_amounts_and_stay_empty_without_spend() {
    let (_d, c) = setup();
    let now = now().div_euclid(DAY) * DAY + DAY / 2;
    let today = now.div_euclid(DAY) * DAY;
    // Only unknown usage: no day has spend to scale to, every bar is empty.
    bot_run(&c, 1, 1, now - 60, None);
    let out = owner_views::cost(&c, "a", now).unwrap();
    let bars: Vec<&str> = out.lines().filter(|l| l.starts_with("<code>")).collect();
    assert_eq!(bars.len(), COST_DAYS as usize, "{out}");
    assert!(bars[0].ends_with(" ░░░░░░░░░░  $0.00</code>"), "{out}");
    assert!(bars.iter().all(|b| !b.contains('▓')), "{out}");

    // Amounts right-aligned to the widest; the costliest day fills its bar.
    bot_run(&c, 2, 1, today - 2 * DAY + 60, Some(12.0));
    bot_run(&c, 3, 1, today - DAY + 60, Some(3.0));
    let out = owner_views::cost(&c, "a", now).unwrap();
    let bars: Vec<&str> = out.lines().filter(|l| l.starts_with("<code>")).collect();
    assert!(bars[0].ends_with(" ░░░░░░░░░░   $0.00</code>"), "{out}");
    assert!(bars[1].ends_with(" ▓▓▓░░░░░░░   $3.00</code>"), "{out}");
    assert!(bars[2].ends_with(" ▓▓▓▓▓▓▓▓▓▓  $12.00</code>"), "{out}");
    assert!(
        out.starts_with("<b>bot a cost, last 7 days: $15.00</b> · 1 unknown cost\n"),
        "{out}"
    );
}

/// 2026-01-05 00:00:00 UTC (a Monday).
const MON: i64 = 1_767_571_200;

#[test]
fn goals_lists_the_bots_open_goals_with_budget_bars() {
    let (_d, mut c) = setup();
    assert_eq!(
        owner_views::goals(&c, "a", Some(WEB)).unwrap(),
        format!(
            "{}\n<a href=\"http://axe.example/goals\">Open goals</a>",
            owner_views::EMPTY_GOALS
        )
    );
    assert_eq!(
        owner_views::goals(&c, "a", None).unwrap(),
        owner_views::EMPTY_GOALS
    );
    let g = |name: &str, cost: Option<f64>| axe::goal::NewGoal {
        name: name.into(),
        intent: "Grow <signups>. More text.".into(),
        budget_cost_week: cost,
        budget_attention_week: Some(5),
        labels: vec!["p".into()],
        ..Default::default()
    };
    let me = Actor::new("bot:a");
    common::propose_goal(&mut c, &me, &g("grow", Some(50.0)), None, now()).unwrap();
    common::propose_goal(&mut c, &me, &g("done-one", None), None, now()).unwrap();
    axe::goal::change(&mut c, &human(), "done-one", "drop", "no", None).unwrap();
    // Another bot's goal is not listed.
    common::propose_goal(
        &mut c,
        &Actor::new("bot:b"),
        &g("theirs", None),
        None,
        now(),
    )
    .unwrap();
    axe::goal::record(
        &mut c,
        &me,
        "grow",
        "observation",
        None,
        "at risk: signups flat",
    )
    .unwrap();

    let out = owner_views::goals(&c, "a", Some(WEB)).unwrap();
    assert!(
        out.starts_with("<b>bot a: 1 goal</b>\n\n<b>grow</b> · <i>at risk</i>"),
        "{out}"
    );
    assert!(out.contains("\nsignups flat\n"), "{out}");
    assert!(
        out.contains("\n<code>Cost ░░░░░░   0% $0.00/50</code>"),
        "{out}"
    );
    assert!(out.contains("\n<code>Attn ░░░░░░   0% 0/5</code>"), "{out}");
    assert!(
        out.contains("<a href=\"http://axe.example/goals/grow\">Open goal</a>"),
        "{out}"
    );
    assert!(
        out.ends_with("\n\n<a href=\"http://axe.example/goals\">Open goals</a>"),
        "{out}"
    );
    assert!(
        !out.contains("theirs") && !out.contains("done-one"),
        "{out}"
    );
    assert!(owner_views::goals(&c, "nope", None).is_err());
}

fn service(c: &mut Connection, bot: &str, name: &str, schedule: Option<&str>, status: &str) {
    let new = axe::service::NewService {
        command: "true".into(),
        cwd: None,
        env: Default::default(),
        restart: if schedule.is_some() {
            "never"
        } else {
            "always"
        }
        .into(),
        schedule: schedule.map(|cron| axe::service::Schedule {
            cron: cron.into(),
            timezone: "Asia/Taipei".into(),
            timeout_seconds: 60,
            catch_up: true,
        }),
        tunnel: None,
        api_token: false,
        tunnel_public: false,
    };
    axe::service::put(c, &human(), bot, name, &new, None).unwrap();
    c.execute(
        "UPDATE services SET status=?1 WHERE name=?2",
        params![status, name],
    )
    .unwrap();
}

#[test]
fn services_lists_state_policy_and_last_exit() {
    let (_d, mut c) = setup();
    let now = MON;
    assert_eq!(
        owner_views::services(&c, "a", Some(WEB), now).unwrap(),
        format!(
            "{}\n<a href=\"http://axe.example/services?q=a\">Open services</a>",
            owner_views::EMPTY_SERVICES
        )
    );
    service(
        &mut c,
        "a",
        "feed",
        None,
        &format!(
            r#"{{"state":"running","started_at":"{}","restarts":2,"failures":0,"last_exit":"exit 1"}}"#,
            ts(now - 7200)
        ),
    );
    service(
        &mut c,
        "a",
        "sync",
        Some("0 9 * * *"),
        &format!(
            r#"{{"state":"scheduled","started_at":"{}","restarts":0,"failures":0,"last_exit":"exit 0","next_run_at":"{}"}}"#,
            ts(now - 3600),
            ts(now + 1800)
        ),
    );
    service(&mut c, "b", "other", None, "{}");
    let out = owner_views::services(&c, "a", Some(WEB), now).unwrap();
    assert_eq!(
        out,
        "<b>bot a: 2 services</b>\n\
         • <b>feed</b> · running · restart always · up 2h · last exit 1\n\
         • <b>sync</b> · scheduled · daily 09:00 · last run 1h ago: exit 0 · next in 30m\n\
         <a href=\"http://axe.example/services?q=a\">Open services</a>"
    );
    // Declared, never reported, no public URL.
    let out = owner_views::services(&c, "b", None, now).unwrap();
    assert_eq!(
        out,
        "<b>bot b: 1 service</b>\n• <b>other</b> · pending · restart always · no exit yet"
    );
}

fn routine(c: &mut Connection, name: &str, owner: &str, now: i64) -> i64 {
    let t: axe::routine::Template = serde_json::from_value(serde_json::json!({
        "name": name, "labels": ["p"], "cron": "0 9 * * *", "timezone": "Asia/Taipei",
        "title": "t", "detail": "d", "owner": owner,
    }))
    .unwrap();
    common::save_routine(c, &human(), None, &t, now).unwrap()
}

#[test]
fn routines_lists_the_bots_routines_with_next_fire() {
    let (_d, mut c) = setup();
    let now = MON; // 08:00 in Taipei
    assert_eq!(
        owner_views::routines(&c, "a", None, now).unwrap(),
        owner_views::EMPTY_ROUTINES
    );
    routine(&mut c, "morning", "bot:a", now);
    let paused = routine(&mut c, "digest", "bot:a", now);
    axe::routine::change(&mut c, &human(), paused, "pause", now).unwrap();
    let gone = routine(&mut c, "old", "bot:a", now);
    axe::routine::change(&mut c, &human(), gone, "archive", now).unwrap();
    routine(&mut c, "theirs", "bot:b", now);
    let out = owner_views::routines(&c, "a", Some(WEB), now).unwrap();
    assert_eq!(
        out,
        "<b>bot a: 2 routines</b>\n\
         • <b>digest</b> · daily 09:00 · <i>paused</i>\n\
         • <b>morning</b> · daily 09:00 · next in 1h\n\
         <a href=\"http://axe.example/routines\">Open routines</a>"
    );
}

#[test]
fn empty_states_say_what_the_primitive_is_without_commands() {
    for (text, word) in [
        (owner_views::EMPTY_GOALS, "No open goals."),
        (owner_views::EMPTY_SERVICES, "No services."),
        (owner_views::EMPTY_ROUTINES, "No routines."),
    ] {
        assert!(text.starts_with(&format!("<b>{word}</b> ")), "{text}");
        assert!(!text.contains('\n'), "one line: {text}");
        for cmd in ["axe ", "<code>", " /", "--"] {
            assert!(!text.contains(cmd), "no command ({cmd}): {text}");
        }
    }
    assert!(owner_views::EMPTY_SERVICES.contains("restarts it if it stops"));
    assert!(owner_views::EMPTY_ROUTINES.contains("on a schedule"));
    assert!(owner_views::EMPTY_GOALS.contains("budget"));
}

#[test]
fn cron_in_words_for_common_patterns_else_raw() {
    let w = |c: &str| owner_views::cron_words(c);
    for (cron, words) in [
        ("0 9 * * *", "daily 09:00"),
        ("30 2 * * *", "daily 02:30"),
        ("0 9 * * 1-5", "weekdays 09:00"),
        ("0 9 * * MON-FRI", "weekdays 09:00"),
        ("0 10 * * 6,0", "weekends 10:00"),
        ("0 10 * * 1,4", "Mon, Thu 10:00"),
        ("0 10 * * thu,mon", "Mon, Thu 10:00"),
        ("0 8 * * 7", "Sun 08:00"),
        ("0 8 * * 0-6", "daily 08:00"),
        ("0 9,17 * * *", "daily 09:00, 17:00"),
        ("0 */6 * * *", "every 6h"),
        ("15 */2 * * *", "every 2h at :15"),
        ("0 * * * *", "hourly"),
        ("5 * * * *", "hourly at :05"),
        ("*/15 * * * *", "every 15m"),
        ("0 9 1 * *", "monthly on day 1 09:00"),
    ] {
        assert_eq!(w(cron).as_deref(), Some(words), "{cron}");
    }
    for raw in [
        "0 9 * 1 *",
        "0 9 1 * 1",
        "0 9-17 * * *",
        "0 0 9 * * *",
        "@daily",
        "0 25 * * *",
        "x y z w v",
    ] {
        assert_eq!(w(raw), None, "{raw}");
    }
    // The owner's zone is implied; another zone is named; raw cron in <code>.
    assert_eq!(
        owner_views::schedule_words("0 9 * * *", "Asia/Taipei"),
        "daily 09:00"
    );
    assert_eq!(
        owner_views::schedule_words("30 2 * * *", "UTC"),
        "daily 02:30 UTC"
    );
    assert_eq!(
        owner_views::schedule_words("0 9-17 * * *", "Asia/Taipei"),
        "<code>0 9-17 * * *</code>"
    );
}

#[test]
fn relative_times_and_short_clock() {
    let tz = owner_views::OWNER_TZ;
    // MON is 08:00 in Taipei.
    assert_eq!(owner_views::relative(MON + 35 * 60, MON), "in 35m");
    assert_eq!(owner_views::relative(MON - 2 * 3600, MON), "2h ago");
    assert_eq!(owner_views::relative(MON + 3 * DAY, MON), "in 3d");
    assert_eq!(owner_views::clock(MON + 3600, tz, MON), "09:00");
    assert_eq!(owner_views::clock(MON + DAY, tz, MON), "Tue 08:00");
    assert_eq!(owner_views::clock(MON - 9 * 3600, tz, MON), "Sun 23:00");
    assert_eq!(owner_views::clock(MON + 10 * DAY, tz, MON), "Jan 15 08:00");
}

#[test]
fn status_is_a_headline_wakes_and_sorted_schedules() {
    let (_d, mut c) = setup();
    let now = MON; // 08:00 in Taipei
                   // Not the creation wake (at the real time).
    c.execute("DELETE FROM bot_wakes", []).unwrap();
    let out = owner_views::status(&c, "a", now, &Value::Null).unwrap();
    assert_eq!(
        out,
        "<b>a · active</b> · idle\nNo wakes queued · no runs yet"
    );
    let new = |name: &str, cron: &str, tz: &str| axe::schedule::NewSchedule {
        name: name.into(),
        cron: cron.into(),
        timezone: tz.into(),
        objective: "look".into(),
        uses: None,
    };
    for (name, cron, tz) in [
        ("review", "0 10 * * 1,4", "Asia/Taipei"),
        ("health", "0 */6 * * *", "Asia/Taipei"),
        ("nightly", "30 2 * * *", "UTC"),
        ("odd", "0 9-17 * * *", "Asia/Taipei"),
    ] {
        axe::schedule::add(&mut c, &human(), "a", &new(name, cron, tz), "w", now).unwrap();
    }
    axe::schedule::change(&mut c, &human(), "a", "nightly", "pause", "w", now).unwrap();
    // Two queued wakes, the earliest at 08:35; the last run ended 07:05.
    bot::add_wake(&mut c, &human(), "a", now + 35 * 60, "x", None, now).unwrap();
    bot::add_wake(&mut c, &human(), "a", now + 3600, "y", None, now).unwrap();
    bot_run(&c, 1, 1, now - 3600, None);
    c.execute(
        "UPDATE bot_runs SET ended_at=?1",
        params![ts(now - 55 * 60)],
    )
    .unwrap();
    let out = owner_views::status(&c, "a", now, &Value::Null).unwrap();
    assert_eq!(
        out,
        "<b>a · active</b> · idle\n\
         Next wake 08:35 (in 35m) · 2 queued · last run 07:05 (55m ago)\n\
         \n\
         <b>Schedules</b>\n\
         • odd · <code>0 9-17 * * *</code> · next in 1h\n\
         • review · Mon, Thu 10:00 · next in 2h\n\
         • health · every 6h · next in 4h\n\
         • nightly · daily 02:30 UTC · <i>paused</i>"
    );
    assert!(
        !out.contains("Z ") && !out.contains("T0"),
        "no RFC3339: {out}"
    );
    assert!(owner_views::status(&c, "b", now, &Value::Null)
        .unwrap()
        .find("Schedules")
        .is_none());
}

#[test]
fn status_shows_the_live_run_and_attention() {
    let (_d, c) = setup();
    let now = MON;
    c.execute("DELETE FROM bot_wakes", []).unwrap();
    c.execute(
        "INSERT INTO bot_runs (id, bot_id, agent, mode, session_id, claim, dispatcher, generation,
           started_at, log_path, current_activity)
         VALUES (1, 1, 'claude', 'resume', 'b', 'c', 'd', 'g', ?1, 'x', 'reading <PR> 12')",
        params![ts(now - 4 * 60)],
    )
    .unwrap();
    let out = owner_views::status(&c, "a", now, &Value::Null).unwrap();
    assert!(
        out.starts_with("<b>a · active</b> · running: reading &lt;PR&gt; 12, 4m\n"),
        "{out}"
    );
    c.execute("UPDATE bot_runs SET ended_at=?1", params![ts(now - 60)])
        .unwrap();
    c.execute(
        "UPDATE bots SET state='paused', failures=?1 WHERE name='a'",
        params![bot::FAILURES_PAUSE],
    )
    .unwrap();
    let out = owner_views::status(&c, "a", now, &Value::Null).unwrap();
    assert_eq!(
        out,
        format!(
            "<b>a · paused</b> · idle\n\
             Needs attention: {} failed runs in a row\n\
             No wakes queued · last run 07:59 (1m ago)",
            bot::FAILURES_PAUSE
        )
    );
}

/// A wake the bot's limited primary runtime holds reads "held until"
/// the limit's end, not "due now" (task 3126); a healthy backup or a
/// lapsed limit leaves it due.
#[test]
fn status_shows_a_wake_held_by_a_limited_runtime() {
    let (_d, mut c) = setup();
    let now = MON; // 08:00 in Taipei
    c.execute("DELETE FROM bot_wakes", []).unwrap();
    // Due an hour ago, while the primary is limited for two days.
    bot::add_wake(&mut c, &human(), "a", now - 3600, "x", None, now - 7200).unwrap();
    let rt = |name: &str, state: &str, until: Option<i64>, healthy: bool| {
        json!({"name": name, "agent": name, "state": state, "until": until,
               "healthy": healthy, "out_of_credit": false})
    };
    let view = |l: Vec<Value>| json!({"runtimes": l});
    let wakes = |c: &Connection, v: &Value| {
        let out = owner_views::status(c, "a", now, v).unwrap();
        out.lines().nth(1).unwrap().to_string()
    };
    let limited = view(vec![rt(
        "fake",
        "limited",
        Some(now + 2 * DAY + 3600),
        false,
    )]);
    assert_eq!(
        wakes(&c, &limited),
        "Wake held until Wed 09:00 (in 2d) (runtime limited) · no runs yet"
    );
    // Out of credit: limited with no end.
    let mut credit = rt("fake", "limited", None, false);
    credit["out_of_credit"] = json!(true);
    assert_eq!(
        wakes(&c, &view(vec![credit])),
        "Wake held (runtime out of credit) · no runs yet"
    );
    // No runtime view (outside a server), a working runtime, or a limit
    // already past: due now, as before.
    assert_eq!(wakes(&c, &Value::Null), "Wake due now · no runs yet");
    assert_eq!(
        wakes(&c, &view(vec![rt("fake", "ok", None, true)])),
        "Wake due now · no runs yet"
    );
    assert_eq!(
        wakes(
            &c,
            &view(vec![rt("fake", "limited", Some(now - 60), false)])
        ),
        "Wake due now · no runs yet"
    );
    // A healthy backup takes the run.
    axe::rule::put_bot_target(&c, &human(), "a", "spare", axe::rule::Put::Backup, "t").unwrap();
    let both = view(vec![
        rt("fake", "limited", Some(now + 2 * DAY), false),
        rt("spare", "ok", None, true),
    ]);
    assert_eq!(wakes(&c, &both), "Wake due now · no runs yet");
    // A wake due after the limit ends is not held.
    axe::rule::drop_bot_target(&c, &human(), "a", "spare", "t").unwrap();
    c.execute("DELETE FROM bot_wakes", []).unwrap();
    bot::add_wake(&mut c, &human(), "a", now + 3 * DAY, "y", None, now).unwrap();
    assert_eq!(
        wakes(&c, &limited),
        "Next wake Thu 08:00 (in 3d) · no runs yet"
    );
}

/// `/node` with no sample says so; an old sample is marked stale, with
/// unknown readings as empty bars and differing versions each named.
#[test]
fn node_view_without_a_fresh_sample() {
    let (_d, c) = setup();
    let server = axe::version::version().version;
    let empty = owner_views::node(&c, "a", "", Some(WEB), now())
        .unwrap()
        .text;
    assert_eq!(
        empty,
        format!(
            "<b>Node · no samples yet</b>\nThe node reports every <code>[node_metrics] sample_seconds</code>.\n\
             Server <code>{server}</code> · node <code>?</code> · CLI <code>?</code>\n\
             <a href=\"http://axe.example/stats/node\">Open node</a>"
        )
    );
    enroll(&c, "n1");
    let s = axe::node_metrics::Sample {
        cpu_percent: Some(5.0),
        node_version: Some("0.5.4 (5437bf3602b8)".into()),
        cli_version: Some("0.5.3 (7467135d8cb8)".into()),
        runs: axe::node_metrics::Runs {
            bot: [("a".to_string(), 1)].into(),
            ..Default::default()
        },
        ..Default::default()
    };
    let at = now() - 3 * 3600;
    axe::node_metrics::record(&c, "n1", at, s, &Default::default()).unwrap();
    let stale = owner_views::node(&c, "a", "", None, now()).unwrap().text;
    assert_eq!(
        stale,
        format!(
            "<b>Node n1 · stale, last sample 3h ago</b>\n\
             <code>CPU  ▓░░░░░░░░░   5%</code>\n\
             <code>Mem  ░░░░░░░░░░    ?</code>\n\
             <code>Disk ░░░░░░░░░░    ?</code>\n\
             Bots <code>1</code>\n\
             Server <code>{server}</code> · node <code>0.5.4 (5437bf3602b8)</code> · \
             CLI <code>0.5.3 (7467135d8cb8)</code>"
        )
    );
}

/// A fresh idle sample: the age in the headline, three aligned bars with
/// used of total, and one version when server, node and CLI agree.
#[test]
fn node_view_idle_with_one_version() {
    let (_d, c) = setup();
    let server = axe::version::version().version;
    let gib: u64 = 1 << 30;
    let s = axe::node_metrics::Sample {
        cpu_percent: Some(2.4),
        load1: Some(0.2),
        load5: Some(0.3),
        load15: Some(0.4),
        mem_used_bytes: Some(gib),
        mem_total_bytes: Some(20 * gib),
        disk_free_bytes: Some(32 * gib),
        disk_total_bytes: Some(144 * gib),
        node_version: Some(server.clone()),
        cli_version: Some(server.clone()),
        ..Default::default()
    };
    enroll(&c, "n1");
    axe::node_metrics::record(&c, "n1", now() - 12, s, &Default::default()).unwrap();
    let out = owner_views::node(&c, "a", "", Some(WEB), now())
        .unwrap()
        .text;
    let head = out.lines().next().unwrap();
    assert!(head.starts_with("<b>Node n1 · idle</b> · 1"), "{out}");
    assert!(head.ends_with("s ago"), "{out}");
    let rest: Vec<&str> = out.lines().skip(1).collect();
    assert_eq!(
        rest,
        [
            "<code>CPU  ░░░░░░░░░░   2%  load 0.20</code>",
            "<code>Mem  ▓░░░░░░░░░   5%  1.0/20.0 GiB</code>",
            "<code>Disk ▓▓▓▓▓▓▓▓░░  78%  112.0/144.0 GiB</code>",
            &format!("Version <code>{server}</code>"),
            "<a href=\"http://axe.example/stats/node?node=n1\">Open node</a>",
        ]
    );
}

/// Adds node `id`, never connected.
fn enroll(c: &Connection, id: &str) {
    c.execute(
        "INSERT INTO nodes(name, state, created_at) VALUES(?1, 'active', ?2)",
        params![id, ts(now())],
    )
    .unwrap();
}

/// A sample of node `id` with `runs` bot runs, `ago` seconds old.
fn sample(c: &Connection, id: &str, runs: u32, ago: i64) {
    let s = axe::node_metrics::Sample {
        node_version: Some(format!("1.0 ({id})")),
        runs: axe::node_metrics::Runs {
            bot: [("a".to_string(), runs)].into(),
            ..Default::default()
        },
        ..Default::default()
    };
    axe::node_metrics::record(c, id, now() - ago, s, &Default::default()).unwrap();
}

fn head(v: &owner_views::NodeView) -> &str {
    v.text.lines().next().unwrap()
}

/// `/node` shows one node's own sample, with a button per registered node
/// when there are several: offline ones and ones without samples too.
#[test]
fn node_view_switches_between_the_registered_nodes() {
    let (_d, c) = setup();
    let node = |arg: &str| owner_views::node(&c, "a", arg, None, now()).unwrap();
    let pairs = |v: &[(&str, &str)]| -> Vec<(String, String)> {
        v.iter()
            .map(|(l, k)| (l.to_string(), k.to_string()))
            .collect()
    };
    enroll(&c, "one");
    sample(&c, "one", 1, 40);
    let v = node("");
    assert!(
        head(&v).starts_with("<b>Node one · 1 running</b> · "),
        "{}",
        v.text
    );
    assert!(v.buttons.is_empty() && !v.gone);

    enroll(&c, "off");
    sample(&c, "off", 7, 3 * 3600);
    enroll(&c, "two");
    sample(&c, "two", 2, 5);
    enroll(&c, "new");
    // Bot a lives on no node yet: the newest sample.
    let v = node("");
    assert!(
        head(&v).starts_with("<b>Node two · 2 running</b> · "),
        "{}",
        v.text
    );
    assert!(v.text.contains("1.0 (two)"), "{}", v.text);
    assert_eq!(
        v.buttons,
        pairs(&[
            ("new", "new"),
            ("off", "off"),
            ("one", "one"),
            ("• two", "two")
        ])
    );
    // Each node's own sample.
    let v = node("one");
    assert!(
        head(&v).starts_with("<b>Node one · 1 running</b> · "),
        "{}",
        v.text
    );
    assert!(v.text.contains("1.0 (one)"), "{}", v.text);
    assert_eq!(v.buttons[2].0, "• one");
    assert_eq!(v.buttons[3].0, "two");
    assert_eq!(
        head(&node("off")),
        "<b>Node off · stale, last sample 3h ago</b>"
    );
    assert_eq!(head(&node("new")), "<b>Node new · no samples yet</b>");
    // Offline so long that its samples are gone.
    c.execute(
        "UPDATE nodes SET last_seen_at=?1 WHERE name='new'",
        [ts(now() - 5 * DAY - 60)],
    )
    .unwrap();
    let v = node("new");
    assert_eq!(head(&v), "<b>Node new · offline, last seen 5d ago</b>");
    assert!(v.text.contains("raw_retention_hours"), "{}", v.text);

    // The bot's own node, unless it stopped reporting.
    let home = |n: &str| {
        c.execute(
            "UPDATE bots SET node=?1 WHERE name='a'",
            [format!("node:{n}")],
        )
        .unwrap();
        head(&node("")).to_string()
    };
    assert!(home("one").starts_with("<b>Node one · "));
    assert!(home("off").starts_with("<b>Node two · "));

    // A removed node has no button, and asking for it says so.
    c.execute("UPDATE nodes SET state='removed' WHERE name='one'", [])
        .unwrap();
    let v = node("one");
    assert!(v.gone);
    assert!(head(&v).starts_with("<b>Node two · "), "{}", v.text);
    assert_eq!(v.buttons.len(), 3);
    assert!(v.buttons.iter().all(|b| b.1 != "one"));
}

/// Long node ids (100 characters at most) are shortened on the button, and
/// their callback data fits and still opens the right one.
#[test]
fn node_view_buttons_fit_long_ids() {
    let (_d, c) = setup();
    let long = |end: &str| format!("{}-{end}", "build-runner".repeat(8));
    let ids = [
        long("a"),
        long("b"),
        "9bdededb-e942-4ba2-9821-1e0082f2832b".into(),
    ];
    for (i, id) in ids.iter().enumerate() {
        assert!(id.len() <= 100);
        enroll(&c, id);
        sample(&c, id, i as u32 + 1, 5);
    }
    let v = owner_views::node(&c, "a", &ids[2], None, now()).unwrap();
    let labels: Vec<&str> = v.buttons.iter().map(|b| b.0.as_str()).collect();
    assert_eq!(
        labels,
        ["• 9bdeded…f2832b", "build-ru…unner-a", "build-ru…unner-b"]
    );
    assert_eq!(v.buttons[0].1, ids[2], "an id that fits is the key");
    for ((_, key), id) in v.buttons.iter().zip([&ids[2], &ids[0], &ids[1]]) {
        assert!(format!("node:{key}").len() <= axe::channel::CALLBACK_DATA_LIMIT);
        let v = owner_views::node(&c, "a", key, None, now()).unwrap();
        assert!(!v.gone);
        assert!(
            head(&v).starts_with(&format!("<b>Node {id} · ")),
            "{}",
            v.text
        );
    }
}

/// A run of `task`; `_label` is the task's (it carries it).
fn task_run(c: &Connection, id: i64, task: i64, _label: &str, ended: i64, cost: Option<f64>) {
    c.execute(
        "INSERT INTO runs (id, task_id, agent, mode, session_id, claim, started_at,
           ended_at, log_path)
         VALUES (?1, ?2, 'codex', 'fresh', 's', 'c', ?3, ?3, 'x')",
        params![id, task, ts(ended)],
    )
    .unwrap();
    if let Some(cost) = cost {
        usage::record(c, "task", id, &known(format!("t{id}"), cost), "test").unwrap();
    }
}

#[test]
fn cost_without_a_bot_is_the_whole_install_split_by_owner_bot() {
    let (_d, mut c) = setup();
    let now = now().div_euclid(DAY) * DAY + DAY / 2;
    let empty = owner_views::cost(&c, "", now).unwrap();
    assert_eq!(empty, "<b>axe cost, last 7 days: $0.00</b>");

    // Bot a's own run, a run of a task bot a owns, a run of a task nobody
    // owns (unknown usage), and bot b's run.
    bot_run(&c, 1, 1, now - 60, Some(2.0));
    let owned = add(&mut c, "p", "owned", "");
    set(
        &mut c,
        owned,
        Changes {
            owner: Some("bot:a".into()),
            ..Default::default()
        },
    );
    let unowned = add(&mut c, "q", "unowned", "");
    // No bot's: a row from before every task had one (task 3390).
    common::legacy_unowned(&c, unowned);
    task_run(&c, 1, owned, "p", now - 60, Some(1.0));
    task_run(&c, 2, unowned, "q", now - 60, None);
    task_run(&c, 3, unowned, "q", now - 60, Some(0.5));
    bot_run(&c, 2, 2, now - 60, Some(4.0));

    // The default: the one-line headline and the daily bars, no splits.
    let out = owner_views::cost(&c, "", now).unwrap();
    let head = "<b>axe cost, last 7 days: $7.50</b> · 1 unknown cost";
    let lines: Vec<&str> = out.lines().collect();
    assert_eq!(lines[0], head);
    assert_eq!(lines.len(), 1 + COST_DAYS as usize, "{out}");
    assert!(lines[1..].iter().all(|l| l.starts_with("<code>")), "{out}");
    assert!(!out.contains("By "), "{out}");
    // A breakdown (`by=GROUP`, a Telegram button): the headline and that
    // one split, no bars.
    let section = |group: &str, title: &str| -> Vec<String> {
        let out = owner_views::cost(&c, &format!("by={group}"), now).unwrap();
        let mut lines = out.lines();
        assert_eq!(lines.next(), Some(head), "{out}");
        assert_eq!(
            lines.next(),
            Some(format!("<b>{title}</b>").as_str()),
            "{out}"
        );
        lines.map(|l| l.to_string()).collect()
    };
    // Each run once: bot a has its run and its task's, b its own, the
    // unowned task's runs are no bot's; the splits add up to the total.
    assert_eq!(
        section("owner", "By bot (its runs and the tasks it owns)"),
        [
            "<code>b       $4.00</code>",
            "<code>a       $3.00</code>",
            "<code>no bot  $0.50  1 unknown</code>",
        ]
    );
    // By label: each task run under its task's labels (the project counts).
    assert_eq!(
        section(
            "label",
            "By label (a task counts under each of its labels: rows overlap)"
        ),
        ["<code>p  $3.00</code>", "<code>q  $4.50  1 unknown</code>",]
            .iter()
            .rev()
            .map(|s| s.to_string())
            .collect::<Vec<_>>()
    );
    // Unknown usage is a count, never $0.
    assert_eq!(
        section("model", "By model"),
        [
            "<code>m        $7.50</code>",
            "<code>unknown      ?  1 unknown</code>"
        ]
    );
    assert_eq!(
        section("agent", "By runtime"),
        [
            "<code>claude  $6.00</code>",
            "<code>codex   $1.50  1 unknown</code>",
        ]
    );
    // The single-bot view has the same short shape: bot a's own runs;
    // its breakdowns are its own runs too, but never by bot.
    let one = owner_views::cost(&c, "a", now).unwrap();
    assert!(
        one.starts_with("<b>bot a cost, last 7 days: $2.00</b>\n<code>"),
        "{one}"
    );
    assert!(!one.contains("By "), "{one}");
    assert_eq!(
        owner_views::cost(&c, "by=model a", now).unwrap(),
        "<b>bot a cost, last 7 days: $2.00</b>\n<b>By model</b>\n<code>m  $2.00</code>"
    );
    assert!(owner_views::cost(&c, "a by=owner", now).is_err());
    assert!(owner_views::cost(&c, "by=nope", now).is_err());
    assert!(owner_views::cost(&c, "a b", now).is_err());
    assert!(owner_views::cost(&c, "nope", now).is_err());
}

/// A model used only inside runs that count under a costlier one (Haiku
/// sub-calls of a Claude run) shows its amount, labelled `sub-calls`, never
/// `?` (unknown) or a bare row with no runs.
#[test]
fn cost_by_model_labels_sub_call_models() {
    let (_d, c) = setup();
    let now = now().div_euclid(DAY) * DAY + DAY / 2;
    bot_run(&c, 1, 1, now - 60, Some(1.0));
    c.execute(
        "INSERT INTO bot_runs (id, bot_id, agent, mode, session_id, claim, dispatcher, generation,
           started_at, ended_at, log_path)
         VALUES (2, 1, 'claude', 'resume', 'b', 'c', 'd', 'g', ?1, ?1, 'x')",
        params![ts(now - 60)],
    )
    .unwrap();
    let mut two = known("b2".into(), 2.0);
    two.models.insert(
        "haiku".into(),
        Totals {
            cost: 0.1,
            ..Default::default()
        },
    );
    usage::record(&c, "bot", 2, &two, "test").unwrap();
    assert_eq!(
        owner_views::cost(&c, "by=model", now).unwrap(),
        "<b>axe cost, last 7 days: $3.10</b>\n<b>By model</b>\n\
         <code>m      $3.00</code>\n<code>haiku  $0.10  sub-calls</code>"
    );
}

/// A breakdown shows the top five keys and folds the rest into one
/// `others` line; six keys all show. A label breakdown, whose rows overlap,
/// only counts the rest.
#[test]
fn cost_breakdown_folds_past_the_top_five_into_others() {
    let now = now().div_euclid(DAY) * DAY + DAY / 2;
    let rows = |n: i64, split: &str| {
        let (_d, mut c) = setup();
        for i in 0..n {
            let p = format!("p{i}");
            let task = add(&mut c, &p, "t", "");
            common::ensure_bot(&mut c, &p);
            set(
                &mut c,
                task,
                Changes {
                    owner: Some(format!("bot:{p}")),
                    ..Default::default()
                },
            );
            task_run(&c, 100 + i, task, &p, now - 60, Some(10.0 - i as f64));
        }
        let out = owner_views::cost(&c, &format!("by={split}"), now).unwrap();
        out.lines().skip(2).map(String::from).collect::<Vec<_>>()
    };
    let six = rows(6, "owner");
    assert_eq!(six.len(), 6, "{six:?}");
    assert_eq!(six[5], "<code>p5   $5.00</code>");
    let eight = rows(8, "owner");
    assert_eq!(
        eight[4..],
        [
            "<code>p4         $6.00</code>",
            "<code>3 others  $12.00</code>",
        ]
    );
    assert_eq!(eight.len(), 6);
    let labels = rows(8, "label");
    assert_eq!(
        labels[4..],
        ["<code>p4   $6.00</code>", "<code>+3 more</code>"]
    );
}

/// The `/cost` buttons for an argument.
#[test]
fn cost_buttons_offer_each_other_breakdown() {
    let keys = |arg: &str| -> Vec<&str> {
        owner_views::cost_buttons(arg)
            .into_iter()
            .map(|b| b.0)
            .collect()
    };
    assert_eq!(keys(""), ["owner", "label", "model", "agent"]);
    assert_eq!(
        owner_views::cost_buttons("")
            .into_iter()
            .map(|b| b.1)
            .collect::<Vec<_>>(),
        ["Bot", "Label", "Model", "Runtime"]
    );
    assert_eq!(keys("by=model"), ["owner", "label", "agent"]);
    assert_eq!(keys("a"), ["label", "model", "agent"]);
    assert_eq!(keys("a by=agent"), ["label", "model"]);
}
