//! The model providers a runtime can hold an API key for, one row each:
//! who serves and bills the model (DeepSeek, OpenRouter), as distinct from
//! the tool that runs the session (`harness.rs`). A harness lists which
//! rows it takes ([`crate::harness::Providers`]); a row names the tools
//! that can use it ([`Provider::tools`]). Adding a provider is adding a
//! row, verified against the provider's own docs when it is added.

use std::time::Duration;

/// The model names Claude Code asks for per tier, when it talks to a
/// provider's Anthropic-Messages endpoint instead of Anthropic.
#[derive(Debug)]
pub struct ClaudeModels {
    pub opus: &'static str,
    pub sonnet: &'static str,
    pub haiku: &'static str,
    pub subagent: &'static str,
}

#[derive(Debug)]
pub struct Provider {
    /// The id rules, logins and forms use (`deepseek`).
    pub id: &'static str,
    /// For people (`DeepSeek`).
    pub label: &'static str,
    /// The variable the CLIs read the key from, and the name of the file
    /// the key is stored in (a runtime's `login/<env>`).
    pub env: &'static str,
    /// The key's format, for the sealed form and the login: prefix (may be
    /// empty when the provider documents none), min and max length.
    pub key: (&'static str, usize, usize),
    /// A request that costs nothing and needs the key: `GET` with
    /// `Authorization: Bearer <key>`; 200 means a working key, 401 or 403
    /// a wrong one. The login check and the probe of a key login.
    pub key_check: &'static str,
    /// The account's balance, when the provider has an endpoint for it.
    pub balance: Option<&'static str>,
    /// The model a runtime with this provider uses when a rule names none.
    pub default_model: &'static str,
    /// The harnesses ([`crate::harness::Harness::name`]) that can use it.
    pub tools: &'static [&'static str],
    /// The provider's Anthropic-Messages base URL, which Claude Code is
    /// pointed at (`ANTHROPIC_BASE_URL`); set when `tools` lists
    /// `claude-code`.
    pub anthropic_url: Option<&'static str>,
    /// What Claude Code asks for per tier on that endpoint.
    pub claude_models: Option<ClaudeModels>,
    /// Where people get a key.
    pub console: &'static str,
}

pub const PROVIDERS: &[Provider] = &[
    // https://api-docs.deepseek.com/api/list-models (GET /models, bearer),
    // https://api-docs.deepseek.com/quick_start/error_codes (401 wrong key,
    // 402 out of balance), https://api-docs.deepseek.com/api/get-user-balance,
    // Claude Code: https://api-docs.deepseek.com/quick_start/agent_integrations/claude_code/
    // DeepSeek documents no key prefix.
    Provider {
        id: "deepseek",
        label: "DeepSeek",
        env: "DEEPSEEK_API_KEY",
        key: ("", 20, 256),
        key_check: "https://api.deepseek.com/models",
        balance: Some("https://api.deepseek.com/user/balance"),
        default_model: "deepseek-flash",
        tools: &["claude-code"],
        anthropic_url: Some("https://api.deepseek.com/anthropic"),
        claude_models: Some(ClaudeModels {
            opus: "deepseek-flash[1m]",
            sonnet: "deepseek-flash[1m]",
            haiku: "deepseek-flash",
            subagent: "deepseek-flash",
        }),
        console: "platform.deepseek.com",
    },
    // https://openrouter.ai/docs/api-reference/api-keys/get-current-key
    // (GET /api/v1/key, bearer; 401 on a wrong key; `/api/v1/models` is a
    // public catalog, so no key check), key format `sk-or-v1-` and 64 hex
    // (https://openrouter.ai/docs/api_reference/authentication), credits
    // need a management key (no balance here). Claude Code:
    // https://openrouter.ai/docs/guides/guides/claude-code-integration
    Provider {
        id: "openrouter",
        label: "OpenRouter",
        env: "OPENROUTER_API_KEY",
        key: ("sk-or-v1-", 73, 128),
        key_check: "https://openrouter.ai/api/v1/key",
        balance: None,
        default_model: "~anthropic/claude-sonnet-latest",
        tools: &["claude-code"],
        anthropic_url: Some("https://openrouter.ai/api"),
        claude_models: Some(ClaudeModels {
            opus: "~anthropic/claude-opus-latest[1m]",
            sonnet: "~anthropic/claude-sonnet-latest[1m]",
            haiku: "~anthropic/claude-haiku-latest",
            subagent: "~anthropic/claude-opus-latest[1m]",
        }),
        console: "openrouter.ai/keys",
    },
];

