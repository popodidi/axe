mod common;
use axe::log_format::LogFormat;
use axe::usage::{self, CostQuery, IngestItem, Parsed, Totals};
use axe::{db, remote};
use common::Server;
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use std::path::Path;

fn open() -> (tempfile::TempDir, Connection) {
    let dir = tempfile::tempdir().unwrap();
    let c = db::open(&dir.path().join("db")).unwrap();
    (dir, c)
}

fn task(c: &Connection, id: i64, state: &str) {
    c.execute(
        "INSERT INTO tasks (id, title, state, created_at, updated_at, labels)
         VALUES (?1, 't', ?2, '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z', '[\"p\"]')",
        params![id, state],
    )
    .unwrap();
}

fn run(c: &Connection, id: i64, task: i64, ended: Option<&str>, log: &str) {
    c.execute(
        "INSERT INTO runs (id, task_id, agent, mode, session_id, claim, started_at,
           ended_at, log_path)
         VALUES (?1, ?2, 'claude', ?3, 's', 'c', ?4, ?5, ?6)",
        params![
            id,
            task,
            if id == 1 { "fresh" } else { "resume" },
            format!("2026-11-01T00:00:{id:02}Z"),
            ended,
            log
        ],
    )
    .unwrap();
}

const ENDED: Option<&str> = Some("2026-11-02T00:00:00Z");

fn bot(c: &Connection, run_id: i64) {
    c.execute(
        "INSERT OR IGNORE INTO bots (id, name, identity, conduct, notes,
           nudge_after_seconds, state, created_at, updated_at, node)
         VALUES (1, 'axe', '', '', '', 600, 'active',
           '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z', 'node:default')",
        [],
    )
    .unwrap();
    c.execute(
        "INSERT INTO bot_runs (id, bot_id, agent, mode, session_id, claim, dispatcher, generation,
           started_at, ended_at, log_path)
         VALUES (?1, 1, 'claude', 'resume', 'b', 'c', 'd', 'g', '2026-11-01T00:00:00Z', ?2, 'x')",
        params![run_id, ENDED],
    )
    .unwrap();
}

fn totals(input: i64, cost: f64) -> Totals {
    Totals {
        input,
        output: input * 2,
        thinking: input / 2,
        cache_read: input * 10,
        cache_write: input * 3,
        cost,
    }
}

fn known(session: &str, models: &[(&str, Totals)]) -> Parsed {
    Parsed {
        unknown: None,
        session_id: Some(session.into()),
        models: models.iter().map(|(m, t)| ((*m).into(), *t)).collect(),
        turns: Some(3),
        context_tokens: Some(60_000),
        cache_start: Some("warm".into()),
        ..Default::default()
    }
}

fn record(c: &Connection, id: i64, p: &Parsed) -> bool {
    usage::record(c, "task", id, p, "test").unwrap()
}

/// (status, input delta, cost delta) of one run and model.
fn row(c: &Connection, id: i64, model: &str) -> (String, Option<i64>, Option<f64>) {
    c.query_row(
        "SELECT u.status, m.input, m.cost FROM run_usage u JOIN run_usage_models m
           ON m.kind=u.kind AND m.run_id=u.run_id
         WHERE u.run_id=?1 AND m.model=?2",
        params![id, model],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )
    .unwrap()
}

fn seed_runs(c: &Connection, n: i64) {
    task(c, 1, "done");
    for id in 1..=n {
        run(c, id, 1, ENDED, "x");
    }
}

fn stats(c: &Connection) -> Value {
    usage::cost_stats(c, 0, i64::MAX / 2, None, &CostQuery::default()).unwrap()
}

#[test]
fn fresh_and_resumed_runs_store_deltas_that_sum_to_the_latest_total() {
    let (_d, c) = open();
    seed_runs(&c, 3);
    record(&c, 1, &known("s", &[("m", totals(10, 1.0))]));
    record(&c, 2, &known("s", &[("m", totals(25, 2.5))]));
    record(&c, 3, &known("s", &[("m", totals(40, 4.25))]));
    assert_eq!(row(&c, 1, "m"), ("known".into(), Some(10), Some(1.0)));
    assert_eq!(row(&c, 2, "m"), ("known".into(), Some(15), Some(1.5)));
    assert_eq!(row(&c, 3, "m"), ("known".into(), Some(15), Some(1.75)));
    let sum: f64 = c
        .query_row("SELECT SUM(cost) FROM run_usage_models", [], |r| r.get(0))
        .unwrap();
    assert!((sum - 4.25).abs() < 1e-9, "deltas sum to latest total");
}

