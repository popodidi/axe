//! Golden logs: usage, failure class and activity of every fixture run log,
//! read by its harness row's parser (`harness::Harness::log`), compared with
//! `fixtures/log-format/golden.json`. The file was written by the parsers
//! before they moved behind `LogFormat` (one log sniffed for either CLI);
//! the only changes since are the Claude provider deltas: `cost_basis` per
//! model, 402 as `out_of_credit`, and no cost for a `costBasis` other than
//! `list` (`deepseek-ok`). `AXE_GOLDEN_WRITE=1` rewrites it.
use std::path::{Path, PathBuf};

use axe::activity;
use axe::harness;
use axe::log_format::LogFormat;
use serde_json::{json, Value};

const FIXTURES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures");

/// Every fixture run log, as a path relative to `fixtures/`.
fn logs() -> Vec<String> {
    let mut out = vec![
        "claude-stream.jsonl".to_owned(),
        "codex-exec.jsonl".to_owned(),
    ];
    for dir in ["failures", "claude-provider", "codex-usage"] {
        for e in std::fs::read_dir(Path::new(FIXTURES).join(dir)).unwrap() {
            let name = e.unwrap().file_name().to_string_lossy().to_string();
            if !name.starts_with("rollout-") {
                out.push(format!("{dir}/{name}"));
            }
        }
    }
    out.sort();
    out
}

/// A Codex login directory holding the fixture transcripts.
fn codex_login() -> tempfile::TempDir {
    let d = tempfile::tempdir().unwrap();
    let src = Path::new(FIXTURES).join("codex-usage");
    for entry in std::fs::read_dir(&src).unwrap() {
        let name = entry.unwrap().file_name().to_string_lossy().to_string();
        if let Some(day) = name.strip_prefix("rollout-").map(|n| &n[..10]) {
            let dir = d.path().join("sessions").join(day.replace('-', "/"));
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::copy(src.join(&name), dir.join(&name)).unwrap();
        }
    }
    d
}

/// The harness whose CLI wrote fixture `name`.
fn harness_of(name: &str) -> &'static harness::Harness {
    let file = name.rsplit('/').next().unwrap();
    harness::get(
        if file.starts_with("codex-") || name.starts_with("codex-") {
            "codex"
        } else {
            "claude-code"
        },
    )
    .unwrap()
}

fn entry(format: LogFormat, path: &Path, logins: &[PathBuf]) -> Value {
    let text = std::fs::read_to_string(path).unwrap();
    json!({
        "usage": format.usage(path, logins),
        "failure": format.failure(path).map(|f| f.to_json()),
        "activity": activity::from_text(format, &text),
        "lines": text.lines().map(|l| activity::line_activity(format, l)).collect::<Vec<_>>(),
    })
}

#[test]
fn fixture_logs_match_their_golden_output() {
    let login = codex_login();
    let logins = [login.path().to_path_buf()];
    let got: serde_json::Map<String, Value> = logs()
        .into_iter()
        .map(|l| {
            let path = Path::new(FIXTURES).join(&l);
            let format = harness_of(&l).log;
            // A run of no known harness: the log's own format reads the same.
            assert_eq!(LogFormat::detect(&path), format, "{l}");
            let v = entry(format, &path, &logins);
            (l, v)
        })
        .collect();
    let got = Value::Object(got);
    let golden = Path::new(FIXTURES).join("log-format/golden.json");
    if std::env::var_os("AXE_GOLDEN_WRITE").is_some() {
        std::fs::create_dir_all(golden.parent().unwrap()).unwrap();
        std::fs::write(&golden, serde_json::to_string_pretty(&got).unwrap() + "\n").unwrap();
    }
    let want: Value = serde_json::from_str(&std::fs::read_to_string(&golden).unwrap()).unwrap();
    for (name, w) in want.as_object().unwrap() {
        assert_eq!(&got[name], w, "{name}");
    }
    assert_eq!(
        got.as_object().unwrap().len(),
        want.as_object().unwrap().len()
    );
}
