//! Failure classes from agent logs (`failure.rs`). Fixtures in
//! `fixtures/failures/` are redacted real node logs where one exists
//! (Claude Code connection failure, 401 retry, missing session, not logged in, billing error;
//! Codex "at capacity"); the others keep a real log's shape with the error message the
//! CLI defines for that case (Claude Code result `api_error` kinds and
//! `rate_limit_event`; Codex `CodexErr` messages).
use std::path::Path;

use axe::failure::{Failure, AUTH_INVALID, OUT_OF_CREDIT, PROVIDER_UNAVAILABLE, QUOTA_EXHAUSTED};
use axe::log_format::LogFormat;
use axe::remote::{retry_wait, QUOTA_RETRY_SECONDS};

/// A fixture under `tests/fixtures/`, read by its CLI's parser (the file
/// name's `codex-` prefix, else Claude Code).
fn fixture(name: &str) -> Option<Failure> {
    let dir = if name.contains('/') { "" } else { "failures/" };
    let p = Path::new(env!("CARGO_MANIFEST_DIR")).join(format!("tests/fixtures/{dir}{name}"));
    let format = if name.rsplit('/').next().unwrap().starts_with("codex-") {
        LogFormat::Codex
    } else {
        LogFormat::Claude
    };
    format.failure(&p)
}

fn class(name: &str) -> Option<&'static str> {
    fixture(name).map(|f| f.class)
}

#[test]
fn claude_quota_is_read_from_a_rejected_rate_limit_with_its_reset() {
    let f = fixture("claude-usage-limit.jsonl").unwrap();
    assert_eq!(f.class, QUOTA_EXHAUSTED);
    assert_eq!((f.status, f.retry_at), (Some(429), Some(1793340000)));
    assert!(f.message.contains("hit your limit"), "{f:?}");
}

#[test]
fn claude_expired_login_is_auth_but_a_recovered_retry_is_not() {
    let f = fixture("claude-auth-expired.jsonl").unwrap();
    assert_eq!((f.class, f.status), (AUTH_INVALID, Some(401)));
    assert_eq!(class("claude-auth-recovered.jsonl"), None);
}

#[test]
fn claude_not_logged_in_is_auth() {
    // Real `claude -p` stream-json with no login: the result has no `api_error`
    // kind or status; the assistant message before it is typed
    // `authentication_failed`.
    let f = fixture("claude-not-logged-in.jsonl").unwrap();
    assert_eq!((f.class, f.status), (AUTH_INVALID, None));
    assert_eq!(f.message, "Not logged in \u{b7} Please run /login");
}

/// Claude Code 2.1.353 reports an ordinary invalid request on the result.
/// Only the assistant message identifies the exhausted balance.
#[test]
fn claude_billing_error_is_out_of_credit_even_on_400() {
    let f = fixture("claude-billing-error.jsonl").unwrap();
    assert_eq!(
        (f.class, f.status, f.retry_at),
        (OUT_OF_CREDIT, Some(400), None)
    );
}

#[test]
fn claude_billing_error_counts_only_for_the_api_error_it_ended() {
    let message = r#"{"type":"assistant","error":"billing_error"}"#;
    check_assistant_error(message, OUT_OF_CREDIT);

    // The very same 400 and credit text without the typed message.
    let log = include_str!("fixtures/failures/claude-billing-error.jsonl");
    let dir = tempfile::tempdir().unwrap();
    let p = dir.path().join("log");
    std::fs::write(&p, log.lines().last().unwrap()).unwrap();
    assert_eq!(LogFormat::Claude.failure(&p), None);
}

#[test]
fn an_auth_failed_message_counts_only_for_the_result_it_ended() {
    let message =
        r#"{"type":"assistant","message":{"content":[]},"error":"authentication_failed"}"#;
    check_assistant_error(message, AUTH_INVALID);
}

