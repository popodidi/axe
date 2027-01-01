//! What a running server knows newer than its database: each node's lease,
//! node samples not stored yet and tokens' last use. A connected node renews
//! these every few seconds, so writing each one made an idle server commit
//! all day. They live here and are stored together, in one transaction every
//! [`FLUSH_SECS`] and at a clean stop.
//!
//! The server opens one [`Live`] for its database ([`Live::open`]); the
//! functions that write and read these values (`remote`, `node_metrics`,
//! `iam`, `service`, `node_bind`, `placement`) find it by their connection
//! ([`of`]) and answer with the newer value. With none open (another process,
//! a test on a bare connection) they write and read the database alone.
//!
//! **Leases.** The stored expiry of a node that is up lies ahead of its real
//! one by [`AHEAD_SECS`], so it never lags behind it: a renewal the stored
//! value does not cover is written at once (the first after a connect), and
//! each flush moves it on. The real expiry is stored as soon as it is final:
//! when the node's link ends, when the lease runs out and at a clean stop.
//! After a crash the server therefore finds a node that was up still leased,
//! and gives it [`LEASE_SECS`] from its start ([`Live::open`]), stored by the
//! first [`Live::tick`]: further crashes add nothing. One that had
//! gone is found expired when it really did.
//!
//! A crash loses the samples and last uses since the last flush.
//!
//! Lock order: the database connection first, then this state.
use std::collections::{BTreeSet, HashMap};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, Weak};

use anyhow::Result;
use rusqlite::{params, Connection, OptionalExtension as _, Transaction, TransactionBehavior};

use crate::node_metrics::{self, Sample};

/// Seconds a node's lease lasts from the last time the server heard it.
pub const LEASE_SECS: i64 = 60;
/// Seconds between two flushes.
pub const FLUSH_SECS: i64 = 150;
/// How far past a live node's lease its stored expiry lies: a flush period
/// and a margin, so the flush comes before a renewal has to write.
pub const AHEAD_SECS: i64 = FLUSH_SECS + 30;

/// [`FLUSH_SECS`]; `$AXE_FLUSH_SECONDS` overrides it (tests only).
fn flush_every() -> i64 {
    std::env::var("AXE_FLUSH_SECONDS")
        .ok()
        .and_then(|v| v.trim().parse().ok())
        .filter(|v| (1..=FLUSH_SECS).contains(v))
        .unwrap_or(FLUSH_SECS)
}

/// A node's lease as last renewed.
struct Lease {
    generation: String,
    expires: i64,
    /// The stored expiries this entry is newer than: the current one and,
    /// for a reader that began before the last write, the one before. A row
    /// with any other value was written by something else and holds.
    stored: [i64; 2],
    /// Given at the start after a crash, and the node not heard since.
    spared: bool,
}

impl Lease {
    fn covers(&self, generation: &str, stored: i64) -> bool {
        self.generation == generation && self.stored.contains(&stored)
    }

    /// Its real expiry is to be stored: it ran out, or was given at the start.
    fn ends(&self, now: i64) -> bool {
        self.expires <= now || self.spared
    }
}

#[derive(Default)]
struct Inner {
    leases: HashMap<String, Lease>,
    /// Node and sample, oldest first; `Sample::at` is the server's time.
    samples: Vec<(String, Sample)>,
    /// Token id to its last use.
    uses: HashMap<i64, i64>,
    /// The nodes connected now.
    linked: BTreeSet<String>,
}

/// The newer values of one database.
pub struct Live {
    path: String,
    every: i64,
    /// When the last flush was, on the server's clock.
    flushed: Mutex<i64>,
    inner: Mutex<Inner>,
}

/// The open [`Live`]s by database path; each server holds its own.
fn registry() -> &'static Mutex<HashMap<String, Weak<Live>>> {
    static OPEN: OnceLock<Mutex<HashMap<String, Weak<Live>>>> = OnceLock::new();
    OPEN.get_or_init(Default::default)
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// The open [`Live`] of `conn`'s database.
pub fn of(conn: &Connection) -> Option<Arc<Live>> {
    let path = conn.path().filter(|p| !p.is_empty())?;
    lock(registry()).get(path)?.upgrade()
}

