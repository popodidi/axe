//! The server's watch on its node (store doc
//! harvis/docs/decisions/axe-node-server-skew.md, section 1.7): the
//! `axe_node_state` gauge and one owner message per event, sent by the
//! server itself so that it works while the node and every bot are down.
//!
//! Events: the node is silent for `[server] node_silent_seconds` (again at
//! 1 h of silence, then every 6 h); it registered below `min_protocol` and
//! does not upgrade itself (`auto_upgrade` off, or a node too old to say);
//! its self-upgrade failed. One "node back" message closes an episode that
//! sent any of them, once the node is `ok` again.
//!
//! The watch is pure: the server feeds it what it saw ([`Seen`]) and the
//! time, and sends what [`Watch::step`] returns. Its memory is the server
//! process's: after a server restart a node still silent is reported once
//! more.

use serde::Deserialize;

/// Every `state` value of `axe_node_state`.
pub const STATES: [&str; 4] = ["ok", "upgrade_required", "upgrading", "silent"];

/// Seconds without a report after which the node counts as silent in the
/// gauge: the node lease (`admission::REPORT_STALE`).
pub const STALE: u64 = crate::admission::REPORT_STALE.as_secs();

/// The second silence alert, at this much silence.
pub const REPEAT_FIRST: u64 = 3600;
/// Then one every this many seconds.
pub const REPEAT_EVERY: u64 = 6 * 3600;

/// A self-upgrade step the node reports (`POST /api/dispatcher/upgrade`).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Upgrade {
    /// `upgrading`, `failed` or `done`.
    pub state: String,
    /// The build it upgrades from and to (`build.artifact`, e.g.
    /// `sha-<commit>` or `v0.9.1`).
    #[serde(default)]
    pub from: Option<String>,
    #[serde(default)]
    pub to: Option<String>,
    /// Why it failed (fetch, digest or start check).
    #[serde(default)]
    pub error: Option<String>,
}

/// What the server knows of one node at one moment.
#[derive(Debug, Clone, Default)]
pub struct Seen {
    /// The node's id; alerts name it.
    pub node: String,
    /// When the node last reported (epoch seconds); `None`: no node has
    /// ever connected (no lease and no report), so nothing is watched.
    pub last_report: Option<u64>,
    /// The protocol level of its last `register` (`None`: not since the
    /// server started).
    pub protocol: Option<u32>,
    pub min_protocol: u32,
    /// Its `auto_upgrade` mode is `breaking` or `match`: below
    /// `min_protocol` it upgrades itself (and says so) instead of waiting.
    pub self_upgrades: bool,
    /// Its last reported self-upgrade step, until it reports another or
    /// registers on the target build.
    pub upgrade: Option<Upgrade>,
}

impl Seen {
    fn below_min(&self) -> bool {
        self.protocol.is_some_and(|p| p < self.min_protocol)
    }

    fn failed(&self) -> Option<&Upgrade> {
        self.upgrade.as_ref().filter(|u| u.state == "failed")
    }

    fn upgrading(&self) -> bool {
        self.upgrade
            .as_ref()
            .is_some_and(|u| u.state == "upgrading")
    }
}

/// The gauge's state at `now`, or `None` when no node is known. Silent:
/// no report for [`STALE`], or for `silent_after` when that is shorter
/// (the moment the first silence alert is due).
pub fn state(seen: &Seen, now: u64, silent_after: u64) -> Option<&'static str> {
    let last = seen.last_report?;
    Some(if now.saturating_sub(last) >= STALE.min(silent_after) {
        "silent"
    } else if seen.upgrading() {
        "upgrading"
    } else if seen.below_min() || seen.failed().is_some() {
        "upgrade_required"
    } else {
        "ok"
    })
}

/// How many silence alerts are due after `age` seconds of silence: the
/// first at `after`, then at [`REPEAT_FIRST`] and every [`REPEAT_EVERY`]
/// after it (repeats at or before `after` are skipped).
pub fn silence_alerts_due(age: u64, after: u64) -> u64 {
    if age < after {
        return 0;
    }
    if age < REPEAT_FIRST {
        return 1;
    }
    let reached = (age - REPEAT_FIRST) / REPEAT_EVERY + 1;
    let skipped = if after >= REPEAT_FIRST {
        (after - REPEAT_FIRST) / REPEAT_EVERY + 1
    } else {
        0
    };
    1 + reached.saturating_sub(skipped)
}

/// The episode so far: what the owner has been told.
#[derive(Debug, Default)]
pub struct Watch {
    /// The silent spell (its last report) and how many alerts it sent.
    silence: Option<(u64, u64)>,
    below_min_told: bool,
    /// The failed upgrade already reported.
    failed_told: Option<Upgrade>,
    /// Any alert went out since the node was last `ok`.
    told: bool,
}