#[test]
fn counter_reset_is_unknown_never_negative_and_rebases_the_session() {
    let (_d, c) = open();
    seed_runs(&c, 3);
    record(&c, 1, &known("s", &[("m", totals(100, 80.0))]));
    record(&c, 2, &known("s", &[("m", totals(90, 68.0))]));
    record(&c, 3, &known("s", &[("m", totals(95, 70.0))]));
    assert_eq!(row(&c, 2, "m"), ("reset".into(), None, None));
    assert_eq!(row(&c, 3, "m"), ("known".into(), Some(5), Some(2.0)));
    let s = stats(&c);
    assert_eq!(s["coverage"]["unknown_reasons"]["counter_reset"], 1);
    assert_eq!(s["total"]["cost"].as_f64(), Some(82.0));
    // The segment after the reset still sums to its latest total above the rebase.
    let after: f64 = c
        .query_row(
            "SELECT SUM(m.cost) FROM run_usage_models m WHERE m.run_id>2",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert!((after - (70.0 - 68.0)).abs() < 1e-9);
}

#[test]
fn a_reset_to_a_new_session_id_is_simply_a_fresh_session() {
    let (_d, c) = open();
    seed_runs(&c, 2);
    record(&c, 1, &known("old", &[("m", totals(100, 50.0))]));
    record(&c, 2, &known("new", &[("m", totals(5, 0.5))]));
    assert_eq!(row(&c, 2, "m"), ("known".into(), Some(5), Some(0.5)));
}

#[test]
fn multi_model_runs_keep_a_delta_per_model() {
    let (_d, c) = open();
    seed_runs(&c, 2);
    record(&c, 1, &known("s", &[("opus", totals(10, 1.0))]));
    record(
        &c,
        2,
        &known("s", &[("opus", totals(30, 3.0)), ("haiku", totals(4, 0.1))]),
    );
    assert_eq!(row(&c, 2, "opus").1, Some(20));
    assert_eq!(row(&c, 2, "haiku"), ("known".into(), Some(4), Some(0.1)));
    let s = stats(&c);
    let models = s["breakdowns"]["model"].as_array().unwrap();
    let opus = models.iter().find(|m| m["key"] == "opus").unwrap();
    assert_eq!(opus["cost"].as_f64(), Some(3.0));
    assert_eq!(
        opus["runs"], 2,
        "a run counts once, for its costliest model"
    );
    assert!(opus.get("sub_runs").is_none(), "{opus}");
    // Haiku's cost comes from a run counted under opus: a sub-call run.
    let haiku = models.iter().find(|m| m["key"] == "haiku").unwrap();
    assert_eq!(haiku["runs"], 0);
    assert_eq!(haiku["sub_runs"], 1);
}

#[test]
fn a_model_dropping_out_of_the_totals_is_a_reset() {
    let (_d, c) = open();
    seed_runs(&c, 2);
    record(
        &c,
        1,
        &known("s", &[("a", totals(10, 1.0)), ("b", totals(5, 1.0))]),
    );
    record(&c, 2, &known("s", &[("a", totals(20, 2.0))]));
    assert_eq!(row(&c, 2, "a").0, "reset");
}

#[test]
fn an_unknown_run_between_known_runs_is_never_zero_and_the_gap_goes_to_the_next() {
    let (_d, c) = open();
    seed_runs(&c, 3);
    record(&c, 1, &known("s", &[("m", totals(10, 1.0))]));
    record(&c, 2, &Parsed::unknown(usage::NO_RESULT));
    record(&c, 3, &known("s", &[("m", totals(30, 3.0))]));
    assert_eq!(row(&c, 3, "m").2, Some(2.0));
    let models: i64 = c
        .query_row(
            "SELECT COUNT(*) FROM run_usage_models WHERE run_id=2",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(models, 0);
    let s = stats(&c);
    assert_eq!(s["coverage"]["known"], 2);
    assert_eq!(s["coverage"]["unknown"], 1);
    assert_eq!(s["coverage"]["unknown_reasons"]["no_result"], 1);
}

#[test]
fn a_late_result_upgrades_unknown_but_known_data_is_never_replaced() {
    let (_d, c) = open();
    seed_runs(&c, 1);
    let good = known("s", &[("m", totals(10, 1.0))]);
    assert!(record(&c, 1, &Parsed::unknown(usage::LOG_MISSING)));
    assert!(!record(&c, 1, &Parsed::unknown(usage::NO_RESULT)));
    assert!(record(&c, 1, &good));
    assert!(!record(&c, 1, &Parsed::unknown(usage::LOG_MISSING)));
    assert!(!record(&c, 1, &known("s", &[("m", totals(99, 9.0))])));
    assert_eq!(row(&c, 1, "m"), ("known".into(), Some(10), Some(1.0)));
}

fn dump(c: &Connection) -> String {
    let mut out = String::new();
    for sql in [
        "SELECT kind||run_id||status||IFNULL(reason,'')||IFNULL(recorded_at,'') FROM run_usage ORDER BY 1",
        "SELECT kind||run_id||model||IFNULL(input,'n')||IFNULL(cost,'n') FROM run_usage_models ORDER BY 1",
    ] {
        let mut s = c.prepare(sql).unwrap();
        let rows = s.query_map([], |r| r.get::<_, String>(0)).unwrap();
        for r in rows {
            out.push_str(&r.unwrap());
            out.push('\n');
        }
    }
    out
}

fn items(rows: &[(i64, Parsed)]) -> Vec<IngestItem> {
    rows.iter()
        .map(|(run, usage)| IngestItem {
            kind: "task".into(),
            run: *run,
            usage: usage.clone(),
        })
        .collect()
}

#[test]
fn backfill_twice_changes_nothing_and_order_does_not_matter() {
    let (_d, mut c) = open();
    seed_runs(&c, 3);
    let (a, b, d) = (
        known("s", &[("m", totals(10, 1.0))]),
        known("s", &[("m", totals(25, 2.5))]),
        Parsed::unknown(usage::NO_RESULT),
    );
    // The newest run lands first, as a live finish does ahead of the backfill.
    let batch = items(&[(2, b.clone()), (1, a.clone()), (3, d.clone())]);
    assert_eq!(usage::ingest(&mut c, &batch).unwrap(), 3);
    assert_eq!(row(&c, 2, "m").1, Some(15), "delta is order independent");
    let before = dump(&c);
    assert_eq!(usage::ingest(&mut c, &batch).unwrap(), 0);
    assert_eq!(dump(&c), before);
}

#[test]
fn ingest_rejects_live_and_unknown_runs_without_partial_writes() {
    let (_d, mut c) = open();
    task(&c, 1, "in_progress");
    run(&c, 1, 1, ENDED, "x");
    run(&c, 2, 1, None, "x");
    let p = known("s", &[("m", totals(1, 0.1))]);
    assert!(usage::ingest(&mut c, &items(&[(1, p.clone()), (2, p.clone())])).is_err());
    assert!(usage::ingest(&mut c, &items(&[(99, p)])).is_err());
    let rows: i64 = c
        .query_row("SELECT COUNT(*) FROM run_usage", [], |r| r.get(0))
        .unwrap();
    assert_eq!(rows, 0, "the failing batch rolled back");
}

const GROUPS: [&str; 15] = [
    "owner", "source", "bot", "routine", "workload", "wake", "agent", "mode", "cache", "context",
    "outcome", "day", "week", "kind", "model",
];

#[test]
fn every_breakdown_agrees_with_the_totals() {
    let (_d, c) = open();
    seed_runs(&c, 3);
    task(&c, 2, "escalated");
    run(&c, 4, 2, ENDED, "x");
    run(&c, 5, 2, Some("2026-11-09T00:00:00Z"), "x"); // no usage row at all
    bot(&c, 1);
    bot(&c, 2);
    bot(&c, 3);
    c.execute(
        "INSERT INTO bot_wakes (bot_id, kind, key, due_at, created_at, actor, run_id)
         VALUES (1, 'message', 'msg:1', 'd', 'd', 'owner', 1)",
        [],
    )
    .unwrap();
    c.execute(
        "INSERT INTO bot_wakes (bot_id, kind, key, due_at, created_at, actor, run_id)
         VALUES (1, 'wake', 'sched:1:5', 'd', 'd', 'schedule:digest', 3)",
        [],
    )
    .unwrap();
    record(&c, 1, &known("s", &[("opus", totals(10, 1.0))]));
    record(
        &c,
        2,
        &known(
            "s",
            &[("opus", totals(20, 2.0)), ("haiku", totals(3, 0.25))],
        ),
    );
    record(&c, 3, &Parsed::unknown(usage::NO_RESULT));
    record(&c, 4, &known("t", &[("opus", totals(7, 0.5))]));
    let botted = known("b", &[("opus", totals(9, 0.75))]);
    usage::record(&c, "bot", 1, &botted, "test").unwrap();
    let s = stats(&c);
    let total = &s["total"];
    assert_eq!(total["runs"], 8);
    assert_eq!(total["unknown_runs"], 4);
    for group in GROUPS {
        let rows = s["breakdowns"][group]
            .as_array()
            .unwrap_or_else(|| panic!("group {group} missing"));
        let add = |k: &str| rows.iter().map(|r| r[k].as_f64().unwrap()).sum::<f64>();
        assert!(
            (add("cost") - total["cost"].as_f64().unwrap()).abs() < 1e-9,
            "{group} cost"
        );
        for k in ["runs", "known_runs", "unknown_runs", "input", "cache_read"] {
            assert_eq!(add(k), total[k].as_f64().unwrap(), "{group} {k}");
        }
    }
    let tokens: i64 = s["token_types"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["tokens"].as_i64().unwrap())
        .sum();
    let t = |k: &str| total[k].as_i64().unwrap();
    assert_eq!(
        tokens,
        t("input") + t("output") + t("cache_read") + t("cache_write"),
        "thinking is part of output, not added to it"
    );
    let wake = s["breakdowns"]["wake"].as_array().unwrap();
    let cost = |k: &str| wake.iter().find(|w| w["key"] == k).unwrap()["runs"].clone();
    assert_eq!(cost("owner message"), 1);
    assert_eq!(cost("schedule: digest"), 1);
    assert_eq!(cost("heartbeat"), 1);
    assert_eq!(s["finished"]["tasks"], 1);
    assert_eq!(s["finished"]["cost_per_task"].as_f64(), Some(2.25));
}

#[test]
fn the_window_filters_by_end_time() {
    let (_d, c) = open();
    seed_runs(&c, 1);
    record(&c, 1, &known("s", &[("m", totals(1, 1.0))]));
    let ended = 1_793_577_600; // 2026-11-02T00:00:00Z
    let empty = usage::cost_stats(&c, ended + 1, ended + 100, None, &CostQuery::default()).unwrap();
    assert_eq!(empty["total"]["runs"], 0);
    assert_eq!(
        usage::cost_stats(&c, ended, ended + 1, None, &CostQuery::default()).unwrap()["total"]
            ["runs"],
        1
    );
}

#[test]
fn the_series_sums_to_the_totals_and_leaves_unknown_runs_out() {
    let (_d, c) = open();
    task(&c, 1, "done");
    let day0 = 1_793_491_200; // 2026-11-01T00:00:00Z
    run(&c, 1, 1, Some("2026-11-01T12:00:00Z"), "x");
    run(&c, 2, 1, Some("2026-11-02T12:00:00Z"), "x");
    run(&c, 3, 1, Some("2026-11-02T13:00:00Z"), "x");
    run(&c, 4, 1, Some("2026-11-04T01:00:00Z"), "x");
    record(&c, 2, &known("a", &[("m1", totals(10, 2.0))]));
    record(
        &c,
        3,
        &known("b", &[("m1", totals(1, 0.5)), ("m2", totals(2, 1.5))]),
    );
    record(&c, 4, &known("c", &[("m2", totals(4, 1.0))]));
    let until = day0 + 4 * 86_400;
    let s = usage::cost_stats(&c, day0, until, Some(1), &CostQuery::default()).unwrap();
    let buckets = s["series"]["buckets"].as_array().unwrap();
    assert_eq!(buckets.len(), 4);
    assert_eq!(buckets[1]["start"], day0 + 86_400);
    assert_eq!(buckets[3]["end"], until);
    assert_eq!(
        s["series"]["first_known"],
        day0 + 86_400 + 12 * 3600,
        "the earliest known run, not the earliest run"
    );
    // Run 1 has no usage: counted as an unknown run, with no cost and no split.
    assert_eq!(buckets[0]["runs"], 1);
    assert_eq!(buckets[0]["unknown_runs"], 1);
    assert_eq!(buckets[0]["cost"].as_f64(), Some(0.0));
    assert_eq!(buckets[0]["splits"], json!({}));
    assert_eq!(buckets[2]["runs"], 0);
    for key in [
        "runs",
        "known_runs",
        "unknown_runs",
        "input",
        "output",
        "cache_read",
        "cache_write",
    ] {
        let sum: i64 = buckets.iter().map(|b| b[key].as_i64().unwrap()).sum();
        assert_eq!(sum, s["total"][key].as_i64().unwrap(), "{key}");
    }
    let cost: f64 = buckets.iter().map(|b| b["cost"].as_f64().unwrap()).sum();
    assert_eq!(cost, 5.0);
    assert_eq!(s["total"]["cost"].as_f64(), Some(5.0));
    for b in buckets {
        for dim in ["owner", "source", "model"] {
            let split: f64 = b["splits"][dim]
                .as_object()
                .map_or(0.0, |m| m.values().map(|v| v.as_f64().unwrap()).sum());
            assert_eq!(split, b["cost"].as_f64().unwrap(), "{dim}");
        }
    }
    assert_eq!(buckets[1]["splits"]["model"]["m2"].as_f64(), Some(1.5));
    assert_eq!(
        buckets[1]["splits"]["source"]["one-off task"].as_f64(),
        Some(4.0)
    );
}

#[test]
fn weekly_series_anchor_on_since_and_end_short() {
    let (_d, c) = open();
    let day0 = 1_793_491_200;
    let s = usage::cost_stats(&c, day0, day0 + 9 * 86_400, Some(7), &CostQuery::default()).unwrap();
    let buckets = s["series"]["buckets"].as_array().unwrap();
    assert_eq!(buckets.len(), 2);
    assert_eq!(buckets[1]["start"], day0 + 7 * 86_400);
    assert_eq!(buckets[1]["end"], day0 + 9 * 86_400);
    assert_eq!(s["series"]["first_known"], Value::Null);
    assert!(
        usage::cost_stats(&c, day0, day0 + 1, None, &CostQuery::default()).unwrap()["series"]
            .is_null()
    );
}

#[test]
fn a_time_zone_buckets_the_series_and_day_keys_by_local_calendar_days() {
    let (_d, c) = open();
    task(&c, 1, "done");
    // 2026-11-01T00:00 in Taipei (UTC+8) is 2026-10-31T16:00Z.
    let day0 = 1_793_491_200 - 8 * 3600;
    // 2026-11-01T20:00Z is 2026-11-02 04:00 in Taipei, a UTC day earlier.
    run(&c, 1, 1, Some("2026-11-01T20:00:00Z"), "x");
    record(&c, 1, &known("a", &[("m1", totals(10, 2.0))]));
    let taipei = CostQuery {
        tz: Some(chrono_tz::Asia::Taipei),
        ..CostQuery::default()
    };
    let s = usage::cost_stats(&c, day0, day0 + 3 * 86_400, Some(1), &taipei).unwrap();
    let buckets = s["series"]["buckets"].as_array().unwrap();
    assert_eq!(buckets.len(), 3);
    assert_eq!(buckets[1]["start"], day0 + 86_400);
    assert_eq!(buckets[1]["runs"], 1, "the Taipei day of the run end");
    assert_eq!(s["breakdowns"]["day"][0]["key"], "2026-11-02");
    assert_eq!(s["breakdowns"]["week"][0]["key"], "2026-11-02");
    let utc = usage::cost_stats(&c, day0, day0 + 3 * 86_400, None, &CostQuery::default()).unwrap();
    assert_eq!(
        utc["breakdowns"]["day"][0]["key"], "2026-11-01",
        "UTC by default"
    );
    assert_eq!(utc["breakdowns"]["week"][0]["key"], "2026-10-26");
}

#[test]
fn local_day_buckets_follow_midnight_across_a_daylight_saving_change() {
    let (_d, c) = open();
    // New York leaves DST on 2026-11-01: that local day lasts 25 hours.
    let since = 1_793_419_200; // 2026-10-31T00:00-04:00
    let ny = CostQuery {
        tz: Some(chrono_tz::America::New_York),
        ..CostQuery::default()
    };
    let s = usage::cost_stats(&c, since, since + 3 * 86_400 + 3600, Some(1), &ny).unwrap();
    let starts: Vec<i64> = s["series"]["buckets"]
        .as_array()
        .unwrap()
        .iter()
        .map(|b| b["start"].as_i64().unwrap())
        .collect();
    assert_eq!(
        starts,
        [since, since + 86_400, since + 2 * 86_400 + 3600],
        "local midnights: 2026-11-02 starts 25 hours after 2026-11-01"
    );
}

fn result_line(session: &str, cost: f64, output: i64, turns: i64) -> String {
    json!({"type":"result","subtype":"success","session_id":session,"num_turns":turns,
        "total_cost_usd":cost,"usage":{"output_tokens":1},
        "modelUsage":{"claude-opus-5-5":{"inputTokens":3,"outputTokens":output,
          "thinkingTokens":2,"cacheReadInputTokens":100,"cacheCreationInputTokens":9,
          "costUSD":cost}}})
    .to_string()
}

fn assistant_line(read: i64, write: i64, subagent: bool) -> String {
    json!({"type":"assistant","parent_tool_use_id":if subagent {json!("tool")} else {Value::Null},
        "message":{"usage":{"input_tokens":2,"cache_read_input_tokens":read,
          "cache_creation_input_tokens":write}}})
    .to_string()
}

fn write(p: &Path, lines: &[String]) {
    std::fs::write(p, lines.join("\n") + "\n").unwrap();
}

#[test]
fn parse_takes_the_last_cumulative_result_and_sums_turns() {
    let d = tempfile::tempdir().unwrap();
    let p = d.path().join("1.log");
    write(
        &p,
        &[
            "not json".to_owned(),
            assistant_line(10, 500, false),
            assistant_line(9_999_999, 1, true),
            result_line("s", 1.0, 50, 7),
            assistant_line(4000, 100, false),
            result_line("s", 2.5, 90, 2),
        ],
    );
    let u = LogFormat::Claude.usage(&p, &[]);
    assert_eq!(u.unknown, None);
    assert_eq!(u.session_id.as_deref(), Some("s"));
    assert_eq!(u.turns, Some(9));
    let m = &u.models["claude-opus-5-5"];
    assert_eq!((m.output, m.thinking, m.cost), (90, 2, 2.5));
    assert_eq!(u.cache_start.as_deref(), Some("cold"), "first main call");
    assert_eq!(u.context_tokens, Some(4102), "last main call, no subagent");
}

#[test]
fn logs_without_a_usable_result_are_unknown() {
    let d = tempfile::tempdir().unwrap();
    let missing = LogFormat::Claude.usage(&d.path().join("nope.log"), &[]);
    assert_eq!(missing.unknown.as_deref(), Some(usage::LOG_MISSING));
    let killed = d.path().join("killed.log");
    write(&killed, &[assistant_line(1, 1, false)]);
    assert_eq!(
        LogFormat::Claude.usage(&killed, &[]).unknown.as_deref(),
        Some(usage::NO_RESULT)
    );
    let bare = d.path().join("bare.log");
    write(
        &bare,
        &[json!({"type":"result","session_id":"s","total_cost_usd":0.1}).to_string()],
    );
    assert_eq!(
        LogFormat::Claude.usage(&bare, &[]).unknown.as_deref(),
        Some(usage::NO_MODEL_USAGE)
    );
    let directory = LogFormat::Claude.usage(d.path(), &[]);
    assert_eq!(directory.unknown.as_deref(), Some(usage::UNREADABLE));
}

/// Real `codex exec --json` run logs (hlab task runs 1983-1 and 191-17/18,
/// codex-cli 0.172/0.164) with their text and paths scrubbed, and the matching
/// transcripts cut to the records that name the model.
const CODEX_FIXTURES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/codex-usage");

/// A Codex login directory holding the fixture transcripts.
fn codex_login() -> tempfile::TempDir {
    let d = tempfile::tempdir().unwrap();
    for entry in std::fs::read_dir(CODEX_FIXTURES).unwrap() {
        let name = entry.unwrap().file_name().to_string_lossy().to_string();
        if let Some(day) = name.strip_prefix("rollout-").map(|n| &n[..10]) {
            let dir = d.path().join("sessions").join(day.replace('-', "/"));
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::copy(Path::new(CODEX_FIXTURES).join(&name), dir.join(&name)).unwrap();
        }
    }
    d
}

fn codex_log(name: &str) -> std::path::PathBuf {
    Path::new(CODEX_FIXTURES).join(name)
}

#[test]
fn a_codex_run_records_its_tokens_and_prices_the_transcripts_model() {
    let login = codex_login();
    let u = LogFormat::Codex.usage(&codex_log("run-1983.log"), &[login.path().to_path_buf()]);
    assert_eq!(u.unknown, None);
    assert_eq!(
        u.session_id.as_deref(),
        Some("01a21cee-3b5b-7d03-8507-2a1336b1fb0e"),
        "the thread is the session"
    );
    assert_eq!(u.turns, Some(1));
    let m = &u.models["gpt-6-astra"];
    // turn.completed: input 82507 (65024 cached), output 240 (8 reasoning).
    assert_eq!(
        (m.input, m.cache_read, m.cache_write, m.output, m.thinking),
        (17_483, 65_024, 0, 240, 8)
    );
    // gpt-6-astra: $10 input, $1 cached, $50 output per million.
    let want = (17_483.0 * 10.0 + 65_024.0 * 1.0 + 240.0 * 50.0) / 1e6;
    assert!((m.cost - want).abs() < 1e-9, "{} != {want}", m.cost);
}

#[test]
fn a_codex_run_without_its_transcript_keeps_tokens_unpriced() {
    let u = LogFormat::Codex.usage(&codex_log("run-1983.log"), &[]);
    assert_eq!(u.unknown, None);
    let m = &u.models[usage::CODEX_UNKNOWN_MODEL];
    assert_eq!((m.input, m.output, m.cost), (17_483, 240, 0.0));
    let killed = tempfile::tempdir().unwrap();
    let p = killed.path().join("1.log");
    write(
        &p,
        &[json!({"type":"thread.started","thread_id":"t"}).to_string()],
    );
    assert_eq!(
        LogFormat::Codex.usage(&p, &[]).unknown.as_deref(),
        Some(usage::NO_RESULT),
        "a run killed before its first turn ended"
    );
}

#[test]
fn a_resumed_codex_thread_stores_the_delta_of_its_running_total() {
    let dir = codex_login();
    let login = [dir.path().to_path_buf()];
    let (_d, c) = open();
    seed_runs(&c, 2);
    let first = LogFormat::Codex.usage(&codex_log("run-191-17.log"), &login);
    let second = LogFormat::Codex.usage(&codex_log("run-191-18.log"), &login);
    assert_eq!(first.session_id, second.session_id);
    record(&c, 2, &second);
    record(&c, 1, &first);
    let (status, input, cost) = row(&c, 2, "gpt-6-astra");
    assert_eq!(
        (status.as_str(), input),
        (
            "known",
            Some(77_780_081 - 76_169_472 - (73_639_073 - 72_118_656))
        )
    );
    let want = (90_192.0 * 10.0 + 4_050_816.0 * 1.0 + 6_877.0 * 50.0) / 1e6;
    assert!((cost.unwrap() - want).abs() < 1e-6, "{cost:?} != {want}");
}

#[test]
fn finish_records_usage_and_a_bad_payload_never_fails_the_run() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = db::open(&dir.path().join("db")).unwrap();
    for _ in 0..2 {
        common::add_task(
            &mut c,
            &db::Actor::new("human"),
            &db::NewTask {
                agent: None,
                title: "t",
                detail: "",
                state: "pending",
            },
        )
        .unwrap();
    }
    let reg = remote::register(&c, &json!({"id":"one","generation":""})).unwrap();
    let generation = reg["generation"].clone();
    let request = |id: &str, op: &str, body: Value| json!({"dispatcher":"one","generation":generation,"operation_id":id,"op":op,"body":common::dispatched(&c, "one", op, body)});
    let finish = |task: i64, claim: &str, usage: Value| {
        let claimed = request(
            &format!("claim{task}"),
            "claim",
            json!({"task":task,"claim":claim,"max_runs":3}),
        );
        remote::operation(&c, &claimed).unwrap();
        let prepared = request(
            &format!("prepare{task}"),
            "prepare",
            json!({"task":task,"claim":claim,"agent":"a","mode":"fresh","session_id":"s","log":format!("/tmp/{task}.log"),"session":{"agent":"a","session_id":"s","resume_count":0},"event":{}}),
        );
        let id = remote::operation(&c, &prepared).unwrap().as_i64().unwrap();
        remote::operation(
            &c,
            &request(&format!("start{task}"), "started", json!({"run":id})),
        )
        .unwrap();
        let end = request(
            &format!("finish{task}"),
            "finish",
            json!({"usage":usage,"run":id,"code":0,"resumed":false,"note":"exit","event":{}}),
        );
        remote::operation(&c, &end).unwrap();
        remote::operation(&c, &end).unwrap();
        id
    };
    let good = finish(
        1,
        "dispatch:a",
        serde_json::to_value(known("s", &[("m", totals(10, 1.0))])).unwrap(),
    );
    let bad = finish(2, "dispatch:b", json!({"models":"not a map"}));
    let stored: (String, f64) = c
        .query_row(
            "SELECT u.status, m.cost FROM run_usage u JOIN run_usage_models m USING (kind, run_id)
             WHERE u.run_id=?1",
            [good],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(stored, ("known".to_owned(), 1.0));
    assert_eq!(db::get_run(&c, bad).unwrap().exit_code, Some(0));
}

fn backfill(srv: &Server, logs: &Path) -> Value {
    let out = srv
        .cli(&["usage", "backfill", "--log-dir", logs.to_str().unwrap()])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    serde_json::from_slice(&out.stdout).unwrap()
}

#[test]
fn cli_backfill_reports_coverage_and_is_idempotent() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let logs = dir.path().join("logs");
    std::fs::create_dir(&logs).unwrap();
    write(&logs.join("1.log"), &[result_line("s", 1.5, 10, 3)]);
    write(&logs.join("2.log"), &[assistant_line(1, 1, false)]);
    let outside = dir.path().join("outside.log");
    write(&outside, &[result_line("z", 9.0, 10, 3)]);
    {
        let c = db::open(&srv.db).unwrap();
        task(&c, 1, "done");
        let path = |n: &str| logs.join(n).to_str().unwrap().to_owned();
        run(&c, 1, 1, ENDED, &path("1.log"));
        run(&c, 2, 1, ENDED, &path("2.log"));
        run(&c, 3, 1, ENDED, outside.to_str().unwrap());
        run(&c, 4, 1, ENDED, &path("gone.log"));
    }
    let first = backfill(&srv, &logs);
    assert_eq!(first["examined"], 4);
    assert_eq!(first["readable"], 1);
    assert_eq!(first["changed"], 4);
    assert_eq!(first["coverage"]["known"], 1);
    assert_eq!(first["coverage"]["unknown"], 3);
    assert_eq!(first["coverage"]["unknown_reasons"]["log_missing"], 2);
    // Only unknown rows are read again, and nothing about them changes.
    let second = backfill(&srv, &logs);
    assert_eq!(second["examined"], 3);
    assert_eq!(second["changed"], 0);
    assert_eq!(second["coverage"], first["coverage"]);
}

const DAY0: i64 = 1_793_491_200; // 2026-11-01T00:00:00Z

/// A task run; `_label` is its task's (the task carries it).
fn cost_run(c: &Connection, id: i64, task: i64, _label: &str, agent: &str, day: i64) {
    c.execute(
        "INSERT INTO runs (id, task_id, agent, mode, session_id, claim, started_at,
           ended_at, log_path)
         VALUES (?1, ?2, ?3, 'fresh', 's', 'c', '2026-11-01T00:00:00Z', ?4, 'x')",
        params![id, task, agent, format!("2026-11-{:02}T12:00:00Z", day + 1)],
    )
    .unwrap();
}

