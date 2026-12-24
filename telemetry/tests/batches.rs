//! What is written reads the same, older and newer versions read each other,
//! and bytes that are no batch are refused without harm.
mod common;

use axe_telemetry::{
    plain, read, read_plain, rounded, write, BadBatch, Batch, Event, Level, Reply, Value,
    DICTIONARIES, MAX_BYTES, SAMPLES,
};
use common::{basic, usage, Random};
use serde_json::json;

fn many() -> Vec<Batch> {
    let mut r = Random(7);
    let mut out = Vec::new();
    for app in ["server", "node", "desktop"] {
        for _ in 0..20 {
            out.push(usage(&mut r, app, 1.0));
            out.push(basic(&mut r, app));
        }
    }
    out
}

/// Zero, false and not set are not sent, so they are not read either.
fn as_read(mut b: Batch) -> Batch {
    let start = match b.level {
        Level::Basic { day } => u64::from(day) * 86_400,
        Level::Usage { hour, .. } => u64::from(hour) * 3600,
    };
    for e in &mut b.events {
        e.at = start + (e.at - start) / 60 * 60;
        let kind = axe_telemetry::spec::message(match b.level {
            Level::Basic { .. } => "BasicEvent",
            Level::Usage { .. } => "UsageEvent",
        });
        let axe_telemetry::spec::Type::Message(m) = kind.field(e.name).unwrap().kind else {
            unreachable!()
        };
        let m = axe_telemetry::spec::message(m);
        e.fields.sort_by_key(|(f, _)| m.field(f).unwrap().number);
    }
    b
}

#[test]
fn what_is_written_reads_the_same() {
    for b in many() {
        assert_eq!(read(&write(&b).unwrap()).unwrap(), as_read(b));
    }
}

/// Batches of every version there was, and what they say. A sample is never
/// changed: `AXE_BLESS=1` only writes one that is not there yet.
#[test]
fn every_older_version_is_read() {
    let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/samples");
    for (name, bytes) in SAMPLES {
        let file = format!("{dir}/{name}.json");
        let text = format!(
            "{}\n",
            serde_json::to_string_pretty(&read(bytes).unwrap().json()).unwrap()
        );
        if std::env::var("AXE_BLESS").is_ok_and(|v| v == "1")
            && !std::path::Path::new(&file).exists()
        {
            std::fs::write(&file, &text).unwrap();
        }
        assert_eq!(std::fs::read_to_string(&file).unwrap(), text, "{name}");
    }
    let files = std::fs::read_dir(dir).unwrap().flatten();
    let batches = files.filter(|f| f.path().extension().is_some_and(|e| e == "batch"));
    assert_eq!(batches.count(), SAMPLES.len(), "a sample is not in SAMPLES");
}

#[test]
fn a_line_of_the_log_keeps_only_what_the_list_has() {
    let level = Level::Usage {
        install_id: [1; 16],
        hour: 1,
    };
    let secret = "zq7marker /home/ann/plan.md https://ann.example";
    let line = json!({"at": 3600, "run": 5, "event": "op", "op": secret, "caller": secret,
        "outcome": "none", "count": secret, "ms": 12.345, "max_ms": [secret], "cpu_ms": -4,
        "under_1ms": 3, "title": secret, "build": 77});
    let e = Event::from_log(level, "op", 3600, Some(9), line.as_object().unwrap()).unwrap();
    assert_eq!(
        e.fields,
        [
            ("op", Value::Name("other")),
            ("caller", Value::Name("other")),
            ("ms", Value::Number(12.5)),
            ("under_1ms", Value::Count(3)),
        ]
    );
    let b = Batch {
        events: vec![e],
        ..usage(&mut Random(1), "server", 1.0)
    };
    let plain = plain(&b).unwrap();
    assert!(!String::from_utf8_lossy(&plain).contains("zq7"));
    // An event of the other level, and one that is on no list.
    let line = line.as_object().unwrap();
    for name in ["version_check", "crash", secret, "minutes"] {
        let e = Event::from_log(level, name, 0, None, line);
        assert_eq!(e.is_some(), name == "crash", "{name}");
    }
    let basic = Level::Basic { day: 1 };
    assert!(Event::from_log(basic, "op", 0, None, line).is_none());
}