impl Watch {
    /// The messages due at `now` (oldest event first), each to be sent once.
    /// `silent_after` is `[server] node_silent_seconds`.
    pub fn step(&mut self, seen: &Seen, now: u64, silent_after: u64) -> Vec<String> {
        let Some(last) = seen.last_report else {
            *self = Watch::default();
            return Vec::new();
        };
        let mut out = Vec::new();
        let age = now.saturating_sub(last);
        if age >= silent_after.max(1) {
            let due = silence_alerts_due(age, silent_after.max(1));
            let sent = match self.silence {
                Some((spell, n)) if spell == last => n,
                _ => 0,
            };
            if due > sent {
                out.push(silent_text(&seen.node, age, sent));
                self.told = true;
            }
            self.silence = Some((last, due.max(sent)));
            return out;
        }
        let silence = self
            .silence
            .take()
            .map(|(spell, _)| now.saturating_sub(spell));
        if seen.below_min() && !seen.self_upgrades && !seen.upgrading() {
            if !self.below_min_told {
                out.push(below_min_text(seen));
                self.below_min_told = true;
                self.told = true;
            }
        } else if !seen.below_min() {
            self.below_min_told = false;
        }
        match seen.failed() {
            Some(u) if self.failed_told.as_ref() != Some(u) => {
                out.push(failed_text(&seen.node, u));
                self.failed_told = Some(u.clone());
                self.told = true;
            }
            Some(_) => {}
            None => self.failed_told = None,
        }
        if self.told && out.is_empty() && state(seen, now, silent_after) == Some("ok") {
            out.push(back_text(&seen.node, silence));
            *self = Watch::default();
        }
        out
    }
}

fn span(secs: u64) -> String {
    match secs {
        s if s < 120 => format!("{s} s"),
        s if s < 2 * 3600 => format!("{} min", s / 60),
        s if s < 2 * 86400 => format!("{} h", s / 3600),
        s => format!("{} d", s / 86400),
    }
}

/// `axe node` or `axe node <id>`: how an alert names its node.
fn who(node: &str) -> String {
    if node.is_empty() {
        "axe node".into()
    } else {
        format!("axe node {node}")
    }
}

fn silent_text(node: &str, age: u64, sent: u64) -> String {
    let again = if sent > 0 { " (still)" } else { "" };
    format!(
        "{} silent{again}: no report for {}. No task or bot runs on it until it is back. \
         Check the node on its host (is `axe node` running? its log names the error).",
        who(node),
        span(age)
    )
}

fn below_min_text(seen: &Seen) -> String {
    format!(
        "{} needs an upgrade: it speaks protocol {}, this server needs {} or newer, \
         and it does not upgrade itself (auto_upgrade off). It takes no new work; what it \
         runs finishes. Run `axe upgrade` on the node's host, then restart the node.",
        who(&seen.node),
        seen.protocol.unwrap_or(0),
        seen.min_protocol
    )
}

fn failed_text(node: &str, u: &Upgrade) -> String {
    let from = u.from.as_deref().unwrap_or("its build");
    let to = u.to.as_deref().unwrap_or("the server's build");
    let why = u.error.as_deref().unwrap_or("no reason given");
    format!(
        "{} self-upgrade failed ({from} -> {to}): {why}. It stays paused on {from}. \
         Upgrade it by hand (`axe upgrade` on its host), then restart the node.",
        who(node)
    )
}