fn cost_bot_run(c: &Connection, id: i64, day: i64) {
    c.execute(
        "INSERT INTO bot_runs (id, bot_id, agent, mode, session_id, claim, dispatcher, generation,
           started_at, ended_at, log_path)
         VALUES (?1, 1, 'claude', 'resume', 'b', 'c', 'd', 'g', '2026-11-01T00:00:00Z', ?2, 'x')",
        params![id, format!("2026-11-{:02}T12:00:00Z", day + 1)],
    )
    .unwrap();
}

/// Eight runs: alpha/beta tasks, a routine and a bot, on two agents and two models,
/// with an unknown run and a never-recorded run among them.
fn cost_fixture(c: &Connection) {
    task(c, 1, "done");
    task(c, 2, "escalated");
    task(c, 3, "done");
    c.execute(
        "UPDATE tasks SET labels = CASE id WHEN 2 THEN '[\"beta\"]' ELSE '[\"alpha\"]' END",
        [],
    )
    .unwrap();
    c.execute(
        "INSERT INTO events (task_id, at, actor, kind, to_value)
         VALUES (1, '2026-11-01T00:00:00Z', 'a', 'workload', 'feature'),
                (2, '2026-11-01T00:00:00Z', 'a', 'workload', 'bugfix')",
        [],
    )
    .unwrap();
    c.execute(
        "INSERT INTO routines (id, config, enabled, next_at, created_at, updated_at)
         VALUES (1, '{\"name\":\"nightly\"}', 1, 0, 'd', 'd')",
        [],
    )
    .unwrap();
    c.execute(
        "INSERT INTO routine_occurrences (routine_id, identity, task_id, snapshot, created_at)
         VALUES (1, 'i', 3, '{}', 'd')",
        [],
    )
    .unwrap();
    c.execute(
        "INSERT INTO bots (id, name, identity, conduct, notes,
           nudge_after_seconds, state, created_at, updated_at, labels, node)
         VALUES (1, 'axe', '', '', '', 600, 'active', 'd', 'd', '[\"ops\"]','node:default')",
        [],
    )
    .unwrap();
    cost_run(c, 1, 1, "alpha", "claude", 0);
    cost_run(c, 2, 1, "alpha", "codex", 1);
    cost_run(c, 3, 2, "beta", "claude", 1);
    cost_run(c, 4, 2, "beta", "claude", 2);
    cost_run(c, 5, 3, "alpha", "claude", 2);
    cost_run(c, 6, 3, "alpha", "claude", 3);
    cost_bot_run(c, 1, 3);
    cost_bot_run(c, 2, 3);
    record(c, 1, &known("s1", &[("m1", totals(10, 1.0))]));
    record(
        c,
        2,
        &known("s2", &[("m1", totals(20, 2.0)), ("m2", totals(5, 0.5))]),
    );
    record(c, 3, &Parsed::unknown(usage::NO_RESULT));
    record(c, 4, &known("s4", &[("m2", totals(7, 4.0))]));
    record(c, 5, &known("s5", &[("m1", totals(3, 8.0))]));
    usage::record(c, "bot", 1, &known("s7", &[("m1", totals(9, 16.0))]), "t").unwrap();
    usage::record(c, "bot", 2, &Parsed::unknown(usage::NO_RESULT), "t").unwrap();
}

