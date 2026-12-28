use std::cell::RefCell;
use std::collections::BTreeMap;
use std::io::Write as _;
use std::sync::Arc;

use axe_telemetry::{read, Value};
use serde_json::json;

use super::*;
use crate::config::TelemetryLevel;
use crate::proxy;

/// A Wednesday, 00:00 UTC.
const T: u64 = 1_700_006_400;
const ALL: Allowed = Allowed {
    basic_since: Some(T),
    usage_since: Some(T),
};
const FROM: From = From {
    app: "server",
    version: [0, 18, 0],
    release: "release",
    os: "linux",
    arch: "x86_64",
};

fn sender(dir: &Path, process: &'static str, now: u64) -> Sender {
    Sender::new(dir, process, FROM, now, Box::new(|| 0.5)).unwrap()
}

/// Adds lines to the log of `process`.
fn log(dir: &Path, process: &'static str, lines: &[serde_json::Value]) {
    for l in lines {
        let at = l["at"].as_u64().unwrap();
        let day = chrono::DateTime::from_timestamp(at as i64, 0)
            .unwrap()
            .format("%Y%m%d");
        let mut f = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(dir.join(format!("{process}-1-{day}-1.jsonl")))
            .unwrap();
        writeln!(f, "{l}").unwrap();
    }
}

fn op(at: u64, count: u64) -> serde_json::Value {
    json!({"at": at, "run": T, "event": "op", "op": "task.list", "caller": "bot",
        "outcome": "ok", "count": count, "ms": 12.3, "max_ms": 4.0})
}

fn stored(u: &Upload) -> Answer {
    Answer::Stored(Reply {
        batch_id: read(u.bytes).unwrap().id,
        latest: None,
    })
}

const DOWN: Answer = Answer::Later {
    why: "it could not be reached",
    after: None,
};

/// Steps through `from..until` as the thread does; what `answer` was given
/// is returned with its time.
fn drive(
    s: &mut Sender,
    from: u64,
    until: u64,
    allowed: Allowed,
    mut answer: impl FnMut(u64, &Upload) -> Answer,
) -> Vec<(u64, Target, Batch)> {
    let (mut now, mut seen) = (from, Vec::new());
    while now < until {
        now += s.step(now, allowed, &|| (), &mut |u| {
            seen.push((now, u.target, read(u.bytes).unwrap()));
            answer(now, &u)
        });
    }
    seen
}

fn is_basic(b: &Batch) -> bool {
    matches!(b.level, axe_telemetry::Level::Basic { .. })
}

fn count(b: &Batch, name: &str, field: &str) -> u64 {
    let of = b.events.iter().filter(|e| e.name == name);
    of.map(|e| match e.get(field) {
        Some(Value::Count(n)) => n,
        _ => 0,
    })
    .sum()
}

#[test]
fn only_a_clear_yes_lets_anything_out() {
    let on = Telemetry {
        enabled: true,
        dir: "/x".into(),
        send: TelemetryLevel::Usage,
        endpoint: "https://telemetry.example/".into(),
    };
    let said = Choices {
        notice_at: Some(5),
        usage: Some(true),
        usage_at: Some(9),
        ..Choices::default()
    };
    let to = Some("https://telemetry.example".to_string());
    // Whoever runs the tests may have set it.
    if super::super::off_because(&on).is_none() {
        assert_eq!(allowed::possible(&on), to);
        for no in [
            Telemetry {
                enabled: false,
                ..on.clone()
            },
            Telemetry {
                send: TelemetryLevel::Off,
                ..on.clone()
            },
            Telemetry {
                endpoint: String::new(),
                ..on.clone()
            },
            Telemetry {
                endpoint: "http://telemetry.example".into(),
                ..on.clone()
            },
        ] {
            assert_eq!(allowed::possible(&no), None, "{no:?}");
        }
    }
    let both = Allowed {
        basic_since: Some(5),
        usage_since: Some(9),
    };
    assert_eq!(allowed::allowed(&on, &said), both);
    let basic = Allowed {
        usage_since: None,
        ..both
    };
    let only_basic = Telemetry {
        send: TelemetryLevel::Basic,
        ..on.clone()
    };
    assert_eq!(allowed::allowed(&only_basic, &said), basic);
    for c in [
        Choices {
            usage: None,
            ..said.clone()
        },
        Choices {
            usage: Some(false),
            ..said.clone()
        },
        Choices {
            usage_at: None,
            ..said.clone()
        },
    ] {
        assert_eq!(allowed::allowed(&on, &c), basic, "{c:?}");
    }
    let unseen = Choices {
        notice_at: None,
        ..said
    };
    assert_eq!(allowed::allowed(&on, &unseen), Allowed::default());

    // Only a release build has somewhere to send to.
    let built_in = (!cfg!(debug_assertions)).then(|| "https://telemetry.axe-os.io".to_string());
    assert_eq!(allowed::destination(&Telemetry::default()), built_in);
    for ok in [
        "https://a.example",
        "https://a.example/x",
        "http://127.0.0.1:1",
        "http://[::1]:1",
    ] {
        assert!(allowed::valid(ok), "{ok}");
    }
    for bad in [
        "",
        "a.example",
        "http://a.example",
        "ftp://a.example",
        "https://",
        "https://user:pw@a.example",
        "https://a.example/?q=1",
        "http://localhost.a.example",
    ] {
        assert!(!allowed::valid(bad), "{bad}");
    }
}

#[test]
fn choices_that_cannot_be_read_are_no_answer() {
    let dir = tempfile::tempdir().unwrap();
    assert_eq!(Choices::read(dir.path()), Choices::default());
    std::fs::write(dir.path().join("choices.json"), "{\"notice_at\": 5, ").unwrap();
    // Sends nothing: the user may have turned it off there.
    let c = Choices::read(dir.path());
    assert_eq!((c.basic, c.usage), (Some(false), None));
}