#[test]
fn a_usage_event_cannot_go_into_a_basic_batch() {
    let mut r = Random(3);
    let events = usage(&mut r, "server", 1.0).events;
    let b = Batch {
        events,
        ..basic(&mut r, "server")
    };
    assert!(matches!(write(&b), Err(BadBatch::Invalid(_))));
}

#[test]
fn times_are_rounded_to_about_three_percent() {
    let mut r = Random(11);
    for _ in 0..20_000 {
        let v = 10f64.powf(12.0 * r.share() - 3.0);
        let got = f64::from(rounded(v));
        assert!((got / v - 1.0).abs() < 0.0315, "{v} -> {got}");
        assert_eq!(rounded(got), got as f32, "rounding twice changes nothing");
    }
    for v in [0.0, -3.0, f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
        assert_eq!(rounded(v), 0.0);
    }
    assert!(rounded(f64::from(f32::MAX)).is_finite());
    // Sixteen values from one power of two to the next.
    let steps: std::collections::BTreeSet<u32> = (0..10_000)
        .map(|i| rounded(1.0 + f64::from(i) / 10_001.0).to_bits())
        .collect();
    assert!((16..=17).contains(&steps.len()), "{}", steps.len());
}

/// A field, a name and an event this version does not have.
#[test]
fn what_a_newer_version_added_is_skipped_and_counted() {
    let field = |n: u32, body: &[u8]| {
        let mut out = vec![(n << 3 | 2) as u8 | 0x80, (n >> 4) as u8];
        if n < 16 {
            out = vec![(n << 3 | 2) as u8];
        }
        out.push(body.len() as u8);
        out.extend(body);
        out
    };
    // `op` with a name numbered 100000, a new field 15 and a count.
    let op = [&[0x08, 0xa0, 0x8d, 0x06, 0x78, 0x01, 0x20, 0x05][..]].concat();
    let new = [field(10, &op), vec![0x08, 0x3c]].concat();
    let body = [
        field(1, &[7; 16]),
        field(2, &[8; 16]),
        field(13, &[9; 8]),
        field(14, &new),
        field(14, &field(99, b"what a newer axe says")),
        field(90, b"and more"),
    ]
    .concat();
    let mut bytes = vec![0x12];
    bytes.extend([body.len() as u8 & 0x7f | 0x80, (body.len() >> 7) as u8]);
    bytes.extend(&body);
    let b = read_plain(&bytes).unwrap();
    assert_eq!((b.events.len(), b.not_known), (1, 1));
    assert_eq!(b.events[0].at, 3600);
    assert_eq!(
        b.events[0].fields,
        [("op", Value::NewName(100_000)), ("count", Value::Count(5))]
    );
}

