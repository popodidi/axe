//! Accuracy of the real speech models (`transcribe.rs`) on two public FLEURS
//! clips (`tests/fixtures/voice/`), as Ogg/Opus voice notes. Ignored by
//! default: the first run downloads each pinned engine and model (190 to
//! 585 MB) into the cache (`$AXE_STT_CACHE`, else `~/.cache/axe/stt`). Run it with
//! `cargo test --test transcribe_fleurs -- --ignored --nocapture`.
use std::path::{Path, PathBuf};

use axe::transcribe::{self, Local};

fn fixture(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/voice")
        .join(name)
}

fn levenshtein<T: PartialEq>(a: &[T], b: &[T]) -> usize {
    let mut prev: Vec<usize> = (0..=b.len()).collect();
    for (i, x) in a.iter().enumerate() {
        let mut cur = vec![i + 1];
        for (j, y) in b.iter().enumerate() {
            let sub = prev[j] + usize::from(x != y);
            cur.push(sub.min(prev[j + 1] + 1).min(cur[j] + 1));
        }
        prev = cur;
    }
    prev[b.len()]
}

/// Character error rate over letters and digits only (Chinese).
fn cer(hyp: &str, reference: &str) -> f64 {
    let norm = |s: &str| -> Vec<char> { s.chars().filter(|c| c.is_alphanumeric()).collect() };
    let (h, r) = (norm(hyp), norm(reference));
    levenshtein(&h, &r) as f64 / r.len() as f64
}

/// Word error rate, case and punctuation (apostrophes too) ignored.
fn wer(hyp: &str, reference: &str) -> f64 {
    let norm = |s: &str| -> Vec<String> {
        s.to_lowercase()
            .split_whitespace()
            .map(|w| {
                w.chars()
                    .filter(|c| c.is_alphanumeric())
                    .collect::<String>()
            })
            .filter(|w| !w.is_empty())
            .collect()
    };
    let (h, r) = (norm(hyp), norm(reference));
    levenshtein(&h, &r) as f64 / r.len() as f64
}

#[test]
fn error_rates_are_within_bounds() {
    assert!((cer("报告，警告", "报告警告。") - 0.0).abs() < 1e-9);
    assert!((wer("When you", "when you, now") - 1.0 / 3.0).abs() < 1e-9);
}

/// Model `id` on the two clips: within `zh` CER and `en` WER.
fn fleurs(id: &str, zh: f64, en: f64) {
    let cache = std::env::var_os("AXE_STT_CACHE")
        .map(PathBuf::from)
        .or_else(transcribe::default_dir)
        .expect("a cache folder");
    // Installed first; not part of the measured transcriptions.
    let spec = transcribe::model(id).unwrap();
    let no = std::sync::atomic::AtomicBool::new(false);
    transcribe::install_model(
        &cache,
        spec,
        &transcribe::Platform::current(),
        &transcribe::download,
        &no,
        &|_, _| {},
    )
    .expect("install the engine and model");
    let engine = Local::new(spec, cache);
    for (clip, max, rate) in [
        ("zh-fleurs", zh, cer as fn(&str, &str) -> f64),
        ("en-fleurs", en, wer),
    ] {
        let audio = std::fs::read(fixture(&format!("{clip}.ogg"))).unwrap();
        let reference = std::fs::read_to_string(fixture(&format!("{clip}.txt"))).unwrap();
        let t = transcribe::transcribe(&engine, &audio);
        let text = t.text.clone().unwrap_or_else(|| panic!("{clip}: {t:?}"));
        let err = rate(&text, reference.trim());
        eprintln!(
            "{id} {clip}: {:.1}% error, {:.1}s audio, {} ms, peak {:?} MB, lang {:?}\n  ref: {}\n  got: {text}",
            err * 100.0,
            t.audio_secs.unwrap_or_default(),
            t.ms,
            t.peak_rss_mb,
            t.lang,
            reference.trim()
        );
        assert!(err <= max, "{clip}: error {err:.3} over {max}: {text}");
    }
}

#[test]
#[ignore = "downloads the speech engine and model on first run"]
fn sensevoice_transcribes_the_fleurs_clips() {
    fleurs("sensevoice-small", 0.10, 0.20);
}

#[test]
#[ignore = "downloads whisper.cpp and the model (about 200 MB) on first run"]
fn whisper_small_transcribes_the_fleurs_clips() {
    fleurs("whisper-small", 0.25, 0.20);
}

#[test]
#[ignore = "downloads whisper.cpp and the model (about 585 MB) on first run"]
fn whisper_turbo_transcribes_the_fleurs_clips() {
    fleurs("whisper-large-v3-turbo", 0.15, 0.15);
}