#[test]
fn the_first_check_comes_within_a_minute_and_then_daily() {
    let dir = tempfile::tempdir().unwrap();
    let mut s = sender(dir.path(), "server", T);
    let basic = Allowed {
        usage_since: None,
        ..ALL
    };
    let seen = drive(&mut s, T, T + 40 * DAY, basic, |_, u| stored(u));
    assert!(seen[0].0 <= T + 60, "{}", seen[0].0 - T);
    assert_eq!(seen.len(), 40);
    let marks = |i: usize| {
        let e = &seen[i].2.events[0];
        assert_eq!(e.name, "version_check");
        ["first_ever", "first_this_week", "first_this_month"]
            .map(|f| e.get(f) == Some(Value::Flag(true)))
    };
    assert_eq!(marks(0), [true; 3]);
    assert_eq!(marks(1), [false; 3]);
    // 2023-11-15 is a Wednesday: Monday is the 5th day after, December the 16th.
    let weeks: Vec<_> = (1..40).filter(|i| marks(*i)[1]).collect();
    assert_eq!(weeks, [5, 12, 19, 26, 33]);
    let months: Vec<_> = (1..40).filter(|i| marks(*i)[2]).collect();
    assert_eq!(months, [16]);
    for (_, target, b) in &seen {
        assert_eq!(*target, Target::Destination);
        assert!(is_basic(b));
    }
}

#[test]
fn basic_counts_starts_and_crashes_since_the_last_check() {
    let dir = tempfile::tempdir().unwrap();
    let run = |run: u64, after_crash: bool| {
        json!({"at": run / HOUR * HOUR, "run": run, "event": "process",
            "after_crash": after_crash, "uptime_seconds": 60})
    };
    let mut s = sender(dir.path(), "server", T);
    drive(&mut s, T, T + 120, ALL, |_, u| stored(u));
    let noon = T + 12 * HOUR;
    log(
        dir.path(),
        "server",
        &[
            run(noon, false),
            run(noon + HOUR, true),
            json!({"at": noon + 90, "run": noon, "event": "panic_single", "code": "axe-core/db.rs", "line": 7}),
            json!({"at": noon + 95, "run": noon, "event": "critical_single", "problem": "disk_full", "to_version": 0}),
            json!({"at": noon + 96, "run": noon, "event": "critical_single", "problem": "disk_full", "to_version": 0}),
        ],
    );
    // After the next start the crash does not wait for the next day.
    let mut s = sender(dir.path(), "server", noon + HOUR);
    let basic = Allowed {
        usage_since: None,
        ..ALL
    };
    let seen = drive(&mut s, noon + HOUR, T + 2 * DAY, basic, |_, u| stored(u));
    assert_eq!(seen.len(), 2, "{seen:?}");
    let crash = &seen[0].2;
    assert!(seen[0].0 < noon + HOUR + 60);
    assert_eq!(crash.events.len(), 2);
    assert_eq!(crash.events[0].get("line"), Some(Value::Count(7)));
    assert_eq!(crash.events[0].get("reason"), Some(Value::Name("panic")));
    assert_eq!(count(crash, "critical_error", "count"), 2);
    let check = &seen[1].2;
    assert_eq!(count(check, "version_check", "starts"), 2);
    assert_eq!(count(check, "version_check", "crashes"), 1);
    assert_eq!(count(check, "critical_error", "count"), 0);
}

#[test]
fn usage_goes_hourly_with_ids_that_change() {
    let dir = tempfile::tempdir().unwrap();
    let hours = 10 * 24;
    let lines: Vec<_> = (0..hours).map(|h| op(T + h * HOUR, h + 1)).collect();
    log(dir.path(), "server", &lines);
    let mut s = sender(dir.path(), "server", T);
    let seen = drive(&mut s, T, T + hours * HOUR + HOUR, ALL, |_, u| stored(u));
    let usage: Vec<_> = seen.iter().filter(|(_, _, b)| !is_basic(b)).collect();
    assert_eq!(usage.len() as u64, hours);
    let total: u64 = usage.iter().map(|(_, _, b)| count(b, "op", "count")).sum();
    assert_eq!(total, hours * (hours + 1) / 2);
    let mut installs: BTreeMap<_, Vec<u64>> = BTreeMap::new();
    let mut sessions: BTreeMap<_, Vec<u64>> = BTreeMap::new();
    for (now, _, b) in &usage {
        assert_eq!(now % HOUR / 60, 30, "at the offset");
        let axe_telemetry::Level::Usage { install_id, .. } = b.level else {
            panic!()
        };
        installs.entry(install_id).or_default().push(now / DAY);
        for e in &b.events {
            sessions.entry(e.session).or_default().push(e.at / DAY);
            // The id of a day says nothing about the run it is of.
            assert_ne!(e.session, Some(T));
        }
    }
    // Wednesday to Sunday, then a new week.
    assert_eq!(installs.len(), 2);
    for days in installs.values() {
        assert!(days.iter().all(|d| week(*d) == week(days[0])));
    }
    // One run: another id each day, and another secret each week.
    assert!(sessions.len() >= 10);
    assert!(sessions.values().all(|d| d.iter().all(|x| *x == d[0])));
}

#[test]
fn nothing_from_before_the_answer_is_sent() {
    let dir = tempfile::tempdir().unwrap();
    let mut lines: Vec<_> = (0..12).map(|h| op(T + h * HOUR, 1)).collect();
    lines.push(
        json!({"at": T + 100, "run": T, "event": "panic_single", "code": "other", "line": 1}),
    );
    log(dir.path(), "server", &lines);
    let mut s = sender(dir.path(), "server", T);
    let none = drive(&mut s, T, T + 5 * HOUR, Allowed::default(), |_, u| {
        stored(u)
    });
    assert!(none.is_empty());
    assert!(!dir.path().join("send/server").exists());
    let from = T + 5 * HOUR + 600;
    let asked = Allowed {
        basic_since: Some(from),
        usage_since: Some(from),
    };
    let seen = drive(&mut s, from, T + 12 * HOUR + 3500, asked, |_, u| stored(u));
    assert!(seen
        .iter()
        .all(|(_, _, b)| b.events.iter().all(|e| e.name != "crash")));
    // Hour 5 is partly from before: the first is 6.
    let ops: u64 = seen.iter().map(|(_, _, b)| count(b, "op", "count")).sum();
    assert_eq!(ops, 6);
}