/// Every row: [`PROVIDERS`], plus test rows in this crate's tests.
fn rows() -> impl Iterator<Item = &'static Provider> {
    PROVIDERS.iter().chain(TEST_PROVIDERS)
}

#[cfg(not(test))]
const TEST_PROVIDERS: &[Provider] = &[];
/// Two rows for the test harness that takes the provider table
/// (`harness::TEST_HARNESSES`).
#[cfg(test)]
const TEST_PROVIDERS: &[Provider] = &[
    Provider {
        id: "acme",
        label: "Acme",
        env: "ACME_API_KEY",
        key: ("ak-", 10, 64),
        key_check: "https://api.acme.test/v1/models",
        balance: None,
        default_model: "acme-1",
        tools: &["keys-test"],
        anthropic_url: None,
        claude_models: None,
        console: "acme.test",
    },
    Provider {
        id: "acme2",
        label: "Acme Two",
        env: "ACME2_API_KEY",
        key: ("", 10, 64),
        key_check: "https://acme2.test/key",
        balance: None,
        default_model: "big",
        tools: &["keys-test"],
        anthropic_url: None,
        claude_models: None,
        console: "acme2.test",
    },
];

/// The provider `id`.
pub fn get(id: &str) -> Option<&'static Provider> {
    rows().find(|p| p.id == id)
}

/// The provider ids, for messages: `deepseek, openrouter`.
pub fn ids() -> String {
    PROVIDERS
        .iter()
        .map(|p| p.id)
        .collect::<Vec<_>>()
        .join(", ")
}

/// The providers harness `harness` can hold a key login for.
pub fn of_harness(harness: &str) -> impl Iterator<Item = &'static Provider> + '_ {
    rows().filter(move |p| p.tools.contains(&harness))
}

/// Provider URL `url` with its scheme and host replaced by `base`
/// (`http://127.0.0.1:port`), its path kept: key checks against a mock.
pub fn on_base(base: &str, url: &str) -> String {
    let path = url
        .split_once("://")
        .and_then(|(_, rest)| rest.find('/').map(|i| &rest[i..]))
        .unwrap_or("/");
    format!("{}{path}", base.trim_end_matches('/'))
}

impl Provider {
    /// The key's format, as a sealed form field check.
    pub fn check(&self) -> crate::sealed::Check {
        let (prefix, min, max) = self.key;
        crate::sealed::Check {
            prefix: prefix.into(),
            min: Some(min),
            max: Some(max),
            chars: Some(crate::sealed::Chars::Nospace),
        }
    }
}

/// How long a key check may take: a runtime checks its keys one after
/// another within one probe (`runtime::PROBE_TIMEOUT`, 30 seconds).
pub const KEY_CHECK_TIMEOUT: Duration = Duration::from_secs(10);

/// What a key check found.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KeyCheck {
    /// 200: the key works.
    Ok,
    /// 401 or 403: the provider refused the key.
    Bad(String),
    /// Anything else (429, 5xx, no answer): says nothing about the key.
    Unknown(String),
}