#[test]
fn bytes_that_are_no_batch_are_refused() {
    let mut r = Random(5);
    let good = write(&usage(&mut r, "server", 1.0)).unwrap();
    assert_eq!(read(&vec![0; MAX_BYTES + 1]), Err(BadBatch::TooLarge));
    assert!(read(b"").is_err() && read(b"<html>").is_err());
    // A dictionary of the future: the reader says so, and its id.
    let mut later = good.clone();
    let at = later
        .windows(2)
        .position(|w| w == 32_769u16.to_le_bytes())
        .unwrap();
    later[at] = 77;
    assert_eq!(read(&later), Err(BadBatch::NoDictionary(32_768 + 77)));
    // A small upload that unpacks to far too much.
    let bomb = zstd::bulk::compress(&vec![0; 64 << 20], 19).unwrap();
    assert!(bomb.len() < MAX_BYTES);
    assert_eq!(read(&bomb), Err(BadBatch::TooLarge));
    // The same without saying its size.
    let mut z = zstd::stream::Encoder::new(Vec::new(), 19).unwrap();
    std::io::Write::write_all(&mut z, &vec![0; 64 << 20]).unwrap();
    assert!(read(&z.finish().unwrap()).is_err());
    // Any damage: an error or another batch, never a panic.
    let plain = plain(&usage(&mut r, "desktop", 1.0)).unwrap();
    for _ in 0..30_000 {
        let mut b = plain.clone();
        for _ in 0..=r.below(3) {
            let i = r.below(b.len() as u64) as usize;
            b[i] = r.next() as u8;
        }
        b.truncate(b.len() - r.below(b.len() as u64 / 2) as usize);
        let _ = read_plain(&b);
        let _ = Reply::read(&b);
    }
}

#[test]
fn only_a_reply_with_the_id_confirms() {
    let reply = Reply {
        batch_id: [3; 16],
        latest: Some([0, 19, 0]),
    };
    assert_eq!(Reply::read(&reply.write()), Some(reply));
    let plain = Reply {
        latest: None,
        ..reply
    };
    assert_eq!(Reply::read(&plain.write()), Some(plain));
    for other in [
        &b""[..],
        b"ok",
        b"<html>Sign in to the network</html>",
        b"{}",
    ] {
        assert_eq!(Reply::read(other), None);
    }
}

#[test]
fn every_dictionary_has_its_id() {
    for (id, d) in DICTIONARIES {
        assert_eq!(d[..4], 0xEC30_A437u32.to_le_bytes(), "{id}: no dictionary");
        assert_eq!(d[4..8], id.to_le_bytes(), "{id}");
    }
}

/// Makes a dictionary and the samples of a version, by hand:
/// `cargo test -p axe-telemetry --test batches -- --ignored`. Only files that
/// are empty or missing are written: neither is ever changed.
#[test]
#[ignore = "makes files"]
fn make_the_dictionary_and_samples() {
    let dir = env!("CARGO_MANIFEST_DIR");
    let make = |file: &str, bytes: &dyn Fn() -> Vec<u8>| {
        let path = format!("{dir}/{file}");
        if std::fs::metadata(&path).map_or(0, |m| m.len()) == 0 {
            std::fs::write(&path, bytes()).unwrap();
            println!("made {file}");
        }
    };
    make("dictionaries/1.zdict", &|| {
        let mut r = Random(20_261_224);
        let mut all = Vec::new();
        for i in 0..1500 {
            let busy = [0.2, 1.0, 4.0][i % 3];
            for app in ["server", "node", "desktop"] {
                all.push(plain(&usage(&mut r, app, busy)).unwrap());
                all.push(plain(&basic(&mut r, app)).unwrap());
            }
        }
        let d = zstd::dict::from_samples(&all, 24 << 10).unwrap();
        axe_telemetry::with_dictionary_id(d, 32_769)
    });
    // Needs the dictionary built in: run it a second time.
    if DICTIONARIES[0].1.is_empty() {
        return;
    }
    let mut r = Random(18);
    let mut sample = basic(&mut r, "server");
    while sample.events.len() < 2 {
        sample = basic(&mut r, "server");
    }
    make("samples/v0.18-basic.batch", &|| write(&sample).unwrap());
    let mut sample = usage(&mut r, "server", 1.0);
    // The node of the same hour, as `axe mono` has both.
    let start = sample.events.last().unwrap().at;
    let node = usage(&mut r, "node", 1.0).events.into_iter();
    sample.events.extend(node.map(|e| Event { at: start, ..e }));
    sample.sender.app = "mono";
    (sample.lost_batches, sample.lost_events) = (2, 310);
    make("samples/v0.18-usage.batch", &|| write(&sample).unwrap());
}
