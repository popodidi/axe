//! How the node loop takes work (`crate::push`, store doc
//! harvis/docs/decisions/axe-multi-node-affinity-dispatch.md §3): the server
//! pushes it. Each `dispatch_task` or `dispatch_bot` is claimed with its
//! fence and spawned, then answered `accepted`; one the node has
//! no room for, or whose fence moved on, is answered with the reason (a
//! `nack`), with the node's room, and the server offers it again later.
//! The node tells its room at once when it changes (`node_telemetry`); a
//! single pass (`axe node --once`) asks for what is ready now instead
//! ([`Dispatcher::take_pass`]).
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use anyhow::{bail, Result};
use serde_json::{json, Value};

use super::{now_unix, Dispatcher, NoPick};
use crate::bot::Claimed;
use crate::db;

/// How long [`Dispatcher::take_pass`] waits for the server's next word.
const PASS_SILENT: Duration = Duration::from_secs(60);

impl Dispatcher {
    /// One pass: takes what the server has ready for this node until no more
    /// fits or nothing more is ready.
    pub(super) fn take_pass(&mut self) -> Result<()> {
        let server = self.store.server.lock().unwrap().clone();
        if let Some(why) = crate::node_link::too_old(&server) {
            bail!("{why}");
        }
        let mut asked = None;
        let mut heard = Instant::now();
        while !self.store.stop.load(Ordering::SeqCst) {
            // A new link knows of no pass: ask again on it.
            if asked != Some(self.store.push.link()) {
                // A paused gate gets a fresh reading; one that admits takes
                // one for each offer.
                if let Some(g) = &mut self.gate {
                    let _ = (
                        g.admitting() || g.check(),
                        g.bots_admitting() || g.check_bots(),
                    );
                }
                // Deferred fallbacks the gate still holds go before new tasks.
                let mut room = self.telemetry();
                if !self.deferred.is_empty() {
                    room["tasks"] = json!(false);
                }
                asked = self.store.push.ask_pass(room);
            }
            // Before the last look at the inbox: its offers all came first.
            let over = asked.is_some_and(|l| self.store.push.pass_ended(l));
            if !self.store.push.inbox.lock().unwrap().is_empty() {
                self.take_dispatches()?;
                heard = Instant::now();
            } else if over {
                return Ok(());
            } else if heard.elapsed() >= PASS_SILENT {
                bail!(
                    "the server neither offered work nor ended the pass for {}s",
                    PASS_SILENT.as_secs()
                );
            } else {
                std::thread::sleep(Duration::from_millis(5));
            }
        }
        Ok(())
    }

    /// Logs once when no runtime is healthy, so no task comes, and when one
    /// is again.
    fn log_runtime_hold(&mut self) {
        let now = now_unix();
        let held = (!self.runtimes.any_healthy(now)).then(|| {
            let all: Vec<&str> = self
                .runtimes
                .runtimes
                .iter()
                .map(|r| r.harness.as_str())
                .collect();
            self.unhealthy_states(&all, now)
        });
        if held == self.runtime_hold_logged {
            return;
        }
        match &held {
            Some(_) if self.runtimes.runtimes.is_empty() => axe_core::info!(
                "axe node: claims held: no runtime; add one with `axe runtimes add <harness>` \
                 or the portal's Runtimes view"
            ),
            Some(why) => axe_core::info!("axe node: claims held: no healthy runtime ({why})"),
            None => axe_core::info!("axe node: a runtime is healthy again; claiming"),
        }
        self.runtime_hold_logged = held;
    }

    /// The node's room for the server's scheduler.
    pub(super) fn telemetry(&mut self) -> Value {
        self.log_runtime_hold();
        let paused = matches!(self.skew, crate::self_upgrade::Step::Pause(_));
        let held = self.hold().reason().is_some();
        let gate = self.gate.as_ref().is_none_or(|g| g.admitting());
        let gate_bots = self.gate.as_ref().is_none_or(|g| g.bots_admitting());
        let healthy = self.runtimes.any_healthy(now_unix());
        let tasks_free =
            self.cfg.pool_total() as i64 - (self.live_tasks() + self.deferred.len()) as i64;
        let bots_free = self
            .cfg
            .pool_bots()
            .map(|n| n as i64 - self.live_bots() as i64);
        let exiting = self.exiting();
        json!({
            "tasks_free": tasks_free.max(0),
            "bots_free": bots_free.map(|f| f.max(0)),
            "tasks": !exiting && !paused && !held && gate && healthy
                && !self.server_drain().draining,
            "bots": !paused && gate_bots,
        })
    }

    /// Tells the server the node's room when it changed.
    pub(super) fn send_telemetry(&mut self) {
        let t = self.telemetry();
        self.store.push.telemetry(t);
    }