/// Back after a month: what the log still has goes, as a batch that can be
/// read.
#[test]
fn a_long_pause_is_no_problem() {
    let dir = tempfile::tempdir().unwrap();
    let back = T + 30 * DAY;
    log(
        dir.path(),
        "server",
        &[op(back - 8 * DAY, 1), op(back - DAY, 1)],
    );
    let mut s = sender(dir.path(), "server", back);
    let seen = drive(&mut s, back, back + HOUR, ALL, |_, u| stored(u));
    let ops: u64 = seen.iter().map(|(_, _, b)| count(b, "op", "count")).sum();
    assert_eq!(ops, 1);
}

#[test]
fn what_is_turned_off_is_deleted() {
    let dir = tempfile::tempdir().unwrap();
    log(dir.path(), "server", &[op(T, 1)]);
    let mut s = sender(dir.path(), "server", T);
    drive(&mut s, T, T + 2 * HOUR, ALL, |_, _| DOWN);
    assert_eq!(s.outbox.waiting().len(), 2);
    let basic = Allowed {
        usage_since: None,
        ..ALL
    };
    let now = T + 2 * HOUR;
    s.step(now, basic, &|| (), &mut |_| DOWN);
    assert_eq!(s.outbox.waiting().len(), 1);
    s.step(now, Allowed::default(), &|| (), &mut |_| panic!("sent"));
    assert!(s.outbox.waiting().is_empty());
}

#[test]
fn a_node_sends_usage_to_its_server_and_basic_itself() {
    let dir = tempfile::tempdir().unwrap();
    log(dir.path(), "node", &[op(T, 1)]);
    let mut s = sender(dir.path(), "node", T);
    let seen = drive(&mut s, T, T + 2 * HOUR, ALL, |_, u| stored(u));
    assert_eq!(seen.len(), 2);
    for (_, target, b) in &seen {
        assert_eq!(*target == Target::Destination, is_basic(b));
    }
}

/// The axe server is down: Usage waits here, Basic goes on.
#[test]
fn a_node_keeps_usage_while_its_server_is_down() {
    let dir = tempfile::tempdir().unwrap();
    let lines: Vec<_> = (0..6).map(|h| op(T + h * HOUR, 1)).collect();
    log(dir.path(), "node", &lines);
    let mut s = sender(dir.path(), "node", T);
    let up = T + 5 * HOUR;
    let seen = drive(&mut s, T, T + 8 * HOUR, ALL, |now, u| match u.target {
        Target::Server if now < up => DOWN,
        _ => stored(u),
    });
    assert!(is_basic(&seen[0].2) && seen[0].0 <= T + 60);
    let after: Vec<_> = seen
        .iter()
        .filter(|(t, k, _)| *t >= up && *k == Target::Server)
        .collect();
    let ops: u64 = after.iter().map(|(_, _, b)| count(b, "op", "count")).sum();
    assert_eq!(ops, 6);
    assert!(after.iter().all(|(_, _, b)| b.lost_batches == 0));
}

#[test]
fn it_waits_longer_after_each_failure_and_as_asked() {
    let dir = tempfile::tempdir().unwrap();
    let mut s = sender(dir.path(), "server", T);
    let basic = Allowed {
        usage_since: None,
        ..ALL
    };
    let seen = drive(&mut s, T, T + 12 * HOUR, basic, |_, _| DOWN);
    let gaps: Vec<_> = seen.windows(2).map(|w| w[1].0 - w[0].0).collect();
    assert_eq!(gaps[..7], [22, 45, 90, 180, 360, 720, 1440]);
    assert!(
        gaps[7..].iter().all(|g| (1800..=3600).contains(g)),
        "{gaps:?}"
    );
    // The same batch every time: it can be told apart from a new one.
    assert!(seen.iter().all(|(_, _, b)| b.id == seen[0].2.id));

    // Asked to wait: at least that long, a day at most.
    for (asked, least, most) in [(7200, 7200, 7300), (u64::MAX, DAY, DAY + 100)] {
        let dir = tempfile::tempdir().unwrap();
        let mut s = sender(dir.path(), "server", T);
        let seen = drive(&mut s, T, T + 30 * HOUR, basic, |_, _| Answer::Later {
            why: "it asked to wait",
            after: Some(asked),
        });
        let first = seen.iter().find(|(t, _, _)| *t > seen[0].0).unwrap().0 - seen[0].0;
        assert!((least..=most).contains(&first), "{first}");
    }
}

#[test]
fn a_refused_batch_is_dropped_and_told() {
    let dir = tempfile::tempdir().unwrap();
    log(
        dir.path(),
        "server",
        &[op(T, 1), op(T + HOUR, 1), op(T + 2 * HOUR, 1)],
    );
    let mut s = sender(dir.path(), "server", T);
    let seen = drive(&mut s, T, T + 4 * HOUR, ALL, |now, u| {
        if (T + HOUR..T + 2 * HOUR).contains(&now) {
            return Answer::Refused;
        }
        stored(u)
    });
    let usage: Vec<_> = seen.iter().filter(|(_, _, b)| !is_basic(b)).collect();
    assert_eq!(usage.len(), 3, "each once");
    let lost: Vec<_> = usage
        .iter()
        .map(|(_, _, b)| (b.lost_batches, b.lost_events))
        .collect();
    assert_eq!(lost, [(0, 0), (1, 1), (0, 0)]);
}