/// Checks `key` with `GET url` and `Authorization: Bearer <key>`. The key
/// is never in the outcome's text.
pub fn check_key(url: &str, key: &str, timeout: Duration) -> KeyCheck {
    let agent = ureq::AgentBuilder::new()
        .timeout(timeout)
        .redirects(0)
        .build();
    let r = agent
        .get(url)
        .set("Authorization", &format!("Bearer {key}"))
        .set("Accept", "application/json")
        .call();
    let short = |s: String| -> String {
        let s = s.replace(key, "<redacted>");
        let s = s.split_whitespace().collect::<Vec<_>>().join(" ");
        s.chars().take(200).collect()
    };
    match r {
        Ok(resp) if resp.status() == 200 => KeyCheck::Ok,
        Ok(resp) => KeyCheck::Unknown(format!("HTTP {}", resp.status())),
        Err(ureq::Error::Status(code @ (401 | 403), resp)) => {
            let body = resp.into_string().unwrap_or_default();
            KeyCheck::Bad(short(format!("wrong API key (HTTP {code}) {body}")))
        }
        Err(ureq::Error::Status(code, resp)) => {
            let body = resp.into_string().unwrap_or_default();
            KeyCheck::Unknown(short(format!("HTTP {code} {body}")))
        }
        Err(e) => KeyCheck::Unknown(short(format!("no answer: {e}"))),
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;

    /// A local stand-in for a provider: answers every request 200 when it
    /// carries `Authorization: Bearer <good>`, else 401, and reports each
    /// request line and its headers.
    pub(crate) fn mock(good: &'static str) -> (String, std::sync::mpsc::Receiver<String>) {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", l.local_addr().unwrap());
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            for s in l.incoming() {
                let Ok(mut s) = s else { break };
                let mut r = BufReader::new(s.try_clone().unwrap());
                let mut head = String::new();
                loop {
                    let mut line = String::new();
                    if r.read_line(&mut line).unwrap_or(0) == 0 || line == "\r\n" {
                        break;
                    }
                    head.push_str(&line);
                }
                let ok = head
                    .lines()
                    .any(|l| l.eq_ignore_ascii_case(&format!("authorization: Bearer {good}")));
                let (status, body) = match ok {
                    true => ("200 OK", r#"{"object":"list","data":[]}"#),
                    false => ("401 Unauthorized", r#"{"error":"invalid key"}"#),
                };
                let _ = write!(
                    s,
                    "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = tx.send(head);
            }
        });
        (base, rx)
    }

    #[test]
    fn every_provider_row_is_complete() {
        let mut ids = std::collections::BTreeSet::new();
        for p in PROVIDERS {
            let n = p.id;
            assert!(ids.insert(n), "{n}: ids are unique");
            crate::db::validate_name("provider", n).unwrap();
            assert!(!p.label.is_empty() && !p.default_model.is_empty(), "{n}");
            assert!(!p.console.is_empty(), "{n}: console");
            crate::sealed::check_env_name(p.env).unwrap();
            assert!(p.env.ends_with("_API_KEY"), "{n}: env");
            let (_, min, max) = p.key;
            assert!(0 < min && min < max, "{n}: key length");
            for u in [Some(p.key_check), p.balance, p.anthropic_url]
                .into_iter()
                .flatten()
            {
                assert!(u.starts_with("https://"), "{n}: {u}");
            }
            assert!(!p.tools.is_empty(), "{n}: tools");
            for t in p.tools {
                let h = crate::harness::get(t).unwrap_or_else(|| panic!("{n}: tool {t}"));
                assert!(h.takes_provider(p), "{n}: {t} takes it");
            }
            let claude = p.tools.contains(&"claude-code");
            assert_eq!(claude, p.anthropic_url.is_some(), "{n}: anthropic_url");
            assert_eq!(claude, p.claude_models.is_some(), "{n}: claude_models");
            // No two rows share a key file.
            assert_eq!(PROVIDERS.iter().filter(|q| q.env == p.env).count(), 1);
        }
        assert!(PROVIDERS.len() >= 2, "v1 ships two rows");
    }

    /// Each row's key check, against a local mock on the row's own path:
    /// 200 is a working key, 401 a wrong one, and the key goes as a bearer.
    #[test]
    fn each_provider_key_check_on_a_mock() {
        for p in PROVIDERS {
            let (base, seen) = mock("good-key-123");
            let url = on_base(&base, p.key_check);
            assert_eq!(
                check_key(&url, "good-key-123", KEY_CHECK_TIMEOUT),
                KeyCheck::Ok,
                "{}",
                p.id
            );
            let head = seen.recv().unwrap();
            let path = p.key_check.splitn(4, '/').nth(3).unwrap();
            assert!(
                head.starts_with(&format!("GET /{path} HTTP/1.1")),
                "{}: {head}",
                p.id
            );
            match check_key(&url, "bad-key-456", KEY_CHECK_TIMEOUT) {
                KeyCheck::Bad(m) => {
                    assert!(m.contains("wrong API key (HTTP 401)"), "{m}");
                    assert!(!m.contains("bad-key-456"), "{m}");
                }
                other => panic!("{}: {other:?}", p.id),
            }
        }
        // Nobody answering says nothing about the key.
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/models", l.local_addr().unwrap());
        drop(l);
        assert!(matches!(
            check_key(&url, "k", Duration::from_secs(2)),
            KeyCheck::Unknown(_)
        ));
    }

    #[test]
    fn harness_providers() {
        let ids = |h: &str| of_harness(h).map(|p| p.id).collect::<Vec<_>>();
        assert_eq!(ids("claude-code"), ["deepseek", "openrouter"]);
        assert!(ids("codex").is_empty());
        assert_eq!(get("deepseek").unwrap().env, "DEEPSEEK_API_KEY");
        assert!(get("anthropic").is_none());
    }
}
