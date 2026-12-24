//! Whether anything may be sent. Every answer but a clear yes is no.
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::config::{Telemetry, TelemetryLevel};

/// Where this build sends to. No build has a destination yet, so nothing is
/// sent unless `[telemetry] endpoint` names one.
const DESTINATION: Option<&str> = None;

/// What the user was told and said, in `<dir>/choices.json`: one answer for
/// all of Axe on this machine that shares the folder.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Choices {
    /// When the notice about Basic was shown (Unix seconds). Before that
    /// nothing is sent, and nothing from before it ever is.
    pub notice_at: Option<u64>,
    /// The answer about Usage, and when it was given.
    pub usage: Option<bool>,
    pub usage_at: Option<u64>,
}

impl Choices {
    /// A file that is missing or cannot be read is no answer.
    pub fn read(dir: &Path) -> Choices {
        std::fs::read(dir.join("choices.json"))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default()
    }
}

/// What may be sent, and from when on.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Allowed {
    pub basic_since: Option<u64>,
    pub usage_since: Option<u64>,
}

/// The configured destination without its last `/`, if batches may go there:
/// `https`, or plain `http` to this machine.
pub fn destination(cfg: &Telemetry) -> Option<String> {
    let set = Some(cfg.endpoint.trim()).filter(|e| !e.is_empty());
    let url = set.or(DESTINATION)?.trim_end_matches('/');
    valid(url).then(|| url.to_string())
}

/// Whether `[telemetry] endpoint` is one that may be used.
pub fn valid(url: &str) -> bool {
    let Some((scheme, rest)) = url.split_once("://") else {
        return false;
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    let host = match authority.strip_prefix('[') {
        Some(v6) => v6.split(']').next().unwrap_or_default(),
        None => authority.split(':').next().unwrap_or_default(),
    };
    let here = matches!(host, "127.0.0.1" | "::1" | "localhost");
    let plain = !authority.contains('@') && !rest.contains(['?', '#']);
    !host.is_empty() && plain && (scheme == "https" || scheme == "http" && here)
}

/// Whether the machine's settings let anything out at all: the log is on, no
/// `DO_NOT_TRACK`, a destination, and `[telemetry] send` is not `off`.
pub fn possible(cfg: &Telemetry) -> Option<String> {
    if super::super::off_because(cfg).is_some() || cfg.send == TelemetryLevel::Off {
        return None;
    }
    destination(cfg)
}

/// What the user's answers add to [`possible`].
pub fn allowed(cfg: &Telemetry, c: &Choices) -> Allowed {
    let Some(basic_since) = c.notice_at else {
        return Allowed::default();
    };
    let usage = cfg.send == TelemetryLevel::Usage && c.usage == Some(true);
    Allowed {
        basic_since: Some(basic_since),
        // Without the time of the answer it is not known what it covers.
        usage_since: c.usage_at.filter(|_| usage),
    }
}