const WINDOW_END: i64 = DAY0 + 5 * 86_400;

fn filtered(c: &Connection, query: CostQuery) -> Value {
    usage::cost_stats(c, DAY0, WINDOW_END, Some(1), &query).unwrap()
}

fn cost_of(s: &Value) -> f64 {
    s["total"]["cost"].as_f64().unwrap()
}

/// Every total, table, series and coverage figure describes the same runs.
fn assert_consistent(s: &Value) {
    let total = &s["total"];
    assert_eq!(total["runs"], s["coverage"]["runs"]);
    assert_eq!(total["unknown_runs"], s["coverage"]["unknown"]);
    let reasons: i64 = s["coverage"]["unknown_reasons"]
        .as_object()
        .unwrap()
        .values()
        .map(|v| v.as_i64().unwrap())
        .sum();
    assert_eq!(reasons, total["unknown_runs"].as_i64().unwrap());
    let add = |rows: &Value, k: &str| -> f64 {
        rows.as_array()
            .unwrap()
            .iter()
            .map(|r| r[k].as_f64().unwrap())
            .sum()
    };
    for group in usage::BREAKDOWNS {
        let rows = &s["breakdowns"][group];
        let additive = !usage::NON_ADDITIVE.contains(&group);
        assert_eq!(s["additive"][group], additive, "{group}");
        if total["runs"] == 0 {
            assert!(rows.is_null(), "{group}");
            continue;
        }
        if !additive {
            continue;
        }
        assert!((add(rows, "cost") - cost_of(s)).abs() < 1e-9, "{group}");
        for k in ["runs", "known_runs", "unknown_runs", "input"] {
            assert_eq!(add(rows, k), total[k].as_f64().unwrap(), "{group} {k}");
        }
    }
    let buckets = &s["series"]["buckets"];
    assert!((add(buckets, "cost") - cost_of(s)).abs() < 1e-9);
    for k in ["runs", "known_runs", "unknown_runs", "input"] {
        assert_eq!(add(buckets, k), total[k].as_f64().unwrap(), "series {k}");
    }
}

#[test]
fn an_unfiltered_report_is_unchanged() {
    let (_d, c) = open();
    cost_fixture(&c);
    let golden: Value =
        serde_json::from_str(include_str!("fixtures/cost_stats_no_filter.json")).unwrap();
    assert_eq!(filtered(&c, CostQuery::default()), golden);
}

#[test]
fn each_filter_narrows_every_figure_alike() {
    let (_d, c) = open();
    cost_fixture(&c);
    let q = CostQuery::default;
    // (query, runs, unknown runs, cost)
    let cases: Vec<(CostQuery, i64, i64, f64)> = vec![
        (
            CostQuery {
                label: Some("alpha"),
                ..q()
            },
            4,
            1,
            11.5,
        ),
        (
            CostQuery {
                label: Some("beta"),
                ..q()
            },
            2,
            1,
            4.0,
        ),
        (
            CostQuery {
                source: Some("bot"),
                ..q()
            },
            2,
            1,
            16.0,
        ),
        (
            CostQuery {
                source: Some("routine"),
                ..q()
            },
            2,
            1,
            8.0,
        ),
        (
            CostQuery {
                source: Some("one-off task"),
                ..q()
            },
            4,
            1,
            7.5,
        ),
        (
            CostQuery {
                bot: Some("axe"),
                ..q()
            },
            2,
            1,
            16.0,
        ),
        (
            CostQuery {
                routine: Some("nightly"),
                ..q()
            },
            2,
            1,
            8.0,
        ),
        (
            CostQuery {
                agent: Some("codex"),
                ..q()
            },
            1,
            0,
            2.5,
        ),
        (
            CostQuery {
                workload: Some("feature"),
                ..q()
            },
            2,
            0,
            3.5,
        ),
        (
            CostQuery {
                workload: Some("bot"),
                ..q()
            },
            2,
            1,
            16.0,
        ),
        (
            CostQuery {
                label: Some("nope"),
                ..q()
            },
            0,
            0,
            0.0,
        ),
    ];
    for (query, runs, unknown, cost) in cases {
        let s = filtered(&c, query);
        assert_eq!(s["total"]["runs"], runs, "{cost}");
        assert_eq!(s["total"]["unknown_runs"], unknown, "{cost}");
        assert_eq!(cost_of(&s), cost);
        assert_consistent(&s);
    }
}

#[test]
fn a_filter_with_several_values_keeps_runs_matching_any() {
    let (_d, c) = open();
    cost_fixture(&c);
    let q = CostQuery::default;
    // (query, runs, unknown runs, cost): the sum of each value's own figures.
    let cases: Vec<(CostQuery, i64, i64, f64)> = vec![
        (
            CostQuery {
                source: Some("bot,routine"),
                ..q()
            },
            4,
            2,
            24.0,
        ),
        (
            CostQuery {
                workload: Some("feature,bot"),
                ..q()
            },
            4,
            1,
            19.5,
        ),
        (
            CostQuery {
                label: Some("alpha,nope"),
                ..q()
            },
            4,
            1,
            11.5,
        ),
    ];
    for (query, runs, unknown, cost) in cases {
        let s = filtered(&c, query);
        assert_eq!(s["total"]["runs"], runs, "{cost}");
        assert_eq!(s["total"]["unknown_runs"], unknown, "{cost}");
        assert_eq!(cost_of(&s), cost);
        assert_consistent(&s);
    }
}

#[test]
fn filters_combine() {
    let (_d, c) = open();
    cost_fixture(&c);
    let s = filtered(
        &c,
        CostQuery {
            label: Some("alpha"),
            agent: Some("claude"),
            source: Some("one-off task"),
            ..Default::default()
        },
    );
    assert_eq!(s["total"]["runs"], 1);
    assert_eq!(cost_of(&s), 1.0);
    assert_consistent(&s);
    let none = filtered(
        &c,
        CostQuery {
            label: Some("beta"),
            agent: Some("codex"),
            ..Default::default()
        },
    );
    assert_eq!(none["total"]["runs"], 0);
    assert_consistent(&none);
}

#[test]
fn a_model_filter_keeps_that_models_spend_and_unknown_runs() {
    let (_d, c) = open();
    cost_fixture(&c);
    let s = filtered(
        &c,
        CostQuery {
            model: Some("m2"),
            ..Default::default()
        },
    );
    // Run 2 keeps only its m2 half; runs with known usage and no m2 drop out.
    assert_eq!(cost_of(&s), 4.5);
    assert_eq!(s["total"]["input"], 12);
    assert_eq!(s["total"]["known_runs"], 2);
    assert_eq!(s["total"]["unknown_runs"], 3, "unknown, not dropped");
    assert_eq!(s["coverage"]["unknown_reasons"]["no_result"], 2);
    assert_consistent(&s);
    let rows = s["breakdowns"]["model"].as_array().unwrap();
    let keys: Vec<_> = rows.iter().map(|r| r["key"].as_str().unwrap()).collect();
    assert_eq!(keys, ["m2", "unknown"]);
    let only = filtered(
        &c,
        CostQuery {
            model: Some("unknown"),
            ..Default::default()
        },
    );
    assert_eq!(only["total"]["known_runs"], 0);
    assert_eq!(only["total"]["unknown_runs"], 3);
    assert_eq!(cost_of(&only), 0.0);
    assert_consistent(&only);
}

#[test]
fn unknown_runs_stay_unknown_under_a_filter() {
    let (_d, c) = open();
    cost_fixture(&c);
    let s = filtered(
        &c,
        CostQuery {
            label: Some("beta"),
            ..Default::default()
        },
    );
    assert_eq!(s["total"]["unknown_runs"], 1);
    let day1 = &s["series"]["buckets"][1];
    assert_eq!(day1["unknown_runs"], 1);
    assert_eq!(day1["known_runs"], 0);
    assert_eq!(day1["splits"], json!({}), "no zero-cost split for it");
}