    /// Claims and spawns the pushed dispatches waiting, answering each.
    pub(super) fn take_dispatches(&mut self) -> Result<()> {
        loop {
            let Some(d) = self.store.push.inbox.lock().unwrap().pop_front() else {
                return Ok(());
            };
            let status = match d.kind.as_str() {
                "dispatch_task" => self.pushed_task(&d)?,
                "dispatch_bot" => self.pushed_bot(&d)?,
                _ => "unsupported",
            };
            let telemetry = self.telemetry();
            axe_core::info!(
                "axe node: {} {} (fence {}): {status}",
                d.kind,
                d.work["bot"].as_str().map_or_else(
                    || format!("task {}", d.work["id"]),
                    |b| format!("bot {b} {}", d.work["context"].as_str().unwrap_or("")),
                ),
                d.fence
            );
            self.store.push.answer(&d, status, telemetry);
        }
    }

    /// A pushed task: claimed at its fence when the node has room.
    fn pushed_task(&mut self, d: &crate::push::Dispatch) -> Result<&'static str> {
        if self.exiting() || self.server_drain().draining {
            return Ok("draining");
        }
        if matches!(self.skew, crate::self_upgrade::Step::Pause(_))
            || self.hold().reason().is_some()
        {
            return Ok("admission_blocked");
        }
        if self.live_tasks() + self.deferred.len() >= self.cfg.pool_total() {
            return Ok("busy");
        }
        if !self.runtimes.any_healthy(now_unix()) {
            return Ok("runtime_unhealthy");
        }
        if let Some(g) = &mut self.gate {
            if !g.check() {
                return Ok("admission_blocked");
            }
        }
        let Ok(next) = serde_json::from_value::<db::Ready>(d.work.clone()) else {
            return Ok("unsupported");
        };
        Ok(match self.admit_one(&next, d.fence)? {
            true => "accepted",
            false => "stale_fence",
        })
    }

    /// A pushed bot context: claimed at its fence when the bot pool has
    /// room and the bot's runtime is healthy.
    fn pushed_bot(&mut self, d: &crate::push::Dispatch) -> Result<&'static str> {
        if matches!(self.skew, crate::self_upgrade::Step::Pause(_)) {
            return Ok("admission_blocked");
        }
        if !self.bot_slot_free() {
            return Ok("busy");
        }
        if let Some(g) = &mut self.gate {
            if !g.check_bots() {
                return Ok("admission_blocked");
            }
        }
        let (Some(name), Some(context)) = (d.work["bot"].as_str(), d.work["context"].as_str())
        else {
            return Ok("unsupported");
        };
        let held = format!("{name} {context}");
        let (config, pick) = self.bot_pick(name, context)?;
        let pick = match pick {
            Ok(p) => {
                if self.bots_held.remove(&held).is_some() {
                    axe_core::info!(
                        "axe node: bot {name}: runtime {} healthy; running (context {context})",
                        p.agent
                    );
                }
                p
            }
            Err(NoPick::Unhealthy { note, .. } | NoPick::Missing(note)) => {
                if self.bots_held.get(&held) != Some(&note) {
                    axe_core::info!("axe node: bot {name} held: {note} (context {context})");
                    self.bots_held.insert(held, note);
                }
                return Ok("runtime_unhealthy");
            }
        };
        let claim = format!("bot:{}", uuid::Uuid::new_v4());
        let claimed = self.store.request::<Option<Claimed>>(
            "bot_claim",
            json!({"bot": name, "context": context, "claim": claim, "agent": pick.agent,
                "fence": d.fence}),
        )?;
        let Some(c) = claimed else {
            return Ok("stale_fence");
        };
        // Its own number, not the reply's: an answer that comes late may name
        // that of a newer offer, or none.
        self.store
            .set_fence(format!("bot_run:{}", c.run), d.fence)?;
        self.start_claimed_bot(c, pick, config)?;
        Ok("accepted")
    }

    /// Answers every pushed dispatch waiting with `status`.
    pub(super) fn refuse_dispatches(&mut self, status: &str) -> Result<()> {
        loop {
            let Some(d) = self.store.push.inbox.lock().unwrap().pop_front() else {
                return Ok(());
            };
            let telemetry = self.telemetry();
            self.store.push.answer(&d, status, telemetry);
        }
    }

    /// Bot runs the server cancelled (`cancel_run`): (run, reason).
    pub(super) fn take_cancels(&self) -> Vec<(i64, String)> {
        std::mem::take(&mut *self.store.push.cancels.lock().unwrap())
    }

    /// Whether the self-fence killed bot run `run`.
    pub(super) fn self_fenced(&self, run: i64) -> bool {
        self.store.push.fenced.lock().unwrap().remove(&run)
    }

    /// Bot run `run` (process group `pid`) runs: the self-fence may kill it.
    pub(super) fn watch_bot(&self, run: i64, pid: u32) {
        self.store.push.pids.lock().unwrap().insert(run, pid);
    }

    /// Bot run `run` ended.
    pub(super) fn unwatch_bot(&self, run: i64) {
        self.store.push.pids.lock().unwrap().remove(&run);
    }
}
