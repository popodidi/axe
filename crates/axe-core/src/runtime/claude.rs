//! Claude's account windows and per-model subscription limits. Scope ids
//! are local to a login and never leave the node.
use super::*;
use std::io::{BufRead, BufReader};

pub(super) const MODEL_WINDOW: &str = "seven_day_overage_included";

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(default)]
pub struct ModelLimit {
    pub model: String,
    pub utilization: Option<f64>,
    pub resets_at: Option<i64>,
    pub held: bool,
}

impl ModelLimit {
    pub fn holds(&self, model: Option<&str>, now: i64) -> bool {
        // The CLI can choose the limited model for an implicit default.
        self.held
            && self.resets_at.is_some_and(|t| t > now)
            && model.is_none_or(|m| family(m).eq_ignore_ascii_case(&self.model))
    }

    pub fn describe(&self, at: impl Fn(i64) -> String) -> String {
        let mut s = self.model.clone();
        if let Some(t) = self.resets_at {
            s.push_str(if self.held { " out until " } else { " resets " });
            s.push_str(&at(t));
        }
        if let Some(u) = self.utilization {
            s.push_str(&format!(" ({}% used)", (u * 100.).round()));
        }
        s
    }
}

// Claude aliases and ids like claude-<family>-5-1[1m]. Strip version
// components, never a shared text prefix of two unrelated families.
fn family(model: &str) -> String {
    let lower = model.to_ascii_lowercase();
    let base = lower.strip_prefix("claude-").unwrap_or(&lower);
    let base = base.split('[').next().unwrap_or(base);
    let mut name = base
        .split('-')
        .take_while(|s| !s.starts_with(|c: char| c.is_ascii_digit()))
        .collect::<Vec<_>>()
        .join("-");
    if name.is_empty() {
        name = base.to_string();
    }
    if let Some(first) = name.get_mut(..1) {
        first.make_ascii_uppercase();
    }
    name
}

pub fn listed_limits(r: &Value) -> Vec<ModelLimit> {
    r["model_limits"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|v| serde_json::from_value::<ModelLimit>(v.clone()).ok())
        .filter(|l| !l.model.is_empty())
        .collect()
}

/// A healthy account alone does not resolve a model notice.
pub fn model_notice_resolved(r: &Value, data: &Value, nearly: bool, now: i64) -> bool {
    data["window"].as_i64().is_some_and(|w| now >= w)
        || listed_limits(r).iter().any(|l| {
            data["model"] == l.model && (l.resets_at != data["window"].as_i64() || l.held == nearly)
        })
}

impl Runtime {
    pub fn model_hold(&self, model: Option<&str>, now: i64) -> Option<&ModelLimit> {
        self.health
            .model_limits
            .values()
            .filter(|l| l.holds(model, now))
            .max_by_key(|l| l.resets_at)
    }
}

fn reset(v: &Value) -> Option<i64> {
    let t = v["resetsAt"].as_i64().or_else(|| v["resets_at"].as_i64())?;
    Some(if t > 100_000_000_000 { t / 1000 } else { t })
}

/// When the failed run's quota is over: the rejected account window's own
/// reset, never the model's. Without an account rejection, the headline's.
pub(crate) fn retry_at(info: &Value) -> Option<i64> {
    match account(info).filter(|q| q["status"] == "rejected") {
        Some(q) => q["resets_at"].as_i64(),
        None => reset(info),
    }
}

fn account(info: &Value) -> Option<Value> {
    let windows = &info["unifiedWindows"];
    let kind = info["rateLimitType"].as_str();
    // A simultaneous account rejection takes precedence, even if the
    // headline is the model window. Do not borrow its reset for the week.
    let headline = |k: &str| kind == Some(k);
    let end = |k: &str| reset(&windows[k]).or_else(|| if headline(k) { reset(info) } else { None });
    let rejected = ["five_hour", "seven_day"]
        .into_iter()
        .filter(|k| {
            windows[*k]["status"] == "rejected" || (headline(k) && info["status"] == "rejected")
        })
        .max_by_key(|k| end(k));
    let selected = rejected.or_else(|| match kind {
        Some(MODEL_WINDOW) => ["seven_day", "five_hour"]
            .into_iter()
            .find(|k| windows[*k].is_object()),
        _ => kind,
    });
    if kind == Some(MODEL_WINDOW) && selected.is_none() {
        return None;
    }
    let w = selected.map_or(&Value::Null, |k| &windows[k]);
    let top = if selected == kind { info } else { &Value::Null };
    let status = if rejected.is_some() {
        Some("rejected")
    } else {
        top["status"].as_str().or_else(|| w["status"].as_str())
    };
    Some(json!({
        "status":status, "window":selected,
        "utilization": w["utilization"].as_f64().or_else(||top["utilization"].as_f64()),
        "resets_at": reset(w).or_else(||reset(top)),
    }))
}