#[test]
fn filters_do_not_move_where_usage_data_begins() {
    let (_d, c) = open();
    cost_fixture(&c);
    let s = filtered(
        &c,
        CostQuery {
            bot: Some("axe"),
            ..Default::default()
        },
    );
    assert_eq!(s["series"]["first_known"], DAY0 + 12 * 3600);
}

#[test]
fn every_breakdown_sums_to_the_filtered_total() {
    let (_d, c) = open();
    cost_fixture(&c);
    for label in [None, Some("alpha")] {
        for breakdown in usage::BREAKDOWNS {
            let s = filtered(
                &c,
                CostQuery {
                    label,
                    breakdown: Some(breakdown),
                    ..Default::default()
                },
            );
            let series: f64 = s["series"]["buckets"]
                .as_array()
                .unwrap()
                .iter()
                .flat_map(|b| b["splits"][breakdown].as_object())
                .flat_map(|m| m.values())
                .map(|v| v.as_f64().unwrap())
                .sum();
            assert!((series - cost_of(&s)).abs() < 1e-9, "{breakdown}");
            assert_consistent(&s);
        }
    }
}

#[test]
fn filter_options_list_the_period_whatever_is_selected() {
    let (_d, c) = open();
    cost_fixture(&c);
    let s = filtered(
        &c,
        CostQuery {
            label: Some("beta"),
            options: true,
            ..Default::default()
        },
    );
    let o = &s["filter_options"];
    assert_eq!(o["label"], json!(["alpha", "beta", "ops"]));
    assert_eq!(o["source"], json!(["bot", "one-off task", "routine"]));
    assert_eq!(o["bot"], json!(["axe"]), "no 'not a bot' placeholder");
    assert_eq!(o["routine"], json!(["nightly"]));
    assert_eq!(o["agent"], json!(["claude", "codex"]));
    assert_eq!(o["model"], json!(["m1", "m2", "unknown"]));
    assert_eq!(o["workload"], json!(["bot", "bugfix", "feature", "unset"]));
    assert!(filtered(&c, CostQuery::default())["filter_options"].is_null());
}

#[test]
fn the_cost_endpoint_applies_filters_and_rejects_bad_breakdowns() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    cost_fixture(&db::open(&srv.db).unwrap());
    let get = |extra: &str| {
        srv.request(&format!(
            "/api/stats/cost?since=2026-11-01T00:00:00Z&until=2026-11-06T00:00:00Z&step_days=1{extra}"
        ))
        .call()
        .map_err(|e| matches!(e, ureq::Error::Status(400, _)))
    };
    let s: Value = get("&source=one-off%20task&label=alpha&breakdown=agent&options=1")
        .unwrap()
        .into_json()
        .unwrap();
    assert_eq!(s["total"]["runs"], 2);
    assert_eq!(cost_of(&s), 3.5);
    assert_eq!(
        s["series"]["buckets"][1]["splits"]["agent"]["codex"].as_f64(),
        Some(2.5)
    );
    assert_eq!(s["filter_options"]["label"][2], "ops");
    assert_eq!(get("&breakdown=project").err(), Some(true));
    assert_eq!(get("&breakdown=nope").err(), Some(true));
    let local: Value = get("&tz=Asia%2FTaipei").unwrap().into_json().unwrap();
    assert_eq!(local["series"]["buckets"].as_array().unwrap().len(), 5);
    assert_eq!(get("&tz=Mars%2FOlympus").err(), Some(true));
    // Reused as is, and never for another request.
    let again: Value = get("&tz=Asia%2FTaipei").unwrap().into_json().unwrap();
    assert_eq!(again, local);
    let bots: Value = get("&tz=Asia%2FTaipei&source=bot")
        .unwrap()
        .into_json()
        .unwrap();
    assert_eq!(
        (&local["total"]["runs"], &bots["total"]["runs"]),
        (&json!(8), &json!(2))
    );
}

#[test]
fn owner_counts_each_run_once_under_one_bot() {
    assert_eq!(usage::owner_bot(Some("axe"), Some("bot:other")), "axe");
    assert_eq!(usage::owner_bot(None, Some("bot:axe")), "axe");
    assert_eq!(usage::owner_bot(None, Some("haojr")), usage::NO_BOT);
    assert_eq!(usage::owner_bot(None, Some("bot:")), usage::NO_BOT);
    assert_eq!(usage::owner_bot(None, None), usage::NO_BOT);

    let (_d, c) = open();
    cost_fixture(&c);
    // Task 1 is bot axe's, task 2 a person's, task 3 nobody's.
    c.execute("UPDATE tasks SET owner='bot:axe' WHERE id=1", [])
        .unwrap();
    c.execute("UPDATE tasks SET owner='haojr' WHERE id=2", [])
        .unwrap();
    let s = filtered(&c, CostQuery::default());
    assert_consistent(&s);
    let rows: Vec<(String, i64, i64, f64)> = s["breakdowns"]["owner"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| {
            (
                r["key"].as_str().unwrap().to_owned(),
                r["runs"].as_i64().unwrap(),
                r["unknown_runs"].as_i64().unwrap(),
                r["cost"].as_f64().unwrap(),
            )
        })
        .collect();
    // axe: its two bot runs (16.0 and unknown) and task 1's runs (1.0, 2.5).
    // no bot: tasks 2 and 3 (unknown, 4.0, 8.0 and a never-recorded run).
    assert_eq!(
        rows,
        vec![
            ("axe".to_owned(), 4, 1, 19.5),
            (usage::NO_BOT.to_owned(), 4, 2, 12.0),
        ]
    );
    // The install total is the sum of the bot splits.
    assert_eq!(s["total"]["runs"], 8);
    assert_eq!(cost_of(&s), 31.5);
}

fn moved(c: &Connection, task: i64, at: &str, from: &str, to: &str) {
    c.execute(
        "INSERT INTO events (task_id, at, actor, kind, from_value, to_value)
         VALUES (?1, ?2, 'a', 'state', ?3, ?4)",
        params![task, at, from, to],
    )
    .unwrap();
}

#[test]
fn cost_per_run_and_per_task_split_by_model_and_runtime() {
    let (_d, c) = open();
    // Task 1 finishes on day 2; one of its runs ended before the window.
    task(&c, 1, "done");
    cost_run(&c, 1, 1, "p", "claude", 0);
    cost_run(&c, 2, 1, "p", "codex", 1);
    cost_run(&c, 3, 1, "p", "claude", 2);
    record(&c, 1, &known("s1", &[("m1", totals(1, 1.0))]));
    record(
        &c,
        2,
        &known("s2", &[("m1", totals(1, 2.0)), ("m2", totals(1, 0.5))]),
    );
    record(&c, 3, &Parsed::unknown(usage::NO_RESULT));
    moved(&c, 1, "2026-11-03T08:00:00Z", "in_progress", "done");
    // Task 2 finishes on day 2 with only an unknown run.
    task(&c, 2, "done");
    cost_run(&c, 4, 2, "p", "claude", 2);
    moved(&c, 2, "2026-11-03T09:00:00Z", "in_progress", "done");
    // Task 3 is reopened: its last move to done (day 3) counts.
    task(&c, 3, "done");
    cost_run(&c, 5, 3, "p", "claude", 3);
    record(&c, 5, &known("s5", &[("m2", totals(1, 4.0))]));
    moved(&c, 3, "2026-11-02T08:00:00Z", "in_progress", "done");
    moved(&c, 3, "2026-11-03T10:00:00Z", "done", "pending");
    moved(&c, 3, "2026-11-04T08:00:00Z", "in_progress", "done");
    // Task 4 is not done now; task 5 finished before the window.
    task(&c, 4, "escalated");
    cost_run(&c, 6, 4, "p", "claude", 1);
    record(&c, 6, &known("s6", &[("m1", totals(1, 8.0))]));
    moved(&c, 4, "2026-11-02T08:00:00Z", "in_progress", "done");
    moved(&c, 4, "2026-11-02T09:00:00Z", "done", "escalated");
    task(&c, 5, "done");
    cost_run(&c, 7, 5, "p", "claude", 0);
    record(&c, 7, &known("s7", &[("m1", totals(1, 16.0))]));
    moved(&c, 5, "2026-11-01T13:00:00Z", "in_progress", "done");

    let (since, until) = (DAY0 + 86_400, DAY0 + 4 * 86_400);
    let s = usage::cost_stats(&c, since, until, Some(1), &CostQuery::default()).unwrap();
    // Runs before the window stay out of every run figure.
    assert_eq!(s["total"]["runs"], 5);
    let b = s["series"]["buckets"].as_array().unwrap();
    assert_eq!(b.len(), 3);
    // Run 2 counts once, at its whole cost, under its costlier model.
    assert_eq!(
        b[0]["per_run"],
        json!({
            "model": {"m1": {"cost": 10.5, "n": 2}},
            "agent": {"codex": {"cost": 2.5, "n": 1}, "claude": {"cost": 8.0, "n": 1}},
        })
    );
    assert_eq!(b[1]["per_run"], json!({}), "unknown runs are left out");
    // Day 2: task 1 at all its known runs (3.5), task 2 only as unknown.
    assert_eq!(
        b[1]["per_task"],
        json!({
            "tasks": 1,
            "cost": 3.5,
            "unknown_runs": 2,
            "unknown_tasks": 1,
            "splits": {
                "model": {"m1": {"cost": 3.5, "n": 1}},
                "agent": {"codex": {"cost": 3.5, "n": 1}},
            },
        })
    );
    assert_eq!(b[2]["per_task"]["tasks"], 1);
    assert_eq!(b[2]["per_task"]["cost"].as_f64(), Some(4.0));
    assert_eq!(
        b[2]["per_task"]["splits"]["agent"],
        json!({"claude": {"cost": 4.0, "n": 1}})
    );
    assert_eq!(
        b[0]["per_task"]["tasks"], 0,
        "task 4 is not done, task 5 before"
    );

    // A filter keeps only matching runs, in both series.
    let claude = usage::cost_stats(
        &c,
        since,
        until,
        Some(1),
        &CostQuery {
            agent: Some("claude"),
            ..Default::default()
        },
    )
    .unwrap();
    let b = claude["series"]["buckets"].as_array().unwrap();
    assert_eq!(b[1]["per_task"]["cost"].as_f64(), Some(1.0));
    assert_eq!(
        b[1]["per_task"]["splits"]["agent"],
        json!({"claude": {"cost": 1.0, "n": 1}})
    );
    // Without a series nothing reaches outside the window.
    let plain = usage::cost_stats(&c, since, until, None, &CostQuery::default()).unwrap();
    assert_eq!(plain["total"], s["total"]);
    assert_eq!(plain["finished"], s["finished"]);
}

/// Moves run `id`'s start, the time its tokens are priced at.
fn started(c: &Connection, id: i64, at: &str) {
    c.execute("UPDATE runs SET started_at=?2 WHERE id=?1", params![id, at])
        .unwrap();
}

fn near(got: Option<f64>, want: f64) {
    let got = got.unwrap();
    assert!((got - want).abs() < 1e-12, "{got} != {want}");
}

/// Per million: input, cached, cache write, output.
fn priced(t: &Totals, p: (f64, f64, f64, f64)) -> f64 {
    (t.input as f64 * p.0
        + t.cache_read as f64 * p.1
        + t.cache_write as f64 * p.2
        + t.output as f64 * p.3)
        / 1e6
}

