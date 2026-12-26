//! Whether anything may be sent. Every answer but a clear yes is no.
use super::super::choices::Choices;
use crate::config::{Telemetry, TelemetryLevel};

/// Where a release build sends to. A debug build (`cargo run`, the tests) has
/// no destination: it sends nothing unless `[telemetry] endpoint` names one.
/// Axe (macOS) has the same address (`desktop/src/main/telemetry/config.ts`).
const DESTINATION: Option<&str> = match cfg!(debug_assertions) {
    true => None,
    false => Some("https://telemetry.axe-os.io"),
};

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

/// The most this machine may send: its own `[telemetry] send`, and what the
/// admins of the servers that Axe (macOS) here uses allow. The app keeps that
/// in `servers-axe.json`, and Axe Edge in `servers-edge.json`
/// (`desktop/src/main/telemetry/privacy.ts`). One that cannot be read allows
/// nothing.
pub fn most(cfg: &Telemetry) -> TelemetryLevel {
    let dir = super::super::expand_tilde(&cfg.dir);
    let mut most = cfg.send;
    for name in ["servers-axe.json", "servers-edge.json"] {
        let known: Vec<TelemetryLevel> = match std::fs::read(dir.join(name)) {
            Ok(b) => {
                serde_json::from_slice::<std::collections::HashMap<String, TelemetryLevel>>(&b)
                    .map_or(vec![TelemetryLevel::Off], |m| m.into_values().collect())
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => vec![],
            Err(_) => vec![TelemetryLevel::Off],
        };
        for max in known {
            most = match (most, max) {
                (TelemetryLevel::Off, _) | (_, TelemetryLevel::Off) => TelemetryLevel::Off,
                (TelemetryLevel::Basic, _) | (_, TelemetryLevel::Basic) => TelemetryLevel::Basic,
                _ => TelemetryLevel::Usage,
            };
        }
    }
    most
}

/// What the user's answers and the servers' admins add to [`possible`].
pub fn allowed(cfg: &Telemetry, c: &Choices) -> Allowed {
    let most = most(cfg);
    let on = c.basic != Some(false) && most != TelemetryLevel::Off;
    let Some(notice) = c.notice_at.filter(|_| on) else {
        return Allowed::default();
    };
    let usage = most == TelemetryLevel::Usage && c.usage == Some(true);
    Allowed {
        // Off and on again starts anew.
        basic_since: Some(notice.max(c.basic_at.unwrap_or(0))),
        // Without the time of the answer it is not known what it covers.
        usage_since: c.usage_at.filter(|_| usage),
        auto_reports: c.auto_reports,
    }
}