fn check_assistant_error(message: &str, class: &str) {
    let dir = tempfile::tempdir().unwrap();
    let p = dir.path().join("log");
    let result = |is_error: bool, reason: &str| {
        format!(
            r#"{{"type":"result","is_error":{is_error},"terminal_reason":"{reason}","api_error_status":null,"result":"x"}}"#
        )
    };
    let check = |lines: &[&str]| {
        std::fs::write(&p, lines.join("\n")).unwrap();
        LogFormat::Claude.failure(&p).map(|f| f.class)
    };
    let (failed, done) = (result(true, "api_error"), result(false, "completed"));
    assert_eq!(check(&[message, &failed]), Some(class));
    assert_eq!(check(&[message, &done]), None, "recovered");
    let ok = r#"{"type":"assistant","message":{"content":[{"type":"text","text":"hi"}]}}"#;
    assert_eq!(
        check(&[message, ok, &failed]),
        None,
        "a later message passed"
    );
    assert_eq!(
        check(&[message, &done, &failed]),
        None,
        "an earlier result's message"
    );
    assert_eq!(
        check(&[message, &result(true, "max_turns")]),
        None,
        "not an API error"
    );
}

#[test]
fn claude_unreachable_api_and_plain_rate_limit_are_provider_outages() {
    let f = fixture("claude-connection-failed.jsonl").unwrap();
    assert_eq!((f.class, f.status), (PROVIDER_UNAVAILABLE, None));
    assert!(f.message.contains("EAI_AGAIN"));
    // A 429 without a rejected quota window is the API's rate limit.
    let f = fixture("claude-rate-limited.jsonl").unwrap();
    assert_eq!(
        (f.class, f.status, f.retry_at),
        (PROVIDER_UNAVAILABLE, Some(429), None)
    );
}

/// Real Claude Code 2.1.332 logs against a mock Anthropic-shaped provider
/// (`ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`, model `deepseek-flash`)
/// answering 402 and 401: store doc
/// harvis/research/20261201-claude-code-providers.md section 4, rows 7 and 8.
#[test]
fn claude_on_a_provider_402_is_out_of_credit_and_401_is_auth() {
    let f = fixture("claude-provider/deepseek-402.jsonl").unwrap();
    assert_eq!((f.class, f.status), (OUT_OF_CREDIT, Some(402)));
    assert_eq!(f.message, "API Error: 402 Insufficient balance");
    let f = fixture("claude-provider/deepseek-401.jsonl").unwrap();
    assert_eq!((f.class, f.status), (AUTH_INVALID, Some(401)));
    assert_eq!(fixture("claude-provider/deepseek-ok.jsonl"), None);
}

#[test]
fn claude_other_errors_are_task_errors() {
    assert_eq!(class("claude-task-error.jsonl"), None);
}

#[test]
fn codex_classes_come_from_the_failed_turn_message() {
    let f = fixture("codex-usage-limit.jsonl").unwrap();
    assert_eq!(
        (f.class, f.status, f.retry_at),
        (QUOTA_EXHAUSTED, None, None)
    );
    assert_eq!(class("codex-auth-expired.jsonl"), Some(AUTH_INVALID));
    assert_eq!(class("codex-at-capacity.jsonl"), Some(PROVIDER_UNAVAILABLE));
    assert_eq!(class("codex-task-error.jsonl"), None);
    // An error followed by a completed turn ended nothing.
    assert_eq!(class("codex-recovered.jsonl"), None);
}

#[test]
fn codex_status_messages() {
    let dir = tempfile::tempdir().unwrap();
    let check = |msg: &str| {
        let p = dir.path().join("log");
        let line = serde_json::json!({"type":"turn.failed","error":{"message":msg}});
        std::fs::write(&p, format!("{{\"type\":\"turn.started\"}}\n{line}\n")).unwrap();
        LogFormat::Codex.failure(&p).map(|f| f.class)
    };
    assert_eq!(
        check("Quota exceeded. Check your plan and billing details."),
        Some(QUOTA_EXHAUSTED)
    );
    assert_eq!(
        check("unexpected status 401 Unauthorized: token expired"),
        Some(AUTH_INVALID)
    );
    for m in [
        "exceeded retry limit, last status: 429 Too Many Requests",
        "exceeded retry limit, last status: 503 Service Unavailable",
        "unexpected status 502 Bad Gateway: upstream",
        "We\u{2019}re currently experiencing high demand, which may cause temporary errors.",
    ] {
        assert_eq!(check(m), Some(PROVIDER_UNAVAILABLE), "{m}");
    }
    assert_eq!(
        check("unexpected status 400 Bad Request: invalid model"),
        None
    );
    for format in [LogFormat::Claude, LogFormat::Codex] {
        assert_eq!(format.failure(&dir.path().join("missing")), None);
    }
}