fn back_text(node: &str, silence: Option<u64>) -> String {
    match silence {
        Some(s) => format!(
            "{} back: reporting again after {} of silence.",
            who(node),
            span(s)
        ),
        None => format!("{} back: reporting normally again.", who(node)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn seen(last: u64) -> Seen {
        Seen {
            last_report: Some(last),
            protocol: Some(1),
            min_protocol: 0,
            ..Seen::default()
        }
    }

    #[test]
    fn silence_schedule_is_10_min_1_h_then_every_6_h() {
        let at = |age| silence_alerts_due(age, 600);
        assert_eq!(
            [at(599), at(600), at(3599), at(3600), at(3600 + 21599)],
            [0, 1, 1, 2, 2]
        );
        assert_eq!([at(3600 + 21600), at(3600 + 2 * 21600)], [3, 4]);
        // A threshold past the first repeat skips the repeats before it.
        assert_eq!(silence_alerts_due(7200, 7200), 1);
        assert_eq!(silence_alerts_due(3600 + 21600, 7200), 2);
    }

    #[test]
    fn one_alert_per_threshold_and_one_back() {
        let mut w = Watch::default();
        let s = seen(1000);
        assert!(w.step(&s, 1005, 600).is_empty());
        assert_eq!(state(&s, 1005, 600), Some("ok"));
        assert_eq!(state(&s, 1061, 600), Some("silent"));
        assert!(w.step(&s, 1599, 600).is_empty());
        let m = w.step(&s, 1600, 600);
        assert_eq!(m.len(), 1);
        assert!(m[0].contains("no report for 10 min"), "{m:?}");
        // Every tick until the next threshold says nothing.
        for t in (1601..4600).step_by(7) {
            assert!(w.step(&s, t, 600).is_empty(), "{t}");
        }
        let m = w.step(&s, 4600, 600);
        assert!(m[0].contains("still") && m[0].contains("60 min"), "{m:?}");
        assert!(w.step(&s, 4600 + 21599, 600).is_empty());
        assert_eq!(w.step(&s, 4600 + 21600, 600).len(), 1);
        // It reports again: one "back", then nothing.
        let s = seen(30000);
        let m = w.step(&s, 30001, 600);
        assert_eq!(m.len(), 1);
        assert!(m[0].starts_with("axe node back"), "{m:?}");
        assert!(w.step(&s, 30002, 600).is_empty());
        // A short gap under the threshold sends nothing at all.
        let s = seen(40000);
        assert!(w.step(&s, 40500, 600).is_empty());
        assert!(w.step(&seen(40501), 40502, 600).is_empty());
    }

    #[test]
    fn a_server_restart_mid_silence_reports_once() {
        // A fresh watch (server restarted) at 3 h of silence: one alert,
        // not one per missed threshold.
        let mut w = Watch::default();
        let s = seen(0);
        assert_eq!(w.step(&s, 3 * 3600, 600).len(), 1);
        assert!(w.step(&s, 3 * 3600 + 5, 600).is_empty());
    }

    #[test]
    fn below_min_alerts_once_only_when_the_node_will_not_upgrade_itself() {
        let mut w = Watch::default();
        let mut s = seen(100);
        s.min_protocol = 2;
        assert_eq!(state(&s, 101, 600), Some("upgrade_required"));
        let m = w.step(&s, 101, 600);
        assert_eq!(m.len(), 1);
        assert!(
            m[0].contains("protocol 1") && m[0].contains("needs 2"),
            "{m:?}"
        );
        // It keeps registering (a restart loop): still one message.
        assert!(w.step(&seen_at(&s, 200), 201, 600).is_empty());
        // Upgraded by hand: back.
        let mut up = seen_at(&s, 300);
        up.protocol = Some(2);
        let m = w.step(&up, 301, 600);
        assert!(m.len() == 1 && m[0].starts_with("axe node back"), "{m:?}");
        // A self-upgrading node below min says nothing: it upgrades (and a
        // failure is its own alert).
        let mut w = Watch::default();
        let mut s = seen(100);
        s.min_protocol = 2;
        s.self_upgrades = true;
        assert!(w.step(&s, 101, 600).is_empty());
    }

    fn seen_at(s: &Seen, last: u64) -> Seen {
        Seen {
            last_report: Some(last),
            ..s.clone()
        }
    }

    #[test]
    fn upgrading_then_failed_then_back() {
        let mut w = Watch::default();
        let mut s = seen(100);
        s.upgrade = Some(Upgrade {
            state: "upgrading".into(),
            from: Some("sha-a".into()),
            to: Some("sha-b".into()),
            error: None,
        });
        assert_eq!(state(&s, 101, 600), Some("upgrading"));
        assert!(w.step(&s, 101, 600).is_empty());
        s.upgrade = Some(Upgrade {
            state: "failed".into(),
            error: Some("sha256 mismatch".into()),
            ..s.upgrade.clone().unwrap()
        });
        assert_eq!(state(&s, 102, 600), Some("upgrade_required"));
        let m = w.step(&s, 102, 600);
        assert!(
            m.len() == 1 && m[0].contains("sha-a -> sha-b") && m[0].contains("sha256 mismatch"),
            "{m:?}"
        );
        assert!(w.step(&s, 103, 600).is_empty());
        // A retry that fails the same way is the same failure; a new one is told.
        s.upgrade.as_mut().unwrap().error = Some("start check failed".into());
        assert_eq!(w.step(&s, 104, 600).len(), 1);
        // Registered on the target build: the failure clears, back.
        s.upgrade = None;
        let m = w.step(&s, 105, 600);
        assert!(m.len() == 1 && m[0].starts_with("axe node back"), "{m:?}");
    }

    #[test]
    fn no_node_no_state_no_alerts() {
        let mut w = Watch::default();
        let s = Seen::default();
        assert_eq!(state(&s, 10_000, 600), None);
        assert!(w.step(&s, 10_000, 600).is_empty());
    }
}