/// Two days without the destination: bounded, quiet, and back without a
/// burst.
#[test]
fn two_days_unreachable() {
    let dir = tempfile::tempdir().unwrap();
    let lines: Vec<_> = (0..60).map(|h| op(T + h * HOUR, 1)).collect();
    log(dir.path(), "server", &lines);
    let mut s = sender(dir.path(), "server", T);
    let up = T + 48 * HOUR;
    let said = RefCell::new(Vec::new());
    let mut was = false;
    let (mut now, mut tries, mut sent) = (T, 0, Vec::new());
    while now < T + 54 * HOUR {
        now += s.step(now, ALL, &|| (), &mut |u| {
            if now < up {
                tries += 1;
                return DOWN;
            }
            sent.push((now, read(u.bytes).unwrap()));
            stored(&u)
        });
        let fails = s.state.failing[0];
        if fails != was {
            said.borrow_mut().push(fails);
            was = fails;
        }
    }
    // The log says it when this changes: once each way.
    assert_eq!(*said.borrow(), [true, false]);
    assert!(tries < 48 * 2 + 10, "{tries} tries");
    let ops: u64 = sent.iter().map(|(_, b)| count(b, "op", "count")).sum();
    assert_eq!(ops, 53);
    // At most one batch every five seconds, and no id twice.
    assert!(sent.windows(2).all(|w| w[1].0 - w[0].0 >= 5));
    let ids: std::collections::HashSet<_> = sent.iter().map(|(_, b)| b.id).collect();
    assert_eq!(ids.len(), sent.len());
}

#[test]
fn the_queue_is_bounded_by_size_and_age() {
    let dir = tempfile::tempdir().unwrap();
    let lines: Vec<_> = (0..9 * 24).map(|h| op(T + h * HOUR, 1)).collect();
    log(dir.path(), "server", &lines);
    let mut s = sender(dir.path(), "server", T);
    let size = |s: &Sender| -> u64 {
        let files = std::fs::read_dir(&s.outbox.dir)
            .into_iter()
            .flatten()
            .flatten();
        let batches = files.filter(|f| f.path().extension().is_some_and(|e| e == "batch"));
        batches.map(|f| f.metadata().unwrap().len()).sum()
    };
    let until = T + 9 * DAY - HOUR;
    // Ten minutes at a time: enough for every hour's batch.
    for now in (T..until).step_by(600) {
        s.step(now, ALL, &|| (), &mut |_| DOWN);
    }
    let waiting = s.outbox.waiting();
    assert!(waiting.iter().all(|w| w.made + store::KEEP > until - HOUR));
    // Batches of the first two days are gone, and later ones say so.
    let told = waiting
        .iter()
        .map(|w| read(&w.read().unwrap()).unwrap().lost_batches);
    let told = told.sum::<u32>() + s.state.lost.batches;
    assert!((40..60).contains(&told), "{told}");

    s.max_bytes = size(&s) / 2;
    let oldest = waiting[0].clone();
    s.step(until, ALL, &|| (), &mut |_| DOWN);
    assert!(size(&s) <= s.max_bytes);
    assert!(
        !s.outbox.waiting().contains(&oldest),
        "the oldest goes first"
    );
    let lost = s.state.lost;
    assert!(lost.batches > 0);
    let seen = drive(&mut s, until, until + 2 * HOUR, ALL, |_, u| stored(u));
    let told: u32 = seen.iter().map(|(_, _, b)| b.lost_batches).sum();
    assert!(told >= lost.batches);
    assert_eq!(s.state.lost, Loss::default());
}

/// Whatever the ids and the clock say, and also after a restart.
#[test]
fn the_queue_keeps_the_order_batches_came_in() {
    let dir = tempfile::tempdir().unwrap();
    let put = |made, id: u8| {
        let outbox = Outbox::new(dir.path(), "server");
        outbox.put(made, Kind::Usage, 1, &[id; 16], b"x").unwrap();
    };
    let ids = || -> Vec<u8> {
        let waiting = Outbox::new(dir.path(), "server").waiting();
        waiting.iter().map(|w| w.id[0]).collect()
    };
    // Three in one second, then the clock was set back.
    for (made, id) in [(T, 9), (T, 5), (T, 7), (T - HOUR, 3)] {
        put(made, id);
    }
    assert_eq!(ids(), [9, 5, 7, 3]);
    // Again changes nothing, and the oldest goes first.
    put(T + 1, 5);
    let outbox = Outbox::new(dir.path(), "server");
    assert_eq!(outbox.trim(T, 2).batches, 2);
    assert_eq!(ids(), [7, 3]);
    // One an earlier version left is older than all of them.
    let old = format!("{T}-usage-1-{}.batch", hex(&[8; 16]));
    outbox.write(&old, b"x").unwrap();
    put(T, 1);
    assert_eq!(ids(), [8, 7, 3, 1]);
}

/// A process killed at any moment: the next one has the same batches, with
/// the same ids, and nothing is missing or there twice.
#[test]
fn killed_at_any_step() {
    let lines: Vec<_> = (0..3).map(|h| op(T + h * HOUR, 1)).collect();
    // What each kill leaves of the files: after `making` was written, with a
    // batch and no state, and with a half-written file.
    for kill in ["making", "batch", "half"] {
        let dir = tempfile::tempdir().unwrap();
        log(dir.path(), "server", &lines);
        let mut s = sender(dir.path(), "server", T);
        drive(&mut s, T, T + 120, ALL, |_, u| stored(u));
        let at = T + 3 * HOUR + 40 * 60;
        let before = s.state.clone();
        s.step(at, ALL, &|| (), &mut |_| DOWN);
        let made: Vec<_> = s.outbox.waiting().iter().map(|w| w.id).collect();
        assert_eq!(made.len(), 1);
        let making = State {
            making: Some(Making {
                basic: false,
                from: T / HOUR,
                to: at / HOUR,
                due: false,
            }),
            ..before
        };
        std::fs::write(
            s.outbox.dir.join("state.json"),
            serde_json::to_vec(&making).unwrap(),
        )
        .unwrap();
        if kill != "batch" {
            for w in s.outbox.waiting() {
                s.outbox.remove(&w);
            }
        }
        if kill == "half" {
            std::fs::write(s.outbox.dir.join("1-usage-1-x.batch.y.tmp"), "half").unwrap();
        }
        let mut s = sender(dir.path(), "server", at + 60);
        let seen = drive(&mut s, at + 60, at + 900, ALL, |_, u| stored(u));
        assert_eq!(
            seen.iter().map(|(_, _, b)| b.id).collect::<Vec<_>>(),
            made,
            "{kill}"
        );
        assert_eq!(count(&seen[0].2, "op", "count"), 3);
        assert_eq!(
            std::fs::read_dir(&s.outbox.dir).unwrap().count(),
            1,
            "only the state"
        );
    }
}