const FLASH_OFF_PEAK: (f64, f64, f64, f64) = (0.15, 0.003, 0.15, 0.60);
const FLASH_PEAK: (f64, f64, f64, f64) = (0.30, 0.006, 0.30, 1.20);

#[test]
fn the_price_table_prices_by_provider_model_and_time_window() {
    let at = |s: &str| chrono::DateTime::parse_from_rfc3339(s).unwrap().timestamp();
    let flash = |s: &str| usage::price_at("deepseek/deepseek-flash", at(s)).unwrap();
    let off = flash("2026-11-28T02:00:00Z"); // Saturday: no peak at weekends
    assert_eq!((off.input, off.cached, off.output), (0.15, 0.003, 0.60));
    for peak in [
        "2026-11-30T01:00:00Z",
        "2026-11-30T03:59:59Z",
        "2026-12-04T06:00:00Z",
        "2026-12-04T09:59:00Z",
    ] {
        let p = flash(peak);
        assert_eq!((p.input, p.cached, p.output), (0.30, 0.006, 1.20), "{peak}");
    }
    for off_peak in [
        "2026-11-30T00:59:59Z",
        "2026-11-30T04:00:00Z",
        "2026-11-30T05:30:00Z",
        "2026-11-30T10:00:00Z",
        "2026-11-29T02:00:00Z",
    ] {
        assert_eq!(flash(off_peak), off, "{off_peak}");
    }
    // Claude Code's 1M-context suffix is not part of the model.
    assert_eq!(
        usage::price_at("deepseek/deepseek-flash[1m]", at("2026-11-30T02:00:00Z")),
        Some(flash("2026-11-30T02:00:00Z"))
    );
    assert!(
        usage::price_at("deepseek-flash", 0).is_none(),
        "keyed provider/model"
    );
    assert!(usage::price_at("acme/unknown", 0).is_none());
    // Codex prices through the same table, unchanged.
    assert_eq!(
        usage::openai_price("gpt-6-astra"),
        usage::price_at("openai/gpt-6-astra", at("2026-11-30T02:00:00Z"))
    );
    assert_eq!(usage::openai_price("gpt-6-astra").unwrap().input, 10.0);
}

/// Gemini API Standard prices (aistudio.google.com/docs/pricing, 2026-12-02),
/// the Flash rows doubling from 2027-01-01 as announced; an `agy` slug or
/// label is priced as its Gemini API model.
#[test]
fn gemini_models_are_priced_from_googles_table() {
    let at = |s: &str| chrono::DateTime::parse_from_rfc3339(s).unwrap().timestamp();
    let p = |k: &str, t: &str| {
        let p = usage::price_at(k, at(t)).unwrap();
        (p.input, p.cached, p.cache_write, p.output)
    };
    let now = "2026-12-02T00:00:00Z";
    assert_eq!(p("google/gemini-4-neon", now), (3.00, 0.15, 3.00, 15.00));
    assert_eq!(p("google/gemini-4-carbon", now), (4.00, 0.20, 4.00, 20.00));
    assert_eq!(
        p("google/gemini-4-hydrogen", now),
        (1.50, 0.075, 1.50, 7.50)
    );
    assert_eq!(
        p("google/gemini-3.5-flash-lite", now),
        (0.30, 0.03, 0.30, 2.50)
    );
    for m in ["google/gemini-3.8-flash", "google/gemini-3.6-flash"] {
        assert_eq!(p(m, "2026-12-31T23:59:59Z"), (0.75, 0.075, 0.75, 3.75));
        assert_eq!(p(m, "2027-01-01T00:00:00Z"), (1.50, 0.15, 1.50, 7.50));
    }
    // The Gemini 4 rows keep one price.
    assert_eq!(
        p("google/gemini-4-neon", "2027-06-01T00:00:00Z"),
        p("google/gemini-4-neon", now)
    );
    for (slug, key) in [
        ("gemini-4-neon-high", "google/gemini-4-neon"),
        ("gemini-4-hydrogen-xhigh", "google/gemini-4-hydrogen"),
        ("gemini-3.8-flash-low", "google/gemini-3.8-flash"),
        ("gemini-3.8-flash", "google/gemini-3.8-flash"),
        ("Gemini 4 Neon (High)", "google/gemini-4-neon"),
        ("Gemini 4 Hydrogen", "google/gemini-4-hydrogen"),
        (
            "gemini-pro-orchestrator-neon",
            "google/gemini-pro-orchestrator-neon",
        ),
    ] {
        assert_eq!(usage::antigravity_model(slug), key, "{slug}");
    }
    assert!(usage::price_at("google/gemini-pro-orchestrator-neon", 0).is_none());
}

/// Models that ran at $0 before they had a row (task 4213): Codex on
/// gpt-6.3-astra (developers.openai.com/api/docs/pricing, 2026-12-21) and
/// Claude Sonnet 5.5 through Antigravity, at Anthropic's Claude API prices
/// (platform.claude.com/docs/en/about-claude/pricing, 2026-12-21).
#[test]
fn gpt_6_3_astra_and_sonnet_on_antigravity_are_priced() {
    let p = |k: &str| {
        let p = usage::price_at(k, 0).unwrap();
        (p.input, p.cached, p.cache_write, p.output)
    };
    assert_eq!(p("openai/gpt-6.3-astra"), (8.00, 0.40, 10.00, 40.00));
    assert_eq!(
        usage::openai_price("gpt-6.3-astra"),
        usage::price_at("openai/gpt-6.3-astra", 0)
    );
    assert_eq!(
        usage::antigravity_model("claude-sonnet-5-5"),
        "google/claude-sonnet-5-5"
    );
    assert_eq!(p("google/claude-sonnet-5-5"), (2.00, 0.10, 2.50, 10.00));
    // An Antigravity run on it is priced when the server records it.
    let (_d, c) = open();
    seed_runs(&c, 1);
    started(&c, 1, "2026-12-21T00:00:00Z");
    let m = "google/claude-sonnet-5-5";
    record(&c, 1, &known("s", &[(m, totals(1_000, 0.0))]));
    near(
        row(&c, 1, m).2,
        priced(&totals(1_000, 0.0), (2.00, 0.10, 2.50, 10.00)),
    );
    assert!(stats(&c)["total"].get("unpriced_runs").is_none());
}

/// A model with tokens but no price is "unpriced": counted per run in every
/// row it touches and in coverage, so a zero cost never reads as $0.
#[test]
fn a_model_with_no_price_is_counted_unpriced_not_zero() {
    let (_d, c) = open();
    seed_runs(&c, 3);
    record(&c, 1, &known("s1", &[("m1", totals(10, 1.0))]));
    // A run on a model nothing prices, and one that mixes it with a priced one.
    record(&c, 2, &known("s2", &[("acme/new", totals(10, 0.0))]));
    record(
        &c,
        3,
        &known(
            "s3",
            &[("m1", totals(5, 2.0)), ("acme/new", totals(5, 0.0))],
        ),
    );
    assert!(usage::unpriced(&totals(10, 0.0)));
    assert!(!usage::unpriced(&totals(10, 1.0)));
    assert!(
        !usage::unpriced(&Totals::default()),
        "no tokens is no spend"
    );
    let s = stats(&c);
    assert_eq!(s["total"]["cost"].as_f64(), Some(3.0));
    assert_eq!(s["total"]["unpriced_runs"], 2, "{s}");
    assert_eq!(s["coverage"]["unpriced"], 2, "{s}");
    let model = |k: &str| {
        s["breakdowns"]["model"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["key"] == k)
            .unwrap()
            .clone()
    };
    let new = model("acme/new");
    assert_eq!(new["cost"].as_f64(), Some(0.0));
    assert_eq!(new["unpriced_runs"], 2, "{new}");
    assert!(model("m1").get("unpriced_runs").is_none());
    // A run-level row counts the run once.
    let agent = &s["breakdowns"]["agent"][0];
    assert_eq!(agent["unpriced_runs"], 2, "{agent}");
}

/// An Antigravity run is priced by hand from its steps' tokens: input
/// without the cached ones, cached reads, output with thinking.
#[test]
fn an_antigravity_run_is_priced_as_its_gemini_model() {
    let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/antigravity");
    let u = usage::parse_antigravity(std::path::Path::new(&format!(
        "{dir}/antigravity-run.jsonl"
    )));
    let (model, t) = u.models.iter().next().unwrap();
    assert_eq!(model, "google/gemini-3.8-flash");
    let (_d, c) = open();
    seed_runs(&c, 1);
    started(&c, 1, "2026-12-02T23:00:00Z");
    record(&c, 1, &u);
    let want = (t.input as f64 * 0.75 + t.cache_read as f64 * 0.075 + t.output as f64 * 3.75) / 1e6;
    assert!(want > 0.0);
    near(row(&c, 1, model).2, want);
}

#[test]
fn a_model_with_no_tool_cost_is_priced_per_run_at_its_own_window() {
    let (_d, c) = open();
    seed_runs(&c, 3);
    started(&c, 1, "2026-11-28T02:00:00Z"); // Saturday, off-peak
    started(&c, 2, "2026-11-30T02:30:00Z"); // Monday, peak
    started(&c, 3, "2026-11-30T04:00:00Z"); // Monday, off-peak again
    let m = "deepseek/deepseek-flash";
    for (id, input) in [(1, 10_000), (2, 25_000), (3, 40_000)] {
        record(&c, id, &known("s", &[(m, totals(input, 0.0))]));
    }
    let delta = totals(15_000, 0.0);
    near(
        row(&c, 1, m).2,
        priced(&totals(10_000, 0.0), FLASH_OFF_PEAK),
    );
    near(row(&c, 2, m).2, priced(&delta, FLASH_PEAK));
    near(row(&c, 3, m).2, priced(&delta, FLASH_OFF_PEAK));
    // A peak run's tokens cost twice an off-peak run's.
    let (peak, off) = (row(&c, 2, m).2.unwrap(), row(&c, 3, m).2.unwrap());
    assert!((peak - 2.0 * off).abs() < 1e-12);
    assert_eq!(row(&c, 3, m).0, "known", "a cheaper window is no reset");
    // Every view sums the priced deltas.
    let s = stats(&c);
    let want = priced(&totals(10_000, 0.0), FLASH_OFF_PEAK)
        + priced(&delta, FLASH_PEAK)
        + priced(&delta, FLASH_OFF_PEAK);
    assert!(
        (s["total"]["cost"].as_f64().unwrap() - want).abs() < 1e-9,
        "{s}"
    );
}

#[test]
fn the_tools_own_cost_comes_first() {
    let (_d, c) = open();
    seed_runs(&c, 2);
    started(&c, 1, "2026-11-30T02:00:00Z");
    started(&c, 2, "2026-11-30T03:00:00Z");
    let m = "deepseek/deepseek-flash";
    record(&c, 1, &known("s", &[(m, totals(10_000, 0.25))]));
    record(&c, 2, &known("s", &[(m, totals(20_000, 0.75))]));
    assert_eq!(row(&c, 1, m).2, Some(0.25));
    assert_eq!(row(&c, 2, m).2, Some(0.5));
    // A model in no row stays at $0, its tokens kept.
    run(&c, 3, 1, ENDED, "x");
    record(&c, 3, &known("t", &[("acme/big", totals(10_000, 0.0))]));
    assert_eq!(
        row(&c, 3, "acme/big"),
        ("known".into(), Some(10_000), Some(0.0))
    );
}

