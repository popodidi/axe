//! Whether anything may be sent. Every answer but a clear yes is no.
use super::super::choices::Choices;
use crate::config::{Telemetry, TelemetryLevel};

/// Where this build sends to. No build has a destination yet, so nothing is
/// sent unless `[telemetry] endpoint` names one.
const DESTINATION: Option<&str> = None;

/// What may be sent, and from when on.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Allowed {
    pub basic_since: Option<u64>,
    pub usage_since: Option<u64>,
    /// Whether agents may send reports on their own, for the version check.
    pub auto_reports: bool,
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
    let Some(notice) = c.notice_at.filter(|_| c.basic != Some(false)) else {
        return Allowed::default();
    };
    let usage = cfg.send == TelemetryLevel::Usage && c.usage == Some(true);
    Allowed {
        // Off and on again starts anew.
        basic_since: Some(notice.max(c.basic_at.unwrap_or(0))),
        // Without the time of the answer it is not known what it covers.
        usage_since: c.usage_at.filter(|_| usage),
        auto_reports: c.auto_reports,
    }
}