/// Stored, but the answer was lost with the process: it is sent again with
/// the id the other side already has.
#[test]
fn killed_before_the_answer() {
    let dir = tempfile::tempdir().unwrap();
    let basic = Allowed {
        usage_since: None,
        ..ALL
    };
    let mut s = sender(dir.path(), "server", T);
    let first = drive(&mut s, T, T + 61, basic, |_, _| DOWN);
    drop(s);
    let mut s = sender(dir.path(), "server", T + 60);
    let again = drive(&mut s, T + 60, T + 120, basic, |_, u| stored(u));
    assert_eq!(again.len(), 1);
    assert_eq!(again[0].2, first[0].2);
}

#[test]
fn a_full_disk_loses_nothing() {
    let dir = tempfile::tempdir().unwrap();
    log(dir.path(), "server", &[op(T, 1), op(T + HOUR, 1)]);
    let mut s = sender(dir.path(), "server", T);
    // Nothing can be written there: a file has the folder's name.
    let place = dir.path().join("send");
    std::fs::write(&place, "").unwrap();
    let none = drive(&mut s, T, T + 3 * HOUR, ALL, |_, u| stored(u));
    assert!(none.is_empty(), "sent what could not be kept: {none:?}");
    std::fs::remove_file(&place).unwrap();
    let seen = drive(&mut s, T + 3 * HOUR, T + 4 * HOUR + 60, ALL, |_, u| {
        stored(u)
    });
    let ops: u64 = seen.iter().map(|(_, _, b)| count(b, "op", "count")).sum();
    assert_eq!(ops, 2);
}

/// The folder cannot be written to any more: what waits goes out, once.
#[test]
fn what_cannot_be_deleted_is_not_sent_again() {
    use std::os::unix::fs::PermissionsExt as _;
    for answer in [None, Some(Answer::Refused)] {
        let dir = tempfile::tempdir().unwrap();
        log(dir.path(), "server", &[op(T, 1), op(T + HOUR, 1)]);
        let mut s = sender(dir.path(), "server", T);
        drive(&mut s, T, T + 2 * HOUR, ALL, |_, _| DOWN);
        let waiting = s.outbox.waiting().len();
        assert_eq!(waiting, 2);
        let place = s.outbox.dir.clone();
        let mode = |m| std::fs::set_permissions(&place, std::fs::Permissions::from_mode(m));
        mode(0o500).unwrap();
        if std::fs::write(place.join("x.tmp"), "").is_ok() {
            return; // root writes anywhere
        }
        let now = T + 2 * HOUR;
        let seen = drive(&mut s, now, now + 3 * HOUR, ALL, |_, u| {
            answer.clone().unwrap_or_else(|| stored(u))
        });
        assert_eq!(seen.len(), waiting);
        assert_eq!(s.outbox.waiting().len(), waiting);
        // Nor when the user takes the yes back.
        s.done.clear();
        s.step(now, Allowed::default(), &|| (), &mut |_| panic!("sent"));
        mode(0o700).unwrap();
        s.step(now, ALL, &|| (), &mut |_| DOWN);
        assert!(s.outbox.waiting().iter().all(|w| w.made >= now));
    }
}

#[test]
fn a_clock_set_back_does_not_stop_it() {
    let dir = tempfile::tempdir().unwrap();
    let ahead = T + 30 * DAY;
    log(dir.path(), "server", &[op(ahead, 1), op(T + HOUR, 1)]);
    let mut s = sender(dir.path(), "server", ahead);
    let seen = drive(&mut s, ahead, ahead + 2 * HOUR, ALL, |_, u| stored(u));
    assert_eq!(seen.len(), 2);
    // The next day at the latest it goes on as before.
    log(
        dir.path(),
        "server",
        &[op(T + 2 * HOUR, 1), op(T + 25 * HOUR, 1)],
    );
    let seen = drive(&mut s, T + HOUR, T + 35 * HOUR, ALL, |_, u| stored(u));
    let ops: u64 = seen.iter().map(|(_, _, b)| count(b, "op", "count")).sum();
    assert_eq!(ops, 3);
    assert!(seen.iter().any(|(_, _, b)| is_basic(b)));
}

/// Off by an answer or in the config, for days, while the log goes on.
#[test]
fn nothing_from_while_it_was_off_is_sent_later() {
    let run = |at: u64, crash: bool| json!({"at": at / HOUR * HOUR, "run": at, "event": "process", "after_crash": crash});
    for by_config in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let mut lines: Vec<_> = (0..5 * 24).map(|h| op(T + h * HOUR, 1)).collect();
        lines.push(run(T + 2 * DAY + 600, true));
        lines.push(run(T + 4 * DAY + 5 * HOUR, false));
        let panic =
            |at| json!({"at": at, "run": T, "event": "panic_single", "code": "other", "line": 1});
        lines.push(panic(T + 2 * DAY));
        log(dir.path(), "server", &lines);
        let mut s = sender(dir.path(), "server", T);
        drive(&mut s, T, T + DAY, ALL, |_, u| stored(u));
        drive(&mut s, T + DAY, T + DAY + 2 * HOUR, ALL, |_, _| DOWN);
        assert!(!s.outbox.waiting().is_empty());
        let (off, on) = (T + DAY + 2 * HOUR, T + 4 * DAY);
        match by_config {
            true => turned_off(dir.path(), "server", off),
            false => drop(drive(&mut s, off, on, Allowed::default(), |_, _| {
                panic!("sent")
            })),
        }
        let mut s = sender(dir.path(), "server", on);
        let seen = drive(&mut s, on, on + DAY + 7 * HOUR, ALL, |_, u| stored(u));
        for (_, _, b) in &seen {
            assert_eq!(count(b, "version_check", "crashes"), 0);
            for e in &b.events {
                assert!(e.at >= on && e.name != "crash", "{by_config} {e:?}");
            }
        }
        let starts: u64 = seen
            .iter()
            .map(|(_, _, b)| count(b, "version_check", "starts"))
            .sum();
        assert_eq!(starts, 1);
        let ops: u64 = seen.iter().map(|(_, _, b)| count(b, "op", "count")).sum();
        assert_eq!(ops, 24);
    }
}