/// Whether node `id` is connected to the server of `conn`'s database. With no
/// [`Live`] open: whether its lease runs.
pub fn linked(conn: &Connection, id: &str) -> Result<bool> {
    match of(conn) {
        Some(live) => Ok(live.linked(id)),
        None => Ok(crate::remote::leases(conn)?
            .iter()
            .any(|(n, until)| n == id && *until > crate::remote::epoch())),
    }
}

impl Live {
    /// Whether node `id` is connected.
    pub(crate) fn linked(&self, id: &str) -> bool {
        lock(&self.inner).linked.contains(id)
    }

    /// Node `id`'s link came `up` or ended.
    pub fn link(&self, id: &str, up: bool) {
        let mut inner = lock(&self.inner);
        match up {
            true => inner.linked.insert(id.to_string()),
            false => inner.linked.remove(id),
        };
    }

    /// Opens the live values of `conn`'s database for a server that starts
    /// at `now`. A stored expiry past a whole lease from now belongs to a
    /// node that was up when the last server died: it has one lease from now
    /// to be heard again. Only reads: a start must not wait for the writer.
    pub fn open(conn: &Connection, now: i64) -> Result<Arc<Live>> {
        let mut inner = Inner::default();
        let mut stmt =
            conn.prepare("SELECT id, generation, expires FROM dispatcher WHERE expires > ?1")?;
        let rows = stmt.query_map([now + LEASE_SECS], |r| {
            Ok((r.get::<_, String>(0)?, r.get(1)?, r.get(2)?))
        })?;
        for row in rows {
            let (id, generation, stored) = row?;
            let lease = Lease {
                generation,
                expires: now + LEASE_SECS,
                stored: [stored; 2],
                spared: true,
            };
            inner.leases.insert(id, lease);
        }
        let live = Arc::new(Live {
            path: conn.path().unwrap_or_default().to_string(),
            every: flush_every(),
            flushed: Mutex::new(now),
            inner: Mutex::new(inner),
        });
        if !live.path.is_empty() {
            lock(registry()).insert(live.path.clone(), Arc::downgrade(&live));
        }
        Ok(live)
    }

    /// When node `id`'s lease expires, given its row.
    pub(crate) fn expires(&self, id: &str, generation: &str, stored: i64) -> i64 {
        match lock(&self.inner).leases.get(id) {
            Some(l) if l.covers(generation, stored) => l.expires,
            _ => stored,
        }
    }

    /// Node `id` was heard: its lease, stored as `stored`, runs to `expires`.
    /// Written only when the stored value does not cover that.
    pub(crate) fn renew(
        &self,
        conn: &Connection,
        id: &str,
        generation: &str,
        stored: i64,
        expires: i64,
    ) -> Result<()> {
        {
            let mut inner = lock(&self.inner);
            match inner.leases.get_mut(id) {
                Some(l) if l.covers(generation, stored) => {
                    (l.expires, l.spared) = (expires, false);
                }
                _ => {
                    let lease = Lease {
                        generation: generation.to_string(),
                        expires,
                        stored: [stored; 2],
                        spared: false,
                    };
                    inner.leases.insert(id.to_string(), lease);
                }
            }
        }
        if stored < expires {
            self.store_lease(conn, id, expires + AHEAD_SECS)?;
        }
        Ok(())
    }

    /// Node `id`'s row was written anew (a register): it holds as stored.
    pub(crate) fn forget_lease(&self, id: &str) {
        lock(&self.inner).leases.remove(id);
    }