#[test]
fn claude_code_on_a_provider_is_priced_from_the_table() {
    // Claude Code on DeepSeek reports a made-up `costUSD` with
    // `costBasis: "unknown"`: no cost, until axe's table prices it.
    let p = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/claude-provider/deepseek-ok.jsonl");
    let u = LogFormat::Claude.usage(&p, &[]);
    assert_eq!(u.cost_basis["deepseek-flash"], "unknown");
    assert_eq!(u.models["deepseek-flash"].cost, 0.0);
    // The same run on Anthropic's login is left as is.
    assert_eq!(u.clone().on_provider(None), u);
    let u = u.on_provider(Some("deepseek"));
    let m = "deepseek/deepseek-flash";
    assert_eq!(u.models.keys().collect::<Vec<_>>(), [m]);
    assert_eq!(u.cost_basis[m], "unknown");
    let (_d, c) = open();
    seed_runs(&c, 1);
    started(&c, 1, "2026-12-01T07:00:00Z"); // Tuesday, peak
    record(&c, 1, &u);
    near(row(&c, 1, m).2, priced(&u.models[m], FLASH_PEAK));

    // `[1m]` and the plain tier are one model; a provider prefix is kept.
    let both = known(
        "s",
        &[
            ("deepseek-flash[1m]", totals(10, 0.0)),
            ("deepseek-flash", totals(5, 0.0)),
            ("deepseek/deepseek-v4-pro", totals(1, 0.0)),
        ],
    )
    .on_provider(Some("deepseek"));
    assert_eq!(
        both.models.keys().collect::<Vec<_>>(),
        ["deepseek/deepseek-flash", "deepseek/deepseek-v4-pro"]
    );
    assert_eq!(both.models["deepseek/deepseek-flash"].input, 15);
}

/// Claude Code on OpenRouter: the model has no table row and Claude's own
/// figure is not trusted, so the node prices it at OpenRouter's own price
/// (`provider::ModelPrices`); each resumed run's delta keeps its share.
#[test]
fn claude_code_on_openrouter_is_priced_at_openrouters_price() {
    let m = "openrouter/deepseek/deepseek-v4.1-flash";
    // OpenRouter's `data.pricing` for the model on 20261202: no cache write.
    let price = usage::catalog_price(&json!({
        "prompt": "0.000000051", "completion": "0.000000567",
        "input_cache_read": "0.000000018"
    }))
    .unwrap();
    let per_m = (0.051, 0.018, 0.051, 0.567);
    let mut asked = vec![];
    let run = |input: i64, asked: &mut Vec<String>| {
        known("s", &[("deepseek/deepseek-v4.1-flash", totals(input, 0.0))])
            .on_provider(Some("openrouter"))
            .priced_by(Some("openrouter"), |k| {
                asked.push(k.to_string());
                Some(price)
            })
    };
    let (u1, u2) = (run(10_000, &mut asked), run(30_000, &mut asked));
    assert_eq!(asked, [m, m]);
    let (_d, c) = open();
    seed_runs(&c, 2);
    started(&c, 1, "2026-12-01T07:00:00Z");
    started(&c, 2, "2026-12-01T08:00:00Z");
    record(&c, 1, &u1);
    record(&c, 2, &u2);
    near(row(&c, 1, m).2, priced(&totals(10_000, 0.0), per_m));
    near(row(&c, 2, m).2, priced(&totals(20_000, 0.0), per_m));
    assert!(row(&c, 1, m).2.unwrap() > 0.0);

    // A table row, a trusted figure and another provider are never looked up.
    let mut asked = 0;
    let other = known(
        "t",
        &[
            ("deepseek-flash", totals(10, 0.0)),
            ("deepseek/deepseek-v4-pro", totals(10, 0.0)),
        ],
    )
    .on_provider(Some("deepseek"))
    .priced_by(Some("deepseek"), |_| {
        asked += 1;
        None
    });
    let mine = known("t", &[("anthropic/claude-opus-5.5", totals(10, 0.3))])
        .on_provider(Some("openrouter"))
        .priced_by(Some("openrouter"), |_| {
            asked += 1;
            None
        });
    let none = known("t", &[("claude-opus-5-5", totals(10, 0.0))]).priced_by(None, |_| {
        asked += 1;
        None
    });
    assert_eq!(asked, 0);
    assert_eq!(other.models["deepseek/deepseek-flash"].cost, 0.0);
    assert_eq!(
        mine.models["openrouter/anthropic/claude-opus-5.5"].cost,
        0.3
    );
    assert_eq!(none.models["claude-opus-5-5"].cost, 0.0);
    // No price found: the tokens stay, at $0 as before.
    let unpriced = known("t", &[("x/y", totals(10, 0.0))])
        .on_provider(Some("openrouter"))
        .priced_by(Some("openrouter"), |_| None);
    assert_eq!(unpriced.models["openrouter/x/y"].cost, 0.0);
}

#[test]
fn a_catalog_price_is_per_token_in_usd() {
    let p = usage::catalog_price(&json!({
        "prompt": "0.000004", "completion": "0.00002",
        "input_cache_read": "0.0000002", "input_cache_write": "0.000005",
        "overrides": [{"min_prompt_tokens": 200000, "prompt": "0.000008"}]
    }))
    .unwrap();
    let close = |a: f64, b: f64| assert!((a - b).abs() < 1e-9, "{a} != {b}");
    close(p.input, 4.0);
    close(p.output, 20.0);
    close(p.cached, 0.2);
    close(p.cache_write, 5.0);
    // Free, missing or negative ("-1": a router with no fixed price).
    assert_eq!(
        usage::catalog_price(&json!({"prompt": "0", "completion": "0"}))
            .map(|p| p.input + p.output),
        Some(0.0)
    );
    assert!(usage::catalog_price(&json!({"prompt": "-1", "completion": "-1"})).is_none());
    assert!(usage::catalog_price(&json!({"prompt": "0.1"})).is_none());
    assert!(usage::catalog_price(&Value::Null).is_none());
}

#[test]
fn claude_list_cost_is_trusted_and_others_are_not() {
    let d = tempfile::tempdir().unwrap();
    let p = d.path().join("run.log");
    let result = |basis: Option<&str>| {
        let mut m = json!({"inputTokens":10,"outputTokens":1,"costUSD":0.5});
        if let Some(b) = basis {
            m["costBasis"] = json!(b);
        }
        json!({"type":"result","session_id":"s","num_turns":1,"modelUsage":{"claude-opus-5-5":m}})
            .to_string()
    };
    for (basis, cost) in [(None, 0.5), (Some("list"), 0.5), (Some("unknown"), 0.0)] {
        write(&p, &[result(basis)]);
        let u = LogFormat::Claude.usage(&p, &[]);
        assert_eq!(u.models["claude-opus-5-5"].cost, cost, "{basis:?}");
    }
}