#[test]
fn a_damaged_state_sends_nothing_twice() {
    let dir = tempfile::tempdir().unwrap();
    let lines: Vec<_> = (0..30).map(|h| op(T + h * HOUR, 1)).collect();
    log(dir.path(), "server", &lines);
    let mut s = sender(dir.path(), "server", T);
    drive(&mut s, T, T + 5 * HOUR, ALL, |_, u| stored(u));
    let file = s.outbox.dir.join("state.json");
    std::fs::write(&file, "{\"week\":").unwrap();
    let mut s = sender(dir.path(), "server", T + 5 * HOUR);
    let seen = drive(&mut s, T + 5 * HOUR, T + 40 * HOUR, ALL, |_, u| stored(u));
    let ops: u64 = seen.iter().map(|(_, _, b)| count(b, "op", "count")).sum();
    assert_eq!(ops, 25);
    assert!(seen
        .iter()
        .flat_map(|(_, _, b)| &b.events)
        .all(|e| e.get("first_ever") != Some(Value::Flag(true))));
    // One that cannot be read may still be good: it is not written over.
    std::fs::remove_file(&file).unwrap();
    std::fs::create_dir(&file).unwrap();
    assert!(State::read(&s.outbox.dir, T).is_err());
}

/// The log says a run started by its first hour, which began before the last
/// check did.
#[test]
fn a_run_soon_after_a_check_is_counted() {
    let dir = tempfile::tempdir().unwrap();
    let start = T + 10 * HOUR + 600;
    let since = Allowed {
        basic_since: Some(start),
        usage_since: None,
    };
    let mut s = sender(dir.path(), "server", start);
    assert_eq!(
        drive(&mut s, start, start + 900, since, |_, u| stored(u)).len(),
        1
    );
    let run =
        json!({"at": T + 10 * HOUR, "run": start + 900, "event": "process", "after_crash": true});
    log(dir.path(), "server", &[run]);
    let seen = drive(&mut s, start + 900, start + DAY, since, |_, u| stored(u));
    let crashes = |b: &Batch| count(b, "version_check", "crashes");
    assert_eq!(seen.iter().map(|(_, _, b)| crashes(b)).sum::<u64>(), 1);
}

#[test]
fn a_batch_with_an_old_id_gets_its_own_connection() {
    let dir = tempfile::tempdir().unwrap();
    // Sunday 22:00 to Monday.
    let monday = T + 5 * DAY;
    log(
        dir.path(),
        "server",
        &[op(monday - 2 * HOUR, 1), op(monday + HOUR, 1)],
    );
    let mut s = sender(dir.path(), "server", monday - 2 * HOUR);
    let mut made = Vec::new();
    drive(&mut s, monday - 2 * HOUR, monday + 3 * HOUR, ALL, |_, u| {
        if u.kind == Kind::Usage {
            made.push((u.bytes.to_vec(), u.week));
        }
        stored(u)
    });
    let week = week(monday / DAY);
    let weeks: Vec<_> = made.iter().map(|(_, w)| *w).collect();
    assert_eq!(weeks, [Some(week - 1), Some(week)]);
    assert_eq!(ids_week(monday, &made[0].0), None, "taken in on Monday");
}

#[test]
fn the_relay_leaves_room_for_the_servers_own() {
    let dir = tempfile::tempdir().unwrap();
    let outbox = Outbox::new(dir.path(), "server");
    let batch = some_batch();
    assert!(matches!(relay_to(&outbox, &batch, T), Relayed::Kept(_)));
    let big = format!("{T}-relayed-1-{}.batch", "0".repeat(32));
    let f = std::fs::File::create(outbox.dir.join(big)).unwrap();
    f.set_len(outbox::MAX_RELAYED).unwrap();
    assert!(matches!(relay_to(&outbox, &batch, T), Relayed::Full));
}

#[test]
fn the_relay_takes_usage_only_and_passes_it_on_unchanged() {
    let (node, server) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    log(node.path(), "node", &[op(T, 3)]);
    let outbox = Outbox::new(server.path(), "server");
    let mut n = sender(node.path(), "node", T);
    let mut passed = Vec::new();
    drive(&mut n, T, T + 2 * HOUR, ALL, |now, u| {
        let kept = |r| match r {
            Relayed::Kept(r) => Answer::Stored(r),
            _ => Answer::Refused,
        };
        if u.target == Target::Destination {
            let refused = relay_to(&outbox, u.bytes, now);
            assert!(matches!(
                refused,
                Relayed::Bad(axe_telemetry::BadBatch::Invalid(_))
            ));
            return stored(u);
        }
        passed = u.bytes.to_vec();
        // Twice, as after a lost answer.
        kept(relay_to(&outbox, u.bytes, now));
        kept(relay_to(&outbox, u.bytes, now + 9))
    });
    assert!(matches!(relay_to(&outbox, b"{}", T), Relayed::Bad(_)));
    let waiting = outbox.waiting();
    assert_eq!(waiting.len(), 1);
    // The server's own answer about Usage does not matter for others'.
    let mut s = sender(server.path(), "server", T + 2 * HOUR);
    let mut sent = Vec::new();
    s.step(T + 2 * HOUR, Allowed::default(), &|| (), &mut |u| {
        sent = u.bytes.to_vec();
        stored(&u)
    });
    assert_eq!(sent, passed);
    assert!(outbox.waiting().is_empty());
}