fn reports(path: &Path, mut visit: impl FnMut(&Value, Option<&str>)) {
    let Ok(file) = std::fs::File::open(path) else {
        return;
    };
    let mut model = None;
    for line in BufReader::new(file).split(b'\n').map_while(Result::ok) {
        let text = String::from_utf8_lossy(&line);
        if !text.contains("rate_limit_event") && !text.contains("\"init\"") {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(text.trim()) else {
            continue;
        };
        if v["type"] == "system" && v["subtype"] == "init" {
            model = v["model"]
                .as_str()
                .filter(|m| !m.is_empty() && *m != "default")
                .map(String::from);
        }
        if v["type"] == "rate_limit_event" && v["rate_limit_info"].is_object() {
            visit(&v["rate_limit_info"], model.as_deref());
        }
    }
}

/// The latest Claude account window, independent of its model limits.
pub fn quota_from_log(path: &Path) -> Option<Value> {
    let mut q = None;
    reports(path, |info, _| {
        if let Some(w) = account(info) {
            q = Some(w)
        }
    });
    q
}

impl Registry {
    /// Read all events so a later partial report cannot erase a claim.
    /// The bool identifies a final model rejection for the failed-exit path:
    /// false when an account window was rejected too and only that path's
    /// default hold can cover it, as the report named no reset.
    pub fn record_claude(
        &mut self,
        name: &str,
        path: &Path,
        model: Option<&str>,
    ) -> (Vec<Alert>, bool) {
        let Some(rt) = self.get_mut(name) else {
            return (vec![], false);
        };
        let now = unix_now();
        // An older run finishing concurrently must not erase an account
        // rejection before tick applies it.
        let mut quota = rt
            .health
            .quota
            .clone()
            .filter(|q| quota_hold(q, now).is_some());
        let mut scoped = false;
        let before = rt.health.model_limits.clone();
        reports(path, |info, actual| {
            scoped = info["rateLimitType"] == MODEL_WINDOW && info["status"] == "rejected";
            if let Some(mut q) = account(info) {
                // A scoped headline can carry a partial account window.
                // Keep a known reset only for that very same account window.
                if q["resets_at"].is_null() {
                    if let Some(old) = quota.as_ref().or(rt.health.quota.as_ref()).filter(|old| {
                        old["window"] == q["window"] && reset(old).is_some_and(|t| t > now)
                    }) {
                        q["resets_at"] = old["resets_at"].clone();
                    }
                }
                let hold = quota_hold(&q, now);
                scoped &= q["status"] != "rejected" || hold.is_some();
                if quota.as_ref().and_then(|old| quota_hold(old, now)) <= hold {
                    quota = Some(q);
                }
            }
            rt.health.update_models(info, actual.or(model), now);
        });
        let mut alerts = Vec::new();
        if before != rt.health.model_limits {
            for l in rt.health.model_limits.values() {
                let Some(t) = l.resets_at.filter(|t| *t > now) else {
                    continue;
                };
                let class = if l.held {
                    QUOTA_EXHAUSTED
                } else if nearly(l) {
                    NEARLY_OUT
                } else {
                    continue;
                };
                let key = format!("{}:{class}", l.model);
                if rt.health.model_notices.insert(key, t) == Some(t) {
                    continue;
                }
                alerts.push(Alert {
                    runtime: name.into(),
                    harness: rt.harness.clone(),
                    state: if l.held { LIMITED } else { OK }.into(),
                    class: class.into(),
                    message: String::new(),
                    until: Some(t),
                    quota: Some(json!(l)),
                    provider: None,
                });
            }
            if let Err(e) = rt.save() {
                crate::warn!("axe node: runtime {name}: {e:#}");
            }
        }
        if let Some(q) = quota {
            alerts.extend(self.set_quota(name, q));
        }
        (alerts, scoped)
    }
}

fn nearly(l: &ModelLimit) -> bool {
    l.utilization
        .is_some_and(|u| u >= crate::routing::NEARLY_OUT)
}

impl Health {
    fn update_models(&mut self, info: &Value, model: Option<&str>, now: i64) {
        let scopes = &info["usageScopes"];
        let claim = &scopes["claimed"];
        let window = &info["unifiedWindows"][MODEL_WINDOW];
        let headline = info["rateLimitType"] == MODEL_WINDOW;
        let id = claim["usage_scope"].as_str().filter(|s| !s.is_empty());
        if id.is_some() || (!scopes.is_object() && (headline || window.is_object())) {
            let name = model
                .filter(|s| {
                    !s.eq_ignore_ascii_case("default")
                        && crate::rule::check_param("model", s).is_ok()
                })
                .map(family);
            // Older clients may name only the window. Reuse the learned
            // row, or keep it by family until the first claim supplies an id.
            let previous = name.as_ref().and_then(|m| {
                self.model_limits
                    .iter()
                    .find(|(_, l)| &l.model == m)
                    .map(|(k, _)| k.clone())
            });
            let key = id
                .map(|s| format!("scope:{s}"))
                .or_else(|| previous.clone())
                .or_else(|| name.as_ref().map(|m| format!("model:{m}")));
            if let Some(key) = key {
                if let Some(old) = previous.filter(|p| p != &key) {
                    if let Some(l) = self.model_limits.remove(&old) {
                        self.model_limits.insert(key.clone(), l);
                    }
                }
                if let Some(model) = name {
                    self.model_limits
                        .entry(key.clone())
                        .or_insert_with(|| ModelLimit {
                            model,
                            ..Default::default()
                        });
                }
                if let Some(l) = self.model_limits.get_mut(&key) {
                    let share = claim["utilization"]
                        .as_f64()
                        .or_else(|| window["utilization"].as_f64())
                        .or_else(|| headline.then(|| info["utilization"].as_f64()).flatten());
                    let t = reset(window)
                        .or_else(|| reset(claim))
                        .or_else(|| headline.then(|| reset(info)).flatten());
                    let rejected = window["status"] == "rejected"
                        || (headline && info["status"] == "rejected");
                    l.update(share, t, rejected, now);
                }
            }
        }
        if let Some(others) = scopes["others"].as_object() {
            for (id, o) in others {
                if let Some(l) = self.model_limits.get_mut(&format!("scope:{id}")) {
                    l.update(
                        o["utilization"].as_f64(),
                        reset(o),
                        o["status"] == "rejected",
                        now,
                    );
                }
            }
        }
    }
}

impl ModelLimit {
    fn update(&mut self, share: Option<f64>, t: Option<i64>, rejected: bool, now: i64) {
        self.utilization = share.or(self.utilization);
        if !self.holds(None, now) {
            self.resets_at = t.or(self.resets_at);
            self.held = rejected && self.resets_at.is_some_and(|t| t > now);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_legacy_window_keeps_its_share_and_never_counts_as_the_account_week() {
        let mut health = Health::default();
        let mut info = json!({"rateLimitType":MODEL_WINDOW,"status":"allowed_warning","resetsAt":200,"utilization":0.99});
        health.update_models(&info, Some("claude-example-5-1"), 100);
        assert!(account(&info).is_none());
        info["status"] = json!("rejected");
        info["utilization"] = Value::Null;
        info["usageScopes"] = json!({"claimed":{"usage_scope":"id"}});
        health.update_models(&info, Some("example"), 100);
        assert_eq!(health.model_limits.len(), 1);
        let limit = &health.model_limits["scope:id"];
        assert_eq!(limit.utilization, Some(0.99));
        assert!(limit.holds(Some("claude-example-6[1m]"), 100));
        assert!(!limit.holds(Some("example-pro"), 100));
        let q =
            json!({"status":"rejected","window":MODEL_WINDOW,"resets_at":200,"utilization":1.0});
        assert_eq!(nearly_out_window(&q, None), None);
        assert_eq!(quota_hold(&q, 100), None);

        // An account rejection in the same report keeps its own reset.
        info["unifiedWindows"] =
            json!({"seven_day":{"status":"rejected","resetsAt":300,"utilization":1}});
        let q = account(&info).unwrap();
        assert_eq!(q["window"], "seven_day");
        assert_eq!(quota_hold(&q, 100), Some(300));
    }
}