/// The end of an `agy` log whose model call failed with `error`.
fn agy_log(error: &str, status: &str, code: i64) -> String {
    let agy = serde_json::json!({"short_error": format!("{status} (code {code}): {error}"),
        "status": status, "error_code": code, "code_kind": "http", "retryable": true,
        "error_id": "e-1"});
    let result = serde_json::json!({"event": "result", "result": {"conversation_id": "c-1",
        "status": "ERROR", "response": "", "error": format!("{error} (response may be truncated)"),
        "finished_reason": "error"}});
    format!("error: {error}\nAGY_ERROR: {agy}\n{result}\n")
}

#[test]
fn antigravity_used_up_quota_is_read_with_its_reset() {
    let dir = tempfile::tempdir().unwrap();
    let p = dir.path().join("log");
    let written = 1_800_000_000;
    let check = |error: &str, status: &str, code: i64| {
        std::fs::write(&p, agy_log(error, status, code)).unwrap();
        // The reset counts from when the CLI wrote the error.
        let at = std::time::UNIX_EPOCH + std::time::Duration::from_secs(written as u64);
        let f = std::fs::File::options().write(true).open(&p).unwrap();
        f.set_modified(at).unwrap();
        let f = LogFormat::Antigravity.failure(&p).unwrap();
        assert_eq!(f.status, Some(code), "{error}");
        (f.class, f.retry_at.map(|t| t - written))
    };
    let quota = |reset: &str| {
        let m =
            "Individual quota reached. Please upgrade your subscription to increase your limits.";
        check(&format!("{m}{reset}"), "RESOURCE_EXHAUSTED", 429)
    };
    for (reset, seconds) in [
        (" Resets in 28h13m47s.", 28 * 3600 + 13 * 60 + 47),
        (" Resets in 13h.", 13 * 3600),
        (" Resets in 45m.", 45 * 60),
        (" Resets in 2h5m.", 2 * 3600 + 5 * 60),
        (" Resets in 1h0m0s.", 3600),
        (" Resets in 6d 3h.", 6 * 86400 + 3 * 3600),
        (" Resets in 2 hours 5 minutes.", 2 * 3600 + 5 * 60),
        (" Resets in 850ms.", 1),
    ] {
        assert_eq!(quota(reset), (QUOTA_EXHAUSTED, Some(seconds)), "{reset}");
    }
    // No reset, or one that is not a duration: the default wait.
    for reset in [
        "",
        " Resets in a while.",
        " Resets in 0s.",
        " Resets in 99999999999999999999h.",
    ] {
        assert_eq!(quota(reset), (QUOTA_EXHAUSTED, None), "{reset}");
    }
    // Any other 429, and a 5xx, stay outages.
    assert_eq!(
        check("Resource has been exhausted", "RESOURCE_EXHAUSTED", 429),
        (PROVIDER_UNAVAILABLE, None)
    );
    assert_eq!(
        check("The service is overloaded", "UNAVAILABLE", 503),
        (PROVIDER_UNAVAILABLE, None)
    );
}

#[test]
fn the_wire_object_names_the_class_and_retry_waits_for_a_quota_reset() {
    let f = fixture("claude-usage-limit.jsonl").unwrap();
    let v = f.to_json();
    assert_eq!(v["class"], QUOTA_EXHAUSTED);
    assert!(v["message"]
        .as_str()
        .unwrap()
        .starts_with("quota_exhausted: "));
    assert_eq!(f.note(), format!("429 {}", v["message"].as_str().unwrap()));
    let now = 1793340000 - 600;
    assert_eq!(
        retry_wait(&v, 5, now),
        600,
        "until the reset, not the backoff"
    );
    assert_eq!(
        retry_wait(&v, 1, 1793340000 + 5),
        60,
        "a past reset retries soon"
    );
    let mut unknown = v.clone();
    unknown["retry_at"] = serde_json::Value::Null;
    assert_eq!(retry_wait(&unknown, 1, now), QUOTA_RETRY_SECONDS);
    let auth = fixture("codex-auth-expired.jsonl").unwrap().to_json();
    assert_eq!(retry_wait(&auth, 3, now), 240, "other classes back off");
    assert_eq!(
        fixture("codex-at-capacity.jsonl")
            .unwrap()
            .note()
            .split(':')
            .next(),
        Some(PROVIDER_UNAVAILABLE)
    );
}