/// What the far end does.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Far {
    Stores,
    Silent,
    Says(&'static str),
}

struct Seen {
    /// Whether the TLS session was a new one, for each connection.
    resumed: std::sync::Mutex<Vec<bool>>,
    requests: std::sync::Mutex<Vec<Vec<u8>>>,
}

/// A TLS server for `localhost`; the roots to trust.
fn far(does: Far) -> (String, proxy::Roots, Arc<Seen>) {
    use ureq::rustls;
    let cert = rcgen::generate_simple_self_signed(vec!["localhost".into()]).unwrap();
    let der = cert.cert.der().clone();
    let mut roots = rustls::RootCertStore::empty();
    roots.add(der.clone()).unwrap();
    let key = rustls::pki_types::PrivateKeyDer::try_from(cert.signing_key.serialize_der());
    let config = rustls::ServerConfig::builder_with_provider(
        rustls::crypto::ring::default_provider().into(),
    )
    .with_safe_default_protocol_versions()
    .unwrap()
    .with_no_client_auth()
    .with_single_cert(vec![der], key.unwrap())
    .unwrap();
    let config = Arc::new(config);
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!(
        "https://localhost:{}",
        listener.local_addr().unwrap().port()
    );
    let seen = Arc::new(Seen {
        resumed: Default::default(),
        requests: Default::default(),
    });
    let to = Arc::clone(&seen);
    std::thread::spawn(move || {
        for s in listener.incoming().flatten() {
            if does == Far::Silent {
                std::mem::forget(s);
                continue;
            }
            let conn = rustls::ServerConnection::new(Arc::clone(&config)).unwrap();
            let mut tls = rustls::StreamOwned::new(conn, s);
            let mut first = true;
            while let Some(request) = request(&mut tls) {
                if std::mem::take(&mut first) {
                    let kind = tls.conn.handshake_kind();
                    let resumed = kind == Some(rustls::HandshakeKind::Resumed);
                    to.resumed.lock().unwrap().push(resumed);
                }
                let body = request.windows(4).position(|w| w == b"\r\n\r\n").unwrap() + 4;
                let answer = match does {
                    Far::Says(a) => a.as_bytes().to_vec(),
                    _ => {
                        let id = read(&request[body..]).unwrap().id;
                        let reply = Reply {
                            batch_id: id,
                            latest: Some([9, 1, 2]),
                        }
                        .write();
                        let head =
                            format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n", reply.len());
                        [head.as_bytes(), b"Connection: close\r\n\r\n", &reply].concat()
                    }
                };
                to.requests.lock().unwrap().push(request);
                let _ = tls.write_all(&answer);
                if matches!(does, Far::Stores | Far::Says("")) {
                    tls.conn.send_close_notify();
                    let _ = tls.flush();
                    break;
                }
            }
        }
    });
    (url, proxy::Roots::Only(Arc::new(roots)), seen)
}

fn request(s: &mut impl std::io::Read) -> Option<Vec<u8>> {
    let (mut all, mut byte) = (vec![], [0]);
    while !all.ends_with(b"\r\n\r\n") {
        s.read_exact(&mut byte).ok()?;
        all.push(byte[0]);
    }
    let head = String::from_utf8_lossy(&all).to_ascii_lowercase();
    let len = head.split("content-length: ").nth(1)?.split('\r').next()?;
    let mut body = vec![0; len.parse().ok()?];
    s.read_exact(&mut body).ok()?;
    all.extend(body);
    Some(all)
}

fn some_batch() -> Vec<u8> {
    axe_telemetry::SAMPLES[1].1.to_vec()
}

#[test]
fn basic_never_takes_up_a_tls_session_and_usage_drops_its_own_weekly() {
    let (url, roots, seen) = far(Far::Stores);
    let mut d = Direct::trusting(&url, roots);
    let batch = some_batch();
    let mut send = |kind, week| {
        let a = d.send(kind, Some(week), &batch);
        assert!(
            matches!(
                a,
                Answer::Stored(Reply {
                    latest: Some([9, 1, 2]),
                    ..
                })
            ),
            "{a:?}"
        );
        std::mem::take(&mut *seen.resumed.lock().unwrap())
    };
    for _ in 0..3 {
        assert_eq!(send(Kind::Basic, 1), [false]);
    }
    assert_eq!(send(Kind::Usage, 1), [false]);
    assert_eq!(send(Kind::Usage, 1), [true]);
    assert_eq!(send(Kind::Basic, 1), [false]);
    assert_eq!(send(Kind::Relayed, 1), [true]);
    assert_eq!(send(Kind::Usage, 2), [false]);

    // What goes out names no install, host or build beside the batch.
    let sent = seen.requests.lock().unwrap();
    let head = String::from_utf8_lossy(&sent[0]).to_ascii_lowercase();
    let head = head.split("\r\n\r\n").next().unwrap();
    let mut names: Vec<_> = head
        .lines()
        .skip(1)
        .map(|l| l.split(':').next().unwrap())
        .collect();
    names.sort();
    assert_eq!(
        names,
        [
            "accept",
            "content-length",
            "content-type",
            "host",
            "user-agent"
        ]
    );
    assert!(head.contains("user-agent: axe\r\n"), "{head}");
}