    /// Writes node `id`'s expiry as `value`, unless its row changed under
    /// the entry: then the row holds and the entry goes.
    fn store_lease(&self, conn: &Connection, id: &str, value: i64) -> Result<()> {
        let row: Option<(String, i64)> = conn
            .query_row(
                "SELECT generation, expires FROM dispatcher WHERE id=?1",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        {
            let mut inner = lock(&self.inner);
            let Some(l) = inner.leases.get_mut(id) else {
                return Ok(());
            };
            match row {
                // Before the write, so a reader that sees the new row knows
                // it; the old one stays known, also if the write rolls back.
                Some((generation, stored)) if l.covers(&generation, stored) => {
                    l.stored = [value, stored];
                }
                _ => {
                    inner.leases.remove(id);
                    return Ok(());
                }
            }
        }
        conn.execute(
            "UPDATE dispatcher SET expires=?2 WHERE id=?1",
            params![id, value],
        )?;
        Ok(())
    }

    /// Node `id`'s link ended: stores when its lease really expires.
    pub fn disconnected(&self, conn: &Connection, id: &str) -> Result<()> {
        let expires = lock(&self.inner).leases.get(id).map(|l| l.expires);
        if let Some(at) = expires {
            self.store_lease(conn, id, at)?;
            // The row says it all now: no flush moves it on again.
            self.forget_lease(id);
        }
        Ok(())
    }

    /// A normalized sample of `node`, stored at the next flush.
    pub(crate) fn sample(&self, node: &str, s: Sample) {
        let mut inner = lock(&self.inner);
        inner.samples.retain(|(n, o)| n != node || o.at != s.at);
        inner.samples.push((node.to_string(), s));
    }

    /// The samples of `node` not stored yet, oldest first. Read before the
    /// stored ones, so a flush in between leaves a sample in both, never in
    /// neither.
    pub(crate) fn samples(&self, node: &str) -> Vec<Sample> {
        lock(&self.inner)
            .samples
            .iter()
            .filter(|(n, _)| n == node)
            .map(|(_, s)| s.clone())
            .collect()
    }

    pub(crate) fn forget_samples(&self, node: &str) {
        lock(&self.inner).samples.retain(|(n, _)| n != node);
    }

    /// Token `id` was used at `now`.
    pub(crate) fn used(&self, id: i64, now: i64) {
        let mut inner = lock(&self.inner);
        let at = inner.uses.entry(id).or_insert(now);
        *at = now.max(*at);
    }

    /// Token `id`'s last use, given the stored one.
    pub(crate) fn last_use(&self, id: i64, stored: Option<i64>) -> Option<i64> {
        stored.max(lock(&self.inner).uses.get(&id).copied())
    }

    /// Whether [`Live::tick`] has something to write at `now`: asked before
    /// taking the writer.
    pub fn due(&self, now: i64) -> bool {
        self.flush_due(now) || lock(&self.inner).leases.values().any(|l| l.ends(now))
    }

    /// Also when the clock was set back, so it cannot put a flush off.
    fn flush_due(&self, now: i64) -> bool {
        (now - *lock(&self.flushed)).abs() >= self.every
    }

    /// Stores what is due at `now`: everything once per [`FLUSH_SECS`], and
    /// at once the real expiry of a lease that ran out or was spared.
    pub fn tick(&self, conn: &Connection, now: i64, rollup_seconds: u64) -> Result<()> {
        let final_ones: Vec<(String, i64)> = lock(&self.inner)
            .leases
            .iter()
            .filter(|(_, l)| l.ends(now))
            .map(|(id, l)| (id.clone(), l.expires))
            .collect();
        for (id, at) in final_ones {
            self.store_lease(conn, &id, at)?;
            self.forget_lease(&id);
        }
        if !self.flush_due(now) {
            return Ok(());
        }
        // Also when it fails: tried again a period later, nothing is lost.
        *lock(&self.flushed) = now;
        self.flush(conn, AHEAD_SECS, rollup_seconds)
    }

    /// The server stops: stores everything, leases as they really are. What
    /// comes after goes straight to the database.
    pub fn close(&self, conn: &Connection, rollup_seconds: u64) -> Result<()> {
        let stored = self.flush(conn, 0, rollup_seconds);
        // A late tick finds nothing to write.
        *lock(&self.inner) = Inner::default();
        let mut open = lock(registry());
        if open
            .get(&self.path)
            .is_some_and(|l| std::ptr::eq(l.as_ptr(), self))
        {
            open.remove(&self.path);
        }
        stored
    }

    fn flush(&self, conn: &Connection, ahead: i64, rollup_seconds: u64) -> Result<()> {
        let (leases, samples, uses) = {
            let inner = lock(&self.inner);
            let leases: Vec<(String, i64)> = inner
                .leases
                .iter()
                .map(|(id, l)| (id.clone(), l.expires + ahead))
                .collect();
            (leases, inner.samples.clone(), inner.uses.clone())
        };
        if leases.is_empty() && samples.is_empty() && uses.is_empty() {
            return Ok(());
        }
        let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
        for (id, value) in &leases {
            self.store_lease(&tx, id, *value)?;
        }
        let width = rollup_seconds.max(1) as i64;
        let mut buckets = BTreeSet::new();
        for (node, s) in &samples {
            node_metrics::store(&tx, node, s)?;
            buckets.insert((node, s.at.div_euclid(width) * width));
        }
        for (node, start) in buckets {
            node_metrics::rollup(&tx, node, start, width)?;
        }
        for (id, at) in &uses {
            // A revocation counts as a use and may be newer.
            tx.execute(
                "UPDATE tokens SET last_used_at=?2 WHERE id=?1 AND COALESCE(last_used_at, 0) < ?2",
                params![id, at],
            )?;
        }
        tx.commit()?;
        let mut inner = lock(&self.inner);
        inner
            .samples
            .retain(|(n, s)| !samples.iter().any(|(m, o)| n == m && s.at == o.at));
        inner.uses.retain(|id, at| uses.get(id) != Some(at));
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{db, iam, node_metrics as nm, remote};
    use serde_json::json;

    const T: i64 = 1_900_000_000;

    fn database() -> (tempfile::TempDir, Connection) {
        let dir = tempfile::tempdir().unwrap();
        let conn = db::open(&dir.path().join("t.db")).unwrap();
        (dir, conn)
    }

    /// Node `n` registered, its row expiring at `expires`; its generation.
    fn node(conn: &Connection, expires: i64) -> String {
        let r = remote::register(conn, &json!({"id": "n", "generation": ""})).unwrap();
        conn.execute("UPDATE dispatcher SET expires=?1", [expires])
            .unwrap();
        r["generation"].as_str().unwrap().to_string()
    }

    fn stored(conn: &Connection) -> i64 {
        conn.query_row("SELECT expires FROM dispatcher WHERE id='n'", [], |r| {
            r.get(0)
        })
        .unwrap()
    }

    fn seen(conn: &Connection) -> i64 {
        remote::held(conn, "n").unwrap().unwrap().1
    }

    /// The node answered at `at`, as `remote::heartbeat` tells it.
    fn heard(live: &Live, conn: &Connection, g: &str, at: i64) {
        live.renew(conn, "n", g, stored(conn), at + LEASE_SECS)
            .unwrap();
    }

    fn sample(at: i64, cpu: f64) -> Sample {
        let mut s = Sample {
            at,
            cpu_percent: Some(cpu),
            load1: (at % 2 == 0).then_some(cpu / 10.0),
            mem_used_bytes: Some(1000 + at as u64 % 77),
            net_rx_bytes_per_second: (at % 3 == 0).then_some(cpu * 3.0),
            ..Default::default()
        };
        s.runs.task.insert("bot:a".into(), (at % 4) as u32);
        s
    }

    #[test]
    fn the_stored_lease_never_lags_and_is_seldom_written() {
        let (_dir, conn) = database();
        let g = node(&conn, T + LEASE_SECS);
        let live = Live::open(&conn, T).unwrap();
        let mut writes = Vec::new();
        for at in (T + 1..T + 1500).step_by(5) {
            let before = stored(&conn);
            heard(&live, &conn, &g, at);
            assert_eq!(seen(&conn), at + LEASE_SECS, "readers see the real one");
            assert!(stored(&conn) >= at + LEASE_SECS);
            if stored(&conn) != before {
                writes.push(at - T);
            }
        }
        // At once after the connect, then only when no flush came first.
        assert_eq!(writes[0], 1);
        assert!(
            writes.windows(2).all(|w| w[1] - w[0] > FLUSH_SECS),
            "{writes:?}"
        );
    }

    #[test]
    fn a_dead_node_expires_on_time_and_stays_so_after_a_crash() {
        let (_dir, conn) = database();
        let g = node(&conn, T);
        let live = Live::open(&conn, T).unwrap();
        // Its link ends: the real expiry is stored, no flush moves it on.
        heard(&live, &conn, &g, T);
        live.disconnected(&conn, "n").unwrap();
        assert_eq!(stored(&conn), T + LEASE_SECS);
        live.flush(&conn, AHEAD_SECS, 300).unwrap();
        assert_eq!(stored(&conn), T + LEASE_SECS);

        // Heard without a link, then silent: stored when it runs out.
        heard(&live, &conn, &g, T + 10);
        assert!(stored(&conn) > T + 10 + LEASE_SECS);
        assert!(!live.due(T + 69));
        assert!(live.due(T + 70));
        live.tick(&conn, T + 70, 300).unwrap();
        assert_eq!((stored(&conn), seen(&conn)), (T + 70, T + 70));
        assert!(!live.due(T + 71), "once");

        // A server that crashes now finds it expired.
        let live = Live::open(&conn, T + 80).unwrap();
        assert_eq!(seen(&conn), T + 70);
        drop(live);
    }

    #[test]
    fn after_a_crash_a_live_node_has_one_lease_to_be_heard() {
        let (_dir, conn) = database();
        let g = node(&conn, T);
        let live = Live::open(&conn, T).unwrap();
        heard(&live, &conn, &g, T);
        // Heard to T+119 with no write since; killed, back at T+125.
        heard(&live, &conn, &g, T + 119);
        let live = Live::open(&conn, T + 125).unwrap();
        assert_eq!(seen(&conn), T + 125 + LEASE_SECS);
        live.tick(&conn, T + 126, 300).unwrap();
        drop(live);
        // Silent since, and the server crashes again and again: gone one
        // lease after the first start, not later.
        for at in [T + 150, T + 180, T + 190] {
            let live = Live::open(&conn, at).unwrap();
            live.tick(&conn, at, 300).unwrap();
            assert_eq!((stored(&conn), seen(&conn)), (T + 185, T + 185));
        }
    }

    #[test]
    fn a_row_written_by_something_else_holds() {
        let (_dir, conn) = database();
        let g = node(&conn, T);
        let live = Live::open(&conn, T).unwrap();
        heard(&live, &conn, &g, T);
        conn.execute("UPDATE dispatcher SET expires=5", []).unwrap();
        assert_eq!(seen(&conn), 5);
        live.flush(&conn, AHEAD_SECS, 300).unwrap();
        assert_eq!(stored(&conn), 5, "not overwritten");
        // Another generation takes over: the old entry says nothing of it.
        heard(&live, &conn, &g, T);
        conn.execute("UPDATE dispatcher SET generation='new'", [])
            .unwrap();
        assert!(remote::heartbeat(&conn, "n", &g).is_err());
        assert_eq!(seen(&conn), stored(&conn));
        // A renewal in a transaction that rolls back leaves the row covered.
        conn.execute("UPDATE dispatcher SET generation=?1, expires=5", [&g])
            .unwrap();
        let tx = conn.unchecked_transaction().unwrap();
        heard(&live, &tx, &g, T);
        tx.rollback().unwrap();
        assert_eq!(stored(&conn), 5);
        assert_eq!(seen(&conn), T + LEASE_SECS);
        heard(&live, &conn, &g, T + 1);
        assert!(stored(&conn) > T + LEASE_SECS);
    }

    /// What the charts show does not depend on what is stored yet, and what
    /// is stored in the end is what writing each sample at once gives.
    #[test]
    fn unstored_samples_show_and_roll_up_as_stored_ones() {
        let cfg = crate::config::NodeMetrics::default();
        let (_a, direct) = database();
        let (_b, conn) = database();
        let live = Live::open(&conn, T).unwrap();
        let ranges: Vec<&str> = nm::RANGES.iter().map(|r| r.0).collect();
        let same = |now: i64| {
            for range in &ranges {
                let want = nm::query(&direct, "n", range, now, &cfg).unwrap();
                let got = nm::query(&conn, "n", range, now, &cfg).unwrap();
                assert_eq!(got.points.len(), want.points.len(), "{range}");
                for (g, w) in got.points.iter().zip(&want.points) {
                    let (g, w) = (json!(g), json!(w));
                    for (k, w) in w.as_object().unwrap() {
                        let near = match (g[k].as_f64(), w.as_f64()) {
                            (Some(g), Some(w)) => (g - w).abs() <= 1e-9 * w.abs().max(1.0),
                            _ => g[k] == *w,
                        };
                        assert!(near, "{range} {k}: {} for {w}", g[k]);
                    }
                }
                assert_eq!(json!(got.current), json!(want.current));
            }
        };
        for i in 0..100 {
            let at = T + i * 15;
            for c in [&direct, &conn] {
                nm::record(c, "n", at, sample(at, (i * 7 % 100) as f64), &cfg).unwrap();
                nm::record(c, "other", at, sample(at, 1.0), &cfg).unwrap();
            }
            if i % 13 == 0 {
                same(at + 1);
            }
            // Not on a bucket's edge.
            if i % 11 == 10 {
                live.flush(&conn, AHEAD_SECS, cfg.rollup_seconds).unwrap();
                same(at + 1);
            }
        }
        // A clean stop stores the rest.
        live.close(&conn, cfg.rollup_seconds).unwrap();
        assert!(of(&conn).is_none());
        for table in ["node_samples", "node_rollups", "node_net_rollups"] {
            let rows = |c: &Connection| -> Vec<Vec<rusqlite::types::Value>> {
                let mut q = c
                    .prepare(&format!("SELECT * FROM {table} ORDER BY 1, 2"))
                    .unwrap();
                let n = q.column_count();
                let rows = q
                    .query_map([], |r| (0..n).map(|i| r.get(i)).collect())
                    .unwrap();
                rows.collect::<rusqlite::Result<_>>().unwrap()
            };
            assert_eq!(rows(&conn), rows(&direct), "{table}");
            assert!(!rows(&conn).is_empty());
        }
    }

    #[test]
    fn a_removed_nodes_samples_are_not_stored_later() {
        let cfg = crate::config::NodeMetrics::default();
        let (_dir, conn) = database();
        let live = Live::open(&conn, T).unwrap();
        nm::record(&conn, "n", T, sample(T, 1.0), &cfg).unwrap();
        assert!(nm::latest(&conn, "n").unwrap().is_some());
        nm::forget(&conn, "n").unwrap();
        assert!(nm::latest(&conn, "n").unwrap().is_none());
        live.close(&conn, 300).unwrap();
        assert!(nm::latest(&conn, "n").unwrap().is_none());
    }

    #[test]
    fn a_tokens_last_use_shows_at_once_and_never_goes_back() {
        let (_dir, conn) = database();
        let new = iam::NewToken {
            principal: "human".into(),
            kind: iam::API_KEY.into(),
            ..Default::default()
        };
        let (t, secret) = iam::mint(&conn, &new, &iam::By::system(), T).unwrap();
        let live = Live::open(&conn, T).unwrap();
        let row = || -> Option<i64> {
            conn.query_row("SELECT last_used_at FROM tokens WHERE id=?1", [t.id], |r| {
                r.get(0)
            })
            .unwrap()
        };
        iam::touch(&conn, t.id, T + 5).unwrap();
        assert_eq!(row(), None);
        let resolved = iam::resolve(&conn, &secret, T + 5).unwrap().unwrap();
        assert_eq!(resolved.last_used_at, Some(T + 5));
        let shown = iam::get(&conn, t.id).unwrap().unwrap().last_used_at;
        assert_eq!(shown, Some(crate::sealed::format_time(T + 5)));
        assert_eq!(
            iam::list(&conn, false, None, T + 5).unwrap()[0].last_used_at,
            shown
        );
        // Stored newer meanwhile (a revocation).
        conn.execute("UPDATE tokens SET last_used_at=?1", [T + 9])
            .unwrap();
        live.flush(&conn, AHEAD_SECS, 300).unwrap();
        assert_eq!(row(), Some(T + 9));
        iam::touch(&conn, t.id, T + 20).unwrap();
        live.close(&conn, 300).unwrap();
        assert_eq!(row(), Some(T + 20));
        iam::touch(&conn, t.id, T + 30).unwrap();
        assert_eq!(row(), Some(T + 30), "closed: straight to the database");
    }
}