/// OpenCode logs a run's own model calls (`step_finish`), not a session
/// total, and never names the model: the node names it, and the server
/// adds the session's previous run so each run's delta is its own usage,
/// priced from OpenCode's figure.
#[test]
fn opencode_runs_are_per_run_and_named_by_the_node() {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/opencode");
    let first = LogFormat::OpenCode.usage(&dir.join("opencode-tool.jsonl"), &[]);
    let second = LogFormat::OpenCode.usage(&dir.join("opencode-resume.jsonl"), &[]);
    assert!(first.per_run && second.per_run);
    assert_eq!(
        first.session_id, second.session_id,
        "-s resumed the session"
    );
    assert_eq!(first.turns, Some(2), "a tool call, then the answer");
    assert_eq!(
        first.models.keys().collect::<Vec<_>>(),
        [usage::OPENCODE_UNKNOWN_MODEL]
    );
    let m = "deepseek/deepseek-flash";
    let name = |u: Parsed| u.with_model(Some(m)).on_provider(Some("deepseek"));
    let (first, second) = (name(first), name(second));
    assert_eq!(first.models.keys().collect::<Vec<_>>(), [m]);
    assert_eq!(first.clone().with_model(None), first, "nothing to name");
    let (own1, own2) = (first.models[m], second.models[m]);
    assert_eq!((own1.input, own1.cache_read, own1.output), (352, 2048, 60));

    let (_d, c) = open();
    seed_runs(&c, 2);
    record(&c, 1, &first);
    record(&c, 2, &second);
    assert_eq!(row(&c, 1, m), ("known".into(), Some(352), Some(own1.cost)));
    let (status, input, cost) = row(&c, 2, m);
    assert_eq!((status.as_str(), input), ("known", Some(own2.input)));
    near(cost, own2.cost);
    // Stored as the session's running total.
    let total: i64 = c
        .query_row(
            "SELECT total_input FROM run_usage_models WHERE run_id=2",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(total, own1.input + own2.input);
    // Recording a run again changes nothing.
    assert!(!record(&c, 2, &second));
}

/// Pi logs a resumed run's own model calls (assistant `message_end`), each
/// naming its provider and model: the run's usage is per run, keyed
/// `provider/model`, which the node's naming leaves alone, and the server
/// adds the session's previous run as for OpenCode.
#[test]
fn pi_runs_are_per_run_and_name_their_provider_model() {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/pi");
    let first = LogFormat::Pi.usage(&dir.join("pi-run.jsonl"), &[]);
    let second = LogFormat::Pi.usage(&dir.join("pi-tool-resume.jsonl"), &[]);
    assert!(first.per_run && second.per_run);
    assert_eq!(
        first.session_id.as_deref(),
        Some("11111111-2222-4333-8444-555555555555"),
        "--session-id names the session"
    );
    assert_eq!(first.session_id, second.session_id, "resumed");
    assert_eq!(second.turns, Some(2), "a tool call, then the answer");
    let m = "deepseek/deepseek-flash";
    let name = |u: Parsed| u.with_model(Some(m)).on_provider(Some("deepseek"));
    let (first, second) = (name(first), name(second));
    assert_eq!(first.models.keys().collect::<Vec<_>>(), [m]);
    let (own1, own2) = (first.models[m], second.models[m]);
    assert_eq!((own1.input, own1.cache_read, own1.output), (176, 1024, 30));
    assert_eq!((own2.input, own2.cache_read, own2.output), (352, 2048, 60));
    // Reasoning is in the output already, and counted as thinking.
    let t = LogFormat::Pi.usage(&dir.join("pi-thinking.jsonl"), &[]);
    assert_eq!((t.models[m].output, t.models[m].thinking), (30, 10));
    // OpenRouter's model ids keep their own `~`.
    let or = LogFormat::Pi.usage(&dir.join("pi-openrouter.jsonl"), &[]);
    assert_eq!(
        or.on_provider(Some("openrouter"))
            .models
            .keys()
            .collect::<Vec<_>>(),
        ["openrouter/~anthropic/claude-sonnet-latest"]
    );
    // A run whose only call failed has no usage.
    let failed = LogFormat::Pi.usage(&dir.join("pi-401.jsonl"), &[]);
    assert_eq!(failed.unknown.as_deref(), Some(usage::NO_RESULT));

    let (_d, c) = open();
    seed_runs(&c, 2);
    record(&c, 1, &first);
    record(&c, 2, &second);
    assert_eq!(row(&c, 1, m), ("known".into(), Some(176), Some(own1.cost)));
    let (status, input, cost) = row(&c, 2, m);
    assert_eq!((status.as_str(), input), ("known", Some(own2.input)));
    near(cost, own2.cost);
    let total: i64 = c
        .query_row(
            "SELECT total_input FROM run_usage_models WHERE run_id=2",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(total, own1.input + own2.input);
}

/// The design's `cos-bot` week: a bot with two labels, tasks with one or
/// two. By owner every run counts once; by label a task counts under each
/// of its labels (tokens not split), and the bot's own runs under
/// `multi-label` (one label: that label; none: `unlabeled`).
#[test]
fn a_label_breakdown_counts_tasks_per_label_and_mixed_bots_once() {
    let (_d, c) = open();
    for (id, labels) in [
        (1, "[\"truenorth\"]"),
        (2, "[\"trading\"]"),
        (3, "[\"truenorth\",\"infra\"]"),
    ] {
        c.execute(
            "INSERT INTO tasks (id, title, state, created_at, updated_at, owner, labels)
             VALUES (?1, 't', 'done', '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z',
               'bot:cos', ?2)",
            params![id, labels],
        )
        .unwrap();
    }
    for (id, name, labels) in [
        (1, "cos", "[\"truenorth\",\"trading\"]"),
        (2, "solo", "[\"axe-os\"]"),
        (3, "bare", "[]"),
    ] {
        c.execute(
            "INSERT INTO bots (id, name, identity, conduct, notes,
               nudge_after_seconds, state, created_at, updated_at, labels, node)
             VALUES (?1, ?2, '', '', '', 600, 'active', 'd', 'd', ?3,'node:default')",
            params![id, name, labels],
        )
        .unwrap();
    }
    for (id, task, cost) in [(1, 1, 8.0), (2, 2, 5.0), (3, 3, 2.0)] {
        cost_run(&c, id, task, "x", "claude", 0);
        record(
            &c,
            id,
            &known(&format!("s{id}"), &[("m1", totals(1, cost))]),
        );
    }
    for (id, bot, cost) in [(1, 1, 3.0), (2, 1, 1.0), (3, 2, 0.5), (4, 3, 0.25)] {
        c.execute(
            "INSERT INTO bot_runs (id, bot_id, agent, mode, session_id, claim, dispatcher,
               generation, started_at, ended_at, log_path)
             VALUES (?1, ?2, 'claude', 'resume', 'b', 'c', 'd', 'g', '2026-11-01T00:00:00Z',
               '2026-11-01T12:00:00Z', 'x')",
            params![id, bot],
        )
        .unwrap();
        let session = format!("b{id}");
        usage::record(
            &c,
            "bot",
            id,
            &known(&session, &[("m1", totals(1, cost))]),
            "t",
        )
        .unwrap();
    }
    let rows = |s: &Value, group: &str| -> Vec<(String, f64)> {
        s["breakdowns"][group]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| {
                (
                    r["key"].as_str().unwrap().to_owned(),
                    r["cost"].as_f64().unwrap(),
                )
            })
            .collect()
    };
    let s = filtered(
        &c,
        CostQuery {
            breakdown: Some("label"),
            options: true,
            ..Default::default()
        },
    );
    assert_consistent(&s);
    assert_eq!(cost_of(&s), 19.75);
    assert_eq!(
        rows(&s, "owner"),
        [
            ("bare".to_owned(), 0.25),
            ("cos".to_owned(), 19.0),
            ("solo".to_owned(), 0.5)
        ]
    );
    assert_eq!(
        rows(&s, "label"),
        [
            ("axe-os".to_owned(), 0.5),
            ("infra".to_owned(), 2.0),
            (usage::MULTI_LABEL.to_owned(), 4.0),
            ("trading".to_owned(), 5.0),
            ("truenorth".to_owned(), 10.0),
            (usage::UNLABELED.to_owned(), 0.25),
        ]
    );
    assert_eq!(s["additive"]["label"], false);
    assert_eq!(s["additive"]["owner"], true);
    // Series splits are by owner, not label, so they sum; the chosen label
    // split overlaps like the table.
    let day = &s["series"]["buckets"][0]["splits"];
    assert_eq!(day["owner"]["cos"], 19.0);
    assert_eq!(day["label"]["truenorth"], 10.0);
    assert!(day.get("project").is_none());
    assert_eq!(
        s["filter_options"]["label"],
        json!(["axe-os", "infra", "trading", "truenorth"]),
        "no placeholder labels"
    );
    // A label filter keeps the runs counted under it; inside it, every
    // additive breakdown sums to the filtered total.
    let tn = filtered(
        &c,
        CostQuery {
            label: Some("truenorth"),
            ..Default::default()
        },
    );
    assert_consistent(&tn);
    assert_eq!(cost_of(&tn), 10.0);
    assert_eq!(rows(&tn, "owner"), [("cos".to_owned(), 10.0)]);
    let owner = filtered(
        &c,
        CostQuery {
            owner: Some("solo"),
            ..Default::default()
        },
    );
    assert_eq!(cost_of(&owner), 0.5);
}

/// A Cost report is reused until a run ends, its usage is recorded or a
/// task finishes; notes and running work do not rebuild it.
#[test]
fn a_cost_report_is_reused_until_a_run_ends_or_a_task_finishes() {
    let (_d, c) = open();
    cost_fixture(&c);
    let cache = usage::CostCache::default();
    let builds = std::cell::Cell::new(0);
    // Whether asking for `key` built the report anew; it always equals one.
    let built = |key: &str, until: i64| -> bool {
        let n = builds.get();
        let fresh = || {
            builds.set(builds.get() + 1);
            usage::cost_stats(&c, DAY0, until, Some(1), &CostQuery::default())
        };
        let v = cache.report(&c, key.into(), until, fresh).unwrap();
        let now = usage::cost_stats(&c, DAY0, until, Some(1), &CostQuery::default()).unwrap();
        assert_eq!(v, now, "{key}");
        builds.get() > n
    };
    assert!(built("5d", WINDOW_END));
    assert!(!built("5d", WINDOW_END));
    assert!(built("4d", WINDOW_END - 86_400), "its own range");
    assert!(!built("5d", WINDOW_END));

    // Work in progress: a note, a claim and an open run change nothing.
    c.execute(
        "INSERT INTO events (task_id, at, actor, kind, body)
         VALUES (2, '2026-11-05T00:00:00Z', 'a', 'note', 'hi')",
        [],
    )
    .unwrap();
    moved(&c, 2, "2026-11-05T00:00:00Z", "pending", "in_progress");
    c.execute(
        "INSERT INTO runs (id, task_id, agent, mode, session_id, claim, started_at, log_path)
         VALUES (7, 2, 'claude', 'resume', 's', 'c', '2026-11-05T00:00:00Z', 'x')",
        [],
    )
    .unwrap();
    c.execute(
        "INSERT INTO bot_runs (id, bot_id, agent, mode, claim, dispatcher, generation, started_at)
         SELECT 3, bot_id, agent, 'resume', claim, dispatcher, generation, '2026-11-05T00:00:00Z'
         FROM bot_runs WHERE id=2",
        [],
    )
    .unwrap();
    assert!(!built("5d", WINDOW_END));
    // The run ends, then its usage arrives.
    c.execute(
        "UPDATE runs SET ended_at='2026-11-05T01:00:00Z' WHERE id=7",
        [],
    )
    .unwrap();
    assert!(built("5d", WINDOW_END));
    assert!(!built("5d", WINDOW_END));
    record(&c, 7, &known("s8", &[("m1", totals(1, 3.0))]));
    assert!(built("5d", WINDOW_END));
    // A bot run ends.
    c.execute(
        "UPDATE bot_runs SET ended_at='2026-11-05T02:00:00Z' WHERE id=3",
        [],
    )
    .unwrap();
    assert!(built("5d", WINDOW_END));
    // A task finishes, and one is relabelled.
    c.execute("UPDATE tasks SET state='done' WHERE id=2", [])
        .unwrap();
    moved(&c, 2, "2026-11-05T03:00:00Z", "in_progress", "done");
    assert!(built("5d", WINDOW_END));
    assert!(!built("5d", WINDOW_END));
    c.execute("UPDATE bots SET labels='[\"other\"]'", [])
        .unwrap();
    assert!(built("5d", WINDOW_END));
}

/// A range that ends in the very second a run ended leaves that run out, so
/// it is not kept: the next request has it.
#[test]
fn a_cost_report_of_the_second_a_run_ended_is_not_kept() {
    let (_d, c) = open();
    task(&c, 1, "done");
    let now = remote::epoch();
    run(&c, 1, 1, Some(&axe::bot::ts(now)), "x");
    let cache = usage::CostCache::default();
    let runs = |until: i64| -> i64 {
        let build = || usage::cost_stats(&c, now - 60, until, None, &CostQuery::default());
        let v = cache.report(&c, "1m".into(), until, build).unwrap();
        v["total"]["runs"].as_i64().unwrap()
    };
    assert_eq!(runs(now), 0);
    assert_eq!(runs(now + 1), 1);
}

#[test]
fn cost_labels_follow_contributing_nodes_without_regrouping_ids() {
    let names = usage::RuntimeNames::from([
        (
            "east".into(),
            [("claude-1".into(), "Claude a@example.com".into())].into(),
        ),
        (
            "west".into(),
            [("claude-1".into(), "Claude b@example.com".into())].into(),
        ),
    ]);
    let (_dir, c) = open();
    task(&c, 1, "done");
    for (id, node, expected) in [
        (1, "west", "Claude b@example.com"),
        (
            2,
            "east",
            "Claude a@example.com (east) · Claude b@example.com (west)",
        ),
    ] {
        cost_run(&c, id, 1, "p", "claude-1", 1);
        c.execute(
            "INSERT INTO dispatch_runs VALUES (?1, ?2, 'g', 'ended')",
            params![id, node],
        )
        .unwrap();
        record(&c, id, &known(&format!("s{id}"), &[("m", totals(1, 6.0))]));
        let mut report =
            usage::cost_stats_with_nodes(&c, 0, i64::MAX / 2, None, &CostQuery::default()).unwrap();
        usage::label_cost(&mut report, &names);
        assert!(report.get("runtime_nodes").is_none());
        let rows = report["breakdowns"]["agent"].as_array().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["display_name"], expected);
        assert_eq!(rows[0]["key"], "claude-1");
        assert_eq!(rows[0]["cost"], id as f64 * 6.0);
        assert_eq!(report["coverage"]["by_agent"][0]["display_name"], expected);
    }
    let cleared = stats(&c);
    assert!(cleared["breakdowns"]["agent"][0]
        .get("display_name")
        .is_none());
}