/// One case for each way the destination cannot be reached.
#[test]
fn every_way_it_fails() {
    let page = "HTTP/1.1 200 OK\r\nContent-Length: 13\r\n\r\n<html></html>";
    let blocked = "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n";
    let moved =
        "HTTP/1.1 302 Found\r\nLocation: https://login.example/\r\nContent-Length: 0\r\n\r\n";
    let bad = "HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n";
    let busy = "HTTP/1.1 429 Too Many Requests\r\nRetry-After: 120\r\nContent-Length: 0\r\n\r\n";
    let broken = "HTTP/1.1 503 Service Unavailable\r\nRetry-After: 60\r\nContent-Length: 0\r\n\r\n";
    let later = |why, after| Answer::Later { why, after };
    let wrong = "the address is blocked or wrong";
    let at = |does| {
        let (url, roots, _) = far(does);
        Direct::trusting(&url, roots).send(Kind::Basic, None, &some_batch())
    };
    assert_eq!(
        at(Far::Says(page)),
        later("the answer is not from Axe", None)
    );
    assert_eq!(at(Far::Says(blocked)), later(wrong, None));
    assert_eq!(at(Far::Says(moved)), later(wrong, None));
    assert_eq!(at(Far::Says(bad)), Answer::Refused);
    assert_eq!(at(Far::Says(busy)), later("it asked to wait", Some(120)));
    assert_eq!(
        at(Far::Says(broken)),
        later("the server has a problem", Some(60))
    );
    assert_eq!(at(Far::Says("")), later("the connection broke", None));

    // A certificate nobody trusts.
    let (url, _, _) = far(Far::Stores);
    let a = Direct::new(&url).send(Kind::Basic, None, &some_batch());
    assert!(matches!(a, Answer::Later { after: None, .. }), "{a:?}");
    // Refused, and a name that does not exist (RFC 2606).
    let closed = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap();
    let a = Direct::new(&format!("http://{closed}")).send(Kind::Basic, None, &some_batch());
    assert_eq!(a, later("it could not be reached", None));
    let a = Direct::new("https://telemetry.invalid").send(Kind::Basic, None, &some_batch());
    assert!(matches!(a, Answer::Later { after: None, .. }), "{a:?}");
}

#[test]
fn a_silent_destination_ends_in_time() {
    let (url, roots, _) = far(Far::Silent);
    let mut d = Direct::trusting(&url, roots);
    d.total = Duration::from_secs(1);
    let started = std::time::Instant::now();
    let a = d.send(Kind::Basic, None, &some_batch());
    assert!(matches!(a, Answer::Later { after: None, .. }), "{a:?}");
    assert!(started.elapsed() < Duration::from_secs(10));
}

#[test]
fn each_answer_is_told_once_with_the_next_basic_batch() {
    use super::super::choices::{answered, shown, Answer as Said, Switch};
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    let cfg = Telemetry::default();
    // A server and a node that share the folder.
    let mut server = sender(d, "server", T);
    let mut node = sender(d, "node", T);
    let wording = shown(d, false, T).unwrap();
    answered(d, Said::No, wording, false, T + 9).unwrap();
    let mut told = Vec::new();
    for (s, from) in [(&mut server, T + 10), (&mut node, T + 11)] {
        let allowed = allowed::allowed(&cfg, &Choices::read(d));
        assert_eq!((allowed.basic_since, allowed.usage_since), (Some(T), None));
        for (_, _, b) in drive(s, from, T + 2 * DAY, allowed, |_, u| stored(u)) {
            assert!(is_basic(&b));
            told.extend(b.events.into_iter().filter(|e| e.name == "usage_question"));
        }
    }
    let of = |i: usize, f: &str| told[i].get(f);
    assert_eq!(told.len(), 2, "{told:?}");
    assert_eq!(of(0, "change"), Some(Value::Name("shown")));
    assert_eq!(of(1, "change"), Some(Value::Name("no")));
    assert_eq!(of(1, "place"), Some(Value::Name("command_line")));
    assert_eq!(of(1, "wording"), Some(Value::Count(wording.into())));

    // The version check says how the switches stand now.
    let c = Choices::change(d, |c| {
        c.set(Switch::Usage, true, T + 2 * DAY);
    });
    let on = allowed::allowed(&cfg, &c.unwrap());
    let seen = drive(&mut server, T + 3 * DAY, T + 4 * DAY, on, |_, u| stored(u));
    let check = seen.iter().flat_map(|(_, _, b)| &b.events);
    let check = check.clone().find(|e| e.name == "version_check").unwrap();
    assert_eq!(check.get("usage_on"), Some(Value::Flag(true)));

    // With Basic off nothing is allowed, not even the last answer.
    let c = Choices::change(d, |c| c.set(Switch::Basic, false, T + 4 * DAY)).unwrap();
    assert_eq!(allowed::allowed(&cfg, &c), Allowed::default());
}

#[test]
fn a_server_that_allows_less_is_respected() {
    use TelemetryLevel::{Basic, Off, Usage};
    let dir = tempfile::tempdir().unwrap();
    let mut c = Telemetry {
        dir: dir.path().display().to_string(),
        ..Telemetry::default()
    };
    assert_eq!(allowed::most(&c), Usage);
    let at = |name: &str, text: &str| std::fs::write(dir.path().join(name), text).unwrap();
    for (text, most) in [
        ("{}", Usage),
        (r#"{"a":"usage"}"#, Usage),
        (r#"{"a":"usage","b":"basic"}"#, Basic),
        (r#"{"a":"basic","b":"off"}"#, Off),
        (r#"{"a":"some"}"#, Off),
        ("", Off),
    ] {
        at("servers-axe.json", text);
        assert_eq!(allowed::most(&c), most, "{text}");
    }
    at("servers-axe.json", r#"{"a":"usage"}"#);
    at("servers-edge.json", r#"{"b":"basic"}"#);
    let yes = Choices {
        notice_at: Some(5),
        usage: Some(true),
        usage_at: Some(6),
        ..Choices::default()
    };
    let a = allowed::allowed(&c, &yes);
    assert_eq!((a.basic_since, a.usage_since), (Some(5), None));
    at("servers-edge.json", r#"{"b":"off"}"#);
    assert_eq!(allowed::allowed(&c, &yes).basic_since, None);
    std::fs::remove_file(dir.path().join("servers-edge.json")).unwrap();
    c.send = Basic;
    assert_eq!(allowed::most(&c), Basic);
}
