//! Tunnels: a bot's or a task's local web app, opened to the owner's
//! browser on its own host `t-<id>{sep}D` (`hosts.rs`).
//!
//! The server keeps each tunnel (target, owner, expiry, state) and its
//! lifecycle events (`add`, `extend`, `close`, `expire`, with the actor, as
//! task events). A tunnel is open until it is closed (`axe tunnel rm`, or its
//! task is done, [`close_owned`]) or its expiry passes ([`expire_due`]).
//! Tunnels exist only on a server with `[server] domain` and `[tunnels]`
//! not turned off ([`crate::config::Config::tunnels_enabled`]).
use anyhow::{bail, Context, Result};
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use time::OffsetDateTime;

use crate::db::{self, Actor};

/// v28: additive, so a database lowered to `user_version` 27 still opens
/// with that binary and upgrades again in place.
pub const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS tunnels (
 id TEXT PRIMARY KEY, name TEXT, owner TEXT NOT NULL, node TEXT,
 target TEXT NOT NULL,
 host_header TEXT NOT NULL CHECK (host_header IN ('target','preserve')),
 expires_at TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL,
 closed_at TEXT,
 state TEXT NOT NULL CHECK (state IN ('open','closed','expired'))
);
CREATE INDEX IF NOT EXISTS tunnels_by_state ON tunnels(state, expires_at);
CREATE TABLE IF NOT EXISTS tunnel_events (
 id INTEGER PRIMARY KEY, tunnel_id TEXT NOT NULL REFERENCES tunnels(id),
 at TEXT NOT NULL, actor TEXT NOT NULL, session TEXT,
 kind TEXT NOT NULL CHECK (kind IN ('add','extend','close','expire')),
 from_value TEXT, to_value TEXT, body TEXT
);
CREATE INDEX IF NOT EXISTS tunnel_events_by_tunnel ON tunnel_events(tunnel_id, id);";

/// v29: the access log (one row per tunnelled request or WebSocket) and
/// each tunnel's byte meter. v46: `tunnels.visibility` ([`VISIBILITIES`],
/// default `private`). Additive, as [`SCHEMA`]: a v45 binary ignores the
/// column, so a database lowered to 45 opens with it (and gates every
/// tunnel, a public one too, behind the sign-in).
pub fn migrate(tx: &Transaction) -> Result<()> {
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS tunnel_requests (
 id INTEGER PRIMARY KEY, tunnel_id TEXT NOT NULL REFERENCES tunnels(id),
 at TEXT NOT NULL, method TEXT NOT NULL, path TEXT NOT NULL, status INTEGER NOT NULL,
 bytes_in INTEGER NOT NULL, bytes_out INTEGER NOT NULL, duration_ms INTEGER NOT NULL,
 who TEXT NOT NULL, client_ip TEXT NOT NULL, websocket INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS tunnel_requests_by_tunnel ON tunnel_requests(tunnel_id, id);",
    )?;
    for col in ["bytes_in", "bytes_out"] {
        let has: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('tunnels') WHERE name=?1)",
            [col],
            |r| r.get(0),
        )?;
        if !has {
            tx.execute_batch(&format!(
                "ALTER TABLE tunnels ADD COLUMN {col} INTEGER NOT NULL DEFAULT 0"
            ))?;
        }
    }
    let has: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('tunnels') WHERE name='visibility')",
        [],
        |r| r.get(0),
    )?;
    if !has {
        tx.execute_batch(
            "ALTER TABLE tunnels ADD COLUMN visibility TEXT NOT NULL DEFAULT 'private'
             CHECK (visibility IN ('private','public'))",
        )?;
    }
    Ok(())
}

/// A tunnel's visibility: `private` (the default: only a browser signed in
/// through the portal hand-off reaches the app) or `public` (anyone with the
/// address does, with no axe sign-in, cookie or session at all). Fixed for
/// a tunnel's life: a service that changes it gets a new tunnel, with a new
/// address ([`hold_in`]).
pub const VISIBILITIES: [&str; 2] = ["private", "public"];
pub const PRIVATE: &str = "private";
pub const PUBLIC: &str = "public";

fn private() -> String {
    PRIVATE.into()
}

/// The `add` event's body: the target, marked when public.
fn add_body(target: &str, visibility: &str) -> String {
    if visibility == PUBLIC {
        format!("{target}, public")
    } else {
        target.to_string()
    }
}

/// Characters of a tunnel id: lowercase letters and digits, never `-`, so
/// a cloud host `t-<id>-<uid>` splits at its first and last `-`.
const ID_CHARS: &[u8] = b"abcdefghijklmnopqrstuvwxyz0123456789";
pub const ID_LEN: usize = 10;
/// The longest name a tunnel takes.
pub const NAME_MAX: usize = 64;
/// A tunnel's life when the server config names none: 24 hours.
pub const DEFAULT_TTL: i64 = 86_400;
/// Who expires tunnels on the server's clock.
pub const EXPIRER: &str = "server";

/// Fixed-width UTC times, so string order is time order in SQL.
const FORMAT: &[time::format_description::FormatItem<'static>] =
    time::macros::format_description!("[year]-[month]-[day]T[hour]:[minute]:[second]Z");

/// `epoch` as a stored time.
pub fn at(epoch: i64) -> String {
    OffsetDateTime::from_unix_timestamp(epoch)
        .unwrap_or(OffsetDateTime::UNIX_EPOCH)
        .format(FORMAT)
        .expect("UTC formatting cannot fail")
}

/// A stored time as epoch seconds.
pub fn epoch_of(at: &str) -> Result<i64> {
    let t = time::PrimitiveDateTime::parse(at, FORMAT)
        .with_context(|| format!("bad stored time {at:?}"))?;
    Ok(t.assume_utc().unix_timestamp())
}

/// A new random id: [`ID_LEN`] characters of `[a-z0-9]`.
pub fn new_id() -> String {
    let mut out = String::with_capacity(ID_LEN);
    while out.len() < ID_LEN {
        let mut b = [0u8; 16];
        rand_core::RngCore::fill_bytes(&mut rand_core::OsRng, &mut b);
        // 252 = 7 * 36: rejecting the rest keeps every character equally likely.
        for x in b.into_iter().filter(|x| *x < 252) {
            if out.len() < ID_LEN {
                out.push(ID_CHARS[usize::from(x) % ID_CHARS.len()] as char);
            }
        }
    }
    out
}

/// Whether `id` can be a tunnel id: 1-32 characters of `[a-z0-9]`.
pub fn valid_id(id: &str) -> bool {
    (1..=32).contains(&id.len()) && id.bytes().all(|b| ID_CHARS.contains(&b))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Tunnel {
    pub id: String,
    pub name: Option<String>,
    /// `bot:<name>` or `task:<N>`: what it belongs to and closes with.
    pub owner: String,
    /// The node that binds the target: the one connected when it was added.
    pub node: Option<String>,
    /// `http://<host>:<port>` on the node.
    pub target: String,
    /// `target` (the app sees the target's host) or `preserve`.
    pub host_header: String,
    pub expires_at: String,
    pub created_by: String,
    pub created_at: String,
    pub closed_at: Option<String>,
    /// `open`, `closed` or `expired`.
    pub state: String,
    /// Bytes from browsers to the app, over the tunnel's life.
    #[serde(default)]
    pub bytes_in: i64,
    /// Bytes from the app to browsers, over the tunnel's life.
    #[serde(default)]
    pub bytes_out: i64,
    /// `private` or `public` ([`VISIBILITIES`]).
    #[serde(default = "private")]
    pub visibility: String,
}

impl Tunnel {
    fn from_row(r: &rusqlite::Row) -> rusqlite::Result<Tunnel> {
        Ok(Tunnel {
            id: r.get("id")?,
            name: r.get("name")?,
            owner: r.get("owner")?,
            node: r.get("node")?,
            target: r.get("target")?,
            host_header: r.get("host_header")?,
            expires_at: r.get("expires_at")?,
            created_by: r.get("created_by")?,
            created_at: r.get("created_at")?,
            closed_at: r.get("closed_at")?,
            state: r.get("state")?,
            bytes_in: r.get("bytes_in")?,
            bytes_out: r.get("bytes_out")?,
            visibility: r.get("visibility")?,
        })
    }

    /// Anyone with its address reaches the app, with no sign-in.
    pub fn is_public(&self) -> bool {
        self.visibility == PUBLIC
    }

    /// Open, and its expiry not yet passed at `now`.
    pub fn is_open(&self, now: i64) -> bool {
        self.state == "open" && epoch_of(&self.expires_at).is_ok_and(|exp| now < exp)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Event {
    pub at: String,
    pub actor: String,
    pub session: Option<String>,
    pub kind: String,
    pub from_value: Option<String>,
    pub to_value: Option<String>,
    pub body: Option<String>,
}

/// What `axe tunnel add` sends.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct NewTunnel {
    /// `<port>` (loopback) or `<host>:<port>`.
    pub target: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub owner: String,
    /// Seconds from now; the server's default when unset.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ttl_seconds: Option<i64>,
    /// `target` (default) or `preserve`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_header: Option<String>,
    /// `private` (default) or `public` ([`VISIBILITIES`]).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub visibility: Option<String>,
    /// The node that reaches the target (`--node`, a node id or
    /// `node:<id>`; store doc §1.3, ST-3 A): one of the owner's allowed
    /// nodes. Inside a run the tunnel binds to the run's own node, and
    /// naming another is refused; outside one it is required when the
    /// owner is allowed on several nodes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node: Option<String>,
}

/// `<port>` is `http://127.0.0.1:<port>`; `<host>:<port>` is
/// `http://<host>:<port>` (the node decides which hosts it reaches).
pub fn parse_target(s: &str) -> Result<String> {
    let s = s.trim();
    let (host, port) = match s.rsplit_once(':') {
        Some((h, p)) => (h, p),
        None => ("127.0.0.1", s),
    };
    let port_ok = !port.is_empty()
        && port.bytes().all(|b| b.is_ascii_digit())
        && port.parse::<u16>().is_ok_and(|p| p > 0);
    let bracketed = host.starts_with('[') && host.ends_with(']') && host.len() > 2;
    let host_ok = bracketed
        || (!host.is_empty()
            && host.len() <= 253
            && host
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-')));
    if !port_ok || !host_ok {
        bail!("tunnel target {s:?}: want <port> or <host>:<port>, such as 3000 or 127.0.0.1:3000");
    }
    Ok(format!("http://{host}:{port}"))
}

/// Checks an owner: `bot:<name>` of an active bot
/// ([`db::check_work_owner`]), or `task:<N>` of a task that is not done and
/// is owned by an active bot.
fn check_owner(conn: &Connection, owner: &str) -> Result<()> {
    if owner.starts_with("bot:") {
        return db::check_work_owner(conn, owner);
    }
    if let Some(n) = owner.strip_prefix("task:") {
        let id: i64 = n
            .parse()
            .with_context(|| format!("tunnel owner {owner:?}: task:<N> wants a task id"))?;
        let task = db::get_task(conn, id)?;
        if task.state == "done" {
            bail!("task {id} is done: its tunnels are closed");
        }
        // Its tunnel is its owner bot's work.
        return match task.owner.as_deref() {
            Some(o) if o.starts_with("bot:") => db::check_work_owner(conn, o),
            o => bail!(
                "task {id} has no owning bot (owner {}): give it one with `axe task set {id} --owner bot:<name>`",
                o.unwrap_or("none")
            ),
        };
    }
    bail!("invalid tunnel owner {owner:?}: a tunnel is owned by an active bot (bot:<name>, e.g. bot:cos) or an open task (task:<N>)")
}

fn event(
    tx: &Transaction,
    actor: &Actor,
    id: &str,
    kind: &str,
    from: Option<&str>,
    to: Option<&str>,
    body: Option<&str>,
) -> Result<()> {
    tx.execute(
        "INSERT INTO tunnel_events (tunnel_id, at, actor, session, kind, from_value, to_value, body)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![id, db::now(), actor.name, actor.session, kind, from, to, body],
    )?;
    Ok(())
}

fn get_in(conn: &Connection, id: &str) -> Result<Option<Tunnel>> {
    Ok(conn
        .query_row("SELECT * FROM tunnels WHERE id=?1", [id], Tunnel::from_row)
        .optional()?)
}

/// How many tunnels may be open at once (`[tunnels] max_per_owner`,
/// `max_open`).
#[derive(Debug, Clone, Copy)]
pub struct Caps {
    pub per_owner: u32,
    pub open: u32,
}

impl Default for Caps {
    fn default() -> Self {
        let t = crate::config::Tunnels::default();
        Caps {
            per_owner: t.max_per_owner,
            open: t.max_open,
        }
    }
}

/// Refuses another open tunnel for `owner` past `caps`.
fn check_caps(tx: &Transaction, owner: &str, caps: Caps) -> Result<()> {
    let (mine, all): (u32, u32) = tx.query_row(
        "SELECT COUNT(*) FILTER (WHERE owner=?1), COUNT(*) FROM tunnels WHERE state='open'",
        [owner],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    if mine >= caps.per_owner {
        bail!(
            "{owner} has {mine} open tunnels, the most one owner may have ([tunnels] max_per_owner): close one with `axe tunnel rm`"
        );
    }
    if all >= caps.open {
        bail!(
            "this server has {all} open tunnels, its most ([tunnels] max_open): close one with `axe tunnel rm`"
        );
    }
    Ok(())
}

/// Inserts an open tunnel with a new id and its `add` event.
#[allow(clippy::too_many_arguments)]
fn insert_in(
    tx: &Transaction,
    actor: &Actor,
    name: Option<&str>,
    owner: &str,
    node: Option<&str>,
    target: &str,
    host_header: &str,
    visibility: &str,
    expires: &str,
    now: i64,
) -> Result<String> {
    let id = loop {
        let id = new_id();
        if get_in(tx, &id)?.is_none() {
            break id;
        }
    };
    tx.execute(
        "INSERT INTO tunnels (id, name, owner, node, target, host_header, expires_at,
         created_by, created_at, state, visibility)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'open', ?10)",
        params![
            id,
            name,
            owner,
            node,
            target,
            host_header,
            expires,
            actor.name,
            at(now),
            visibility
        ],
    )?;
    let body = add_body(target, visibility);
    event(tx, actor, &id, "add", None, Some(expires), Some(&body))?;
    Ok(id)
}

/// Adds an open tunnel bound to `node`, expiring `ttl_seconds` (else
/// `default_ttl`) from `now`, within `caps`.
pub fn add(
    conn: &mut Connection,
    actor: &Actor,
    t: &NewTunnel,
    node: Option<&str>,
    default_ttl: i64,
    caps: Caps,
    now: i64,
) -> Result<Tunnel> {
    let target = parse_target(&t.target)?;
    let ttl = t.ttl_seconds.unwrap_or(default_ttl);
    if ttl <= 0 {
        bail!("tunnel ttl must be positive");
    }
    let host_header = t.host_header.as_deref().unwrap_or("target");
    if !matches!(host_header, "target" | "preserve") {
        bail!("tunnel host_header {host_header:?}: want target or preserve");
    }
    let visibility = t.visibility.as_deref().unwrap_or(PRIVATE);
    if !VISIBILITIES.contains(&visibility) {
        bail!("tunnel visibility {visibility:?}: want private or public");
    }
    let name = t.name.as_deref().map(str::trim).filter(|n| !n.is_empty());
    if let Some(n) = name {
        if n.len() > NAME_MAX || n.chars().any(char::is_control) {
            bail!("tunnel name: at most {NAME_MAX} characters, no control characters");
        }
    }
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    check_owner(&tx, &t.owner)?;
    expire_in(&tx, now)?;
    check_caps(&tx, &t.owner, caps)?;
    let expires = at(now.saturating_add(ttl));
    let id = insert_in(
        &tx,
        actor,
        name,
        &t.owner,
        node,
        &target,
        host_header,
        visibility,
        &expires,
        now,
    )?;
    tx.commit()?;
    get(conn, &id)
}

/// What a service's tunnel is: the service holds it open while it is on
/// ([`hold_in`]), renewing it before it expires, so its id (and its address)
/// stays the same across restarts.
#[derive(Debug, Clone)]
pub struct Held<'a> {
    /// `bot:<name>`.
    pub owner: &'a str,
    /// `<bot>-<service>`.
    pub name: &'a str,
    /// The loopback port on the node.
    pub port: u16,
    /// The node that runs the service, when known.
    pub node: Option<&'a str>,
    /// How long it stays open past the last renewal.
    pub ttl: i64,
    pub caps: Caps,
    /// `private` or `public`.
    pub visibility: &'a str,
}

/// Keeps tunnel `id` open as `h` says, inside the caller's transaction, or
/// opens a new one when there is no `id` (or it is gone). An open one past
/// half its life is renewed (an `extend` event); a closed or expired one is
/// opened again under the same id (an `add` event from its old state), as is
/// a changed target. A changed visibility closes it (open) and opens a new
/// one with a new id: an address shared while private never turns public,
/// and one spread while public stops answering. Returns the id.
pub fn hold_in(
    tx: &Transaction,
    actor: &Actor,
    id: Option<&str>,
    h: &Held,
    now: i64,
) -> Result<String> {
    if h.ttl <= 0 {
        bail!("tunnel ttl must be positive");
    }
    let target = format!("http://127.0.0.1:{}", h.port);
    let expires = at(now.saturating_add(h.ttl));
    expire_in(tx, now)?;
    if !VISIBILITIES.contains(&h.visibility) {
        bail!(
            "tunnel visibility {:?}: want private or public",
            h.visibility
        );
    }
    let found = id.map(|id| get_in(tx, id)).transpose()?.flatten();
    let found = match found {
        Some(t) if t.visibility != h.visibility => {
            if t.state == "open" {
                let why = format!("visibility changed to {}", h.visibility);
                close_in(tx, actor, &t, now, Some(&why))?;
            }
            None
        }
        found => found,
    };
    let Some(t) = found else {
        check_caps(tx, h.owner, h.caps)?;
        return insert_in(
            tx,
            actor,
            Some(h.name),
            h.owner,
            h.node,
            &target,
            "target",
            h.visibility,
            &expires,
            now,
        );
    };
    let node = h.node.or(t.node.as_deref());
    if t.state != "open" {
        check_caps(tx, h.owner, h.caps)?;
    }
    if t.state != "open" || t.target != target {
        tx.execute(
            "UPDATE tunnels SET state='open', closed_at=NULL, target=?2, name=?3, node=?4,
             expires_at=?5, owner=?6 WHERE id=?1",
            params![t.id, target, h.name, node, expires, h.owner],
        )?;
        event(
            tx,
            actor,
            &t.id,
            "add",
            Some(&t.state),
            Some(&expires),
            Some(&add_body(&target, &t.visibility)),
        )?;
        return Ok(t.id);
    }
    if t.node.as_deref() != node || t.name.as_deref() != Some(h.name) || t.owner != h.owner {
        tx.execute(
            "UPDATE tunnels SET node=?2, name=?3, owner=?4 WHERE id=?1",
            params![t.id, node, h.name, h.owner],
        )?;
    }
    if epoch_of(&t.expires_at)?.saturating_sub(now) < h.ttl / 2 {
        tx.execute(
            "UPDATE tunnels SET expires_at=?2 WHERE id=?1",
            params![t.id, expires],
        )?;
        event(
            tx,
            actor,
            &t.id,
            "extend",
            Some(&t.expires_at),
            Some(&expires),
            None,
        )?;
    }
    Ok(t.id)
}

/// Closes tunnel `id` if it is open, inside the caller's transaction, with
/// `why` on its `close` event.
pub fn close_in_tx(tx: &Transaction, actor: &Actor, id: &str, why: &str) -> Result<()> {
    if let Some(t) = get_in(tx, id)?.filter(|t| t.state == "open") {
        close_in(tx, actor, &t, crate::remote::epoch(), Some(why))?;
    }
    Ok(())
}

pub fn get(conn: &Connection, id: &str) -> Result<Tunnel> {
    get_in(conn, id)?.with_context(|| format!("tunnel {id} not found"))
}

/// The tunnel `id` if it is open at `now`.
pub fn open(conn: &Connection, id: &str, now: i64) -> Result<Option<Tunnel>> {
    if !valid_id(id) {
        return Ok(None);
    }
    Ok(get_in(conn, id)?.filter(|t| t.is_open(now)))
}

/// Open tunnels, or every tunnel with `all`; newest first.
pub fn list(conn: &Connection, all: bool) -> Result<Vec<Tunnel>> {
    let mut stmt = conn.prepare(if all {
        "SELECT * FROM tunnels ORDER BY created_at DESC, id"
    } else {
        "SELECT * FROM tunnels WHERE state='open' ORDER BY created_at DESC, id"
    })?;
    let rows = stmt.query_map([], Tunnel::from_row)?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

pub fn events(conn: &Connection, id: &str) -> Result<Vec<Event>> {
    let mut stmt = conn.prepare(
        "SELECT at, actor, session, kind, from_value, to_value, body FROM tunnel_events
         WHERE tunnel_id=?1 ORDER BY id",
    )?;
    let rows = stmt.query_map([id], |r| {
        Ok(Event {
            at: r.get(0)?,
            actor: r.get(1)?,
            session: r.get(2)?,
            kind: r.get(3)?,
            from_value: r.get(4)?,
            to_value: r.get(5)?,
            body: r.get(6)?,
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

/// Sets an open tunnel to expire `ttl_seconds` from `now`.
pub fn extend(
    conn: &mut Connection,
    actor: &Actor,
    id: &str,
    ttl_seconds: i64,
    now: i64,
) -> Result<Tunnel> {
    if ttl_seconds <= 0 {
        bail!("tunnel ttl must be positive");
    }
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    expire_in(&tx, now)?;
    let t = get_in(&tx, id)?.with_context(|| format!("tunnel {id} not found"))?;
    if t.state != "open" {
        bail!("tunnel {id} is {}: add a new one", t.state);
    }
    let expires = at(now.saturating_add(ttl_seconds));
    tx.execute(
        "UPDATE tunnels SET expires_at=?1 WHERE id=?2",
        params![expires, id],
    )?;
    event(
        &tx,
        actor,
        id,
        "extend",
        Some(&t.expires_at),
        Some(&expires),
        None,
    )?;
    tx.commit()?;
    get(conn, id)
}

fn close_in(
    tx: &Transaction,
    actor: &Actor,
    t: &Tunnel,
    now: i64,
    why: Option<&str>,
) -> Result<()> {
    tx.execute(
        "UPDATE tunnels SET state='closed', closed_at=?1 WHERE id=?2",
        params![at(now), t.id],
    )?;
    event(tx, actor, &t.id, "close", Some("open"), Some("closed"), why)
}

/// Closes a tunnel now; closing a closed or expired one changes nothing.
pub fn close(conn: &mut Connection, actor: &Actor, id: &str, now: i64) -> Result<Tunnel> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    expire_in(&tx, now)?;
    let t = get_in(&tx, id)?.with_context(|| format!("tunnel {id} not found"))?;
    if t.state == "open" {
        close_in(&tx, actor, &t, now, None)?;
    }
    tx.commit()?;
    get(conn, id)
}

/// Closes every open tunnel of `owner` (`task:<N>` when the task is done),
/// inside the caller's transaction. Returns how many closed.
pub fn close_owned(tx: &Transaction, actor: &Actor, owner: &str, why: &str) -> Result<usize> {
    let open: Vec<Tunnel> = {
        let mut stmt = tx.prepare("SELECT * FROM tunnels WHERE owner=?1 AND state='open'")?;
        let rows = stmt.query_map([owner], Tunnel::from_row)?;
        rows.collect::<rusqlite::Result<_>>()?
    };
    let now = crate::remote::epoch();
    for t in &open {
        close_in(tx, actor, t, now, Some(why))?;
    }
    Ok(open.len())
}

/// Closes every open tunnel of `owner` bound to node `node` (a dispatcher
/// id), inside the caller's transaction (a bot no longer allowed on the
/// node). Returns how many closed.
pub fn close_owned_on_node(
    tx: &Transaction,
    actor: &Actor,
    owner: &str,
    node: &str,
    why: &str,
) -> Result<usize> {
    let open: Vec<Tunnel> = {
        let mut stmt =
            tx.prepare("SELECT * FROM tunnels WHERE owner=?1 AND node=?2 AND state='open'")?;
        let rows = stmt.query_map([owner, node], Tunnel::from_row)?;
        rows.collect::<rusqlite::Result<_>>()?
    };
    let now = crate::remote::epoch();
    for t in &open {
        close_in(tx, actor, t, now, Some(why))?;
    }
    Ok(open.len())
}

/// Closes every open tunnel bound to node `node` (a dispatcher id), inside
/// the caller's transaction (`axe node rm`). Returns how many closed.
pub fn close_on_node(tx: &Transaction, actor: &Actor, node: &str, why: &str) -> Result<usize> {
    let open: Vec<Tunnel> = {
        let mut stmt = tx.prepare("SELECT * FROM tunnels WHERE node=?1 AND state='open'")?;
        let rows = stmt.query_map([node], Tunnel::from_row)?;
        rows.collect::<rusqlite::Result<_>>()?
    };
    let now = crate::remote::epoch();
    for t in &open {
        close_in(tx, actor, t, now, Some(why))?;
    }
    Ok(open.len())
}

fn expire_in(tx: &Transaction, now: i64) -> Result<usize> {
    let due: Vec<(String, String)> = {
        let mut stmt =
            tx.prepare("SELECT id, expires_at FROM tunnels WHERE state='open' AND expires_at<=?1")?;
        let rows = stmt.query_map([at(now)], |r| Ok((r.get(0)?, r.get(1)?)))?;
        rows.collect::<rusqlite::Result<_>>()?
    };
    let actor = Actor::new(EXPIRER);
    for (id, expires) in &due {
        tx.execute(
            "UPDATE tunnels SET state='expired', closed_at=?1 WHERE id=?2",
            params![expires, id],
        )?;
        event(
            tx,
            &actor,
            id,
            "expire",
            Some("open"),
            Some("expired"),
            None,
        )?;
    }
    Ok(due.len())
}

/// Marks every open tunnel whose expiry passed at `now` expired. Returns
/// how many.
pub fn expire_due(conn: &mut Connection, now: i64) -> Result<usize> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let n = expire_in(&tx, now)?;
    tx.commit()?;
    Ok(n)
}

/// One access log line: a tunnelled request, or a WebSocket for its whole
/// life. The path has no query.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(rename = "TunnelRequest"))]
pub struct Request {
    pub at: String,
    pub method: String,
    pub path: String,
    pub status: u16,
    pub bytes_in: i64,
    pub bytes_out: i64,
    pub duration_ms: i64,
    /// How the browser got in: `owner` (the portal hand-off), or `public`
    /// (a public tunnel: no sign-in).
    pub who: String,
    pub client_ip: String,
    pub websocket: bool,
}

/// Access log rows kept per tunnel; older ones are dropped as new ones come.
pub const REQUESTS_KEPT: i64 = 1000;

/// Records one access log line for tunnel `id` and adds its bytes to the
/// tunnel's meter.
pub fn log_request(conn: &mut Connection, id: &str, r: &Request) -> Result<()> {
    log_requests(conn, [(id, r)])
}

/// [`log_request`] for many lines in one transaction (a group commit under
/// a burst): each tunnel trimmed to [`REQUESTS_KEPT`] once.
pub fn log_requests<'a>(
    conn: &mut Connection,
    lines: impl IntoIterator<Item = (&'a str, &'a Request)>,
) -> Result<()> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut tunnels = std::collections::BTreeSet::new();
    for (id, r) in lines {
        tx.execute(
            "INSERT INTO tunnel_requests (tunnel_id, at, method, path, status, bytes_in, bytes_out,
             duration_ms, who, client_ip, websocket) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)",
            params![
                id,
                r.at,
                r.method,
                r.path,
                r.status,
                r.bytes_in,
                r.bytes_out,
                r.duration_ms,
                r.who,
                r.client_ip,
                r.websocket
            ],
        )?;
        tx.execute(
            "UPDATE tunnels SET bytes_in=bytes_in+?1, bytes_out=bytes_out+?2 WHERE id=?3",
            params![r.bytes_in, r.bytes_out, id],
        )?;
        tunnels.insert(id);
    }
    for id in tunnels {
        tx.execute(
            "DELETE FROM tunnel_requests WHERE tunnel_id=?1 AND id <= (SELECT id FROM tunnel_requests
             WHERE tunnel_id=?1 ORDER BY id DESC LIMIT 1 OFFSET ?2)",
            params![id, REQUESTS_KEPT],
        )?;
    }
    tx.commit()?;
    Ok(())
}

/// The latest `limit` access log lines of tunnel `id`, oldest first.
pub fn requests(conn: &Connection, id: &str, limit: i64) -> Result<Vec<Request>> {
    let mut stmt = conn.prepare(
        "SELECT * FROM (SELECT id, at, method, path, status, bytes_in, bytes_out, duration_ms,
         who, client_ip, websocket FROM tunnel_requests WHERE tunnel_id=?1 ORDER BY id DESC
         LIMIT ?2) ORDER BY id",
    )?;
    let rows = stmt.query_map(params![id, limit], |r| {
        Ok(Request {
            at: r.get(1)?,
            method: r.get(2)?,
            path: r.get(3)?,
            status: r.get(4)?,
            bytes_in: r.get(5)?,
            bytes_out: r.get(6)?,
            duration_ms: r.get(7)?,
            who: r.get(8)?,
            client_ip: r.get(9)?,
            websocket: r.get(10)?,
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

/// A tunnel's recent use, for its row on the bot and node pages.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(rename = "TunnelAccess"))]
pub struct Access {
    /// Requests (and WebSockets) since the window's start, among the kept
    /// access log lines.
    pub requests: i64,
    /// The latest request, if any is kept.
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_at: Option<String>,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_status: Option<u16>,
}

/// Tunnel `id`'s requests since `since` (a stored time) and its latest one.
pub fn access(conn: &Connection, id: &str, since: &str) -> Result<Access> {
    let requests = conn.query_row(
        "SELECT COUNT(*) FROM tunnel_requests WHERE tunnel_id=?1 AND at>=?2",
        params![id, since],
        |r| r.get(0),
    )?;
    let last: Option<(String, u16)> = conn
        .query_row(
            "SELECT at, status FROM tunnel_requests WHERE tunnel_id=?1 ORDER BY id DESC LIMIT 1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    Ok(Access {
        requests,
        last_at: last.as_ref().map(|l| l.0.clone()),
        last_status: last.map(|l| l.1),
    })
}

/// How many tunnels the stats break out by name; the rest sum as one.
pub const STATS_TOP: usize = 3;

/// One step of [`Stats`]: `[t, t + step)`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(rename = "TunnelStatsPoint"))]
pub struct StatsPoint {
    pub t: i64,
    /// The most tunnels open at once in the step.
    pub open: i64,
    /// Tunnel-seconds open in the step up to `now`: over the step's elapsed
    /// seconds, the average open (the Node view's running chart).
    pub open_seconds: i64,
    /// Requests (a WebSocket counts once, at its start) begun in the step.
    pub requests: i64,
    /// Bytes from browsers to apps of those requests.
    pub bytes_in: i64,
    /// Bytes from apps to browsers of those requests.
    pub bytes_out: i64,
}

/// One of the range's busiest tunnels, per step (aligned with
/// [`Stats::points`]).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(rename = "TunnelStatsTunnel"))]
pub struct StatsTunnel {
    pub id: String,
    pub name: Option<String>,
    pub requests: Vec<i64>,
    pub bytes_in: Vec<i64>,
    pub bytes_out: Vec<i64>,
}

/// `GET /api/node/tunnels`: tunnel use on the Node view's time grid
/// ([`crate::node_metrics::grid`]), from the tunnels and their access logs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(rename = "TunnelStats"))]
pub struct Stats {
    pub range: String,
    pub step_seconds: i64,
    /// Points cover `[from, to)`, server time, one per step with zeros
    /// where nothing happened.
    pub from: i64,
    pub to: i64,
    pub now: i64,
    pub points: Vec<StatsPoint>,
    /// Up to [`STATS_TOP`] tunnels with the most bytes in the range, most
    /// first.
    pub tunnels: Vec<StatsTunnel>,
    /// Requests and bytes are complete from this time on: a tunnel keeps
    /// its latest [`REQUESTS_KEPT`] lines, so one that dropped older lines
    /// inside the range undercounts before it. `None`: complete.
    pub complete_since: Option<i64>,
    pub requests_kept: i64,
}

/// Tunnel use over `grid`: open tunnels from their lives (closed and
/// expired ones end at `closed_at`, open ones at `expires_at`), requests
/// and bytes from the kept access log lines.
pub fn stats(
    conn: &Connection,
    grid: &crate::node_metrics::Grid,
    now: i64,
    node: Option<&str>,
) -> Result<Stats> {
    let (from, to, step) = (grid.from, grid.to, grid.step.max(1));
    let n = usize::try_from((to - from) / step).unwrap_or(0);
    let mut points: Vec<StatsPoint> = (0..n)
        .map(|i| StatsPoint {
            t: from + i as i64 * step,
            ..Default::default()
        })
        .collect();
    let slot = |t: i64| usize::try_from((t - from) / step).ok().filter(|i| *i < n);

    // Open tunnels: +1 at each start and -1 at each end, swept in time order.
    let mut changes: Vec<(i64, i64)> = Vec::new();
    {
        let mut stmt = conn.prepare(
            "SELECT created_at, COALESCE(closed_at, expires_at) FROM tunnels
             WHERE created_at < ?1 AND COALESCE(closed_at, expires_at) > ?2
              AND (?3 IS NULL OR node = ?3)",
        )?;
        let rows = stmt.query_map(params![at(to), at(from), node], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })?;
        for row in rows {
            let (start, end) = row?;
            changes.push((epoch_of(&start)?, 1));
            changes.push((epoch_of(&end)?, -1));
        }
    }
    // Ends before starts at the same second: a tunnel replaced in the same
    // second is not two at once.
    changes.sort();
    let (mut open, mut c) = (0i64, 0usize);
    for p in points.iter_mut() {
        while c < changes.len() && changes[c].0 <= p.t {
            open += changes[c].1;
            c += 1;
        }
        let (mut peak, mut last, mut area) = (open, p.t, 0i64);
        let end = (p.t + step).min(now.max(p.t));
        while c < changes.len() && changes[c].0 < p.t + step {
            let at = changes[c].0.min(end);
            area += open * (at - last).max(0);
            last = last.max(at);
            open += changes[c].1;
            peak = peak.max(open);
            c += 1;
        }
        area += open * (end - last).max(0);
        p.open = peak;
        p.open_seconds = area;
    }

    // Requests and bytes, in total and per tunnel.
    let mut per: std::collections::HashMap<String, StatsTunnel> = Default::default();
    {
        let mut stmt = conn.prepare(
            "SELECT tunnel_id, at, bytes_in, bytes_out FROM tunnel_requests
             WHERE at >= ?1 AND at < ?2
              AND (?3 IS NULL OR tunnel_id IN (SELECT id FROM tunnels WHERE node = ?3))",
        )?;
        let rows = stmt.query_map(params![at(from), at(to), node], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, i64>(3)?,
            ))
        })?;
        for row in rows {
            let (id, when, bytes_in, bytes_out) = row?;
            let Some(i) = slot(epoch_of(&when)?) else {
                continue;
            };
            let p = &mut points[i];
            p.requests += 1;
            p.bytes_in += bytes_in;
            p.bytes_out += bytes_out;
            let t = per.entry(id).or_insert_with_key(|id| StatsTunnel {
                id: id.clone(),
                name: None,
                requests: vec![0; n],
                bytes_in: vec![0; n],
                bytes_out: vec![0; n],
            });
            t.requests[i] += 1;
            t.bytes_in[i] += bytes_in;
            t.bytes_out[i] += bytes_out;
        }
    }
    let total = |t: &StatsTunnel| {
        (
            t.bytes_in.iter().chain(&t.bytes_out).sum::<i64>(),
            t.requests.iter().sum::<i64>(),
        )
    };
    let mut tunnels: Vec<StatsTunnel> = per.into_values().collect();
    tunnels.sort_by(|a, b| total(b).cmp(&total(a)).then_with(|| a.id.cmp(&b.id)));
    tunnels.truncate(STATS_TOP);
    for t in &mut tunnels {
        t.name = conn
            .query_row("SELECT name FROM tunnels WHERE id=?1", [&t.id], |r| {
                r.get(0)
            })
            .optional()?
            .flatten();
    }

    // The latest first-kept line among tunnels that dropped lines.
    let complete_since: Option<String> = conn.query_row(
        "SELECT MAX(first) FROM (SELECT MIN(at) AS first FROM tunnel_requests
         GROUP BY tunnel_id HAVING COUNT(*) >= ?1)",
        [REQUESTS_KEPT],
        |r| r.get(0),
    )?;
    let complete_since = complete_since
        .map(|s| epoch_of(&s))
        .transpose()?
        .filter(|t| *t > from);
    Ok(Stats {
        range: grid.name.into(),
        step_seconds: step,
        from,
        to,
        now,
        points,
        tunnels,
        complete_since,
        requests_kept: REQUESTS_KEPT,
    })
}

/// What a `[tunnels] allow` entry names: a host name, or an address range.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AllowHost {
    /// A host name, lowercased: matches a target written with that name.
    Name(String),
    /// An address and prefix length: matches the target's resolved address.
    Net(std::net::IpAddr, u8),
}

/// One `[tunnels] allow` entry of a node: `<host>`, `<ip>` or
/// `<ip>/<prefix>`, with an optional `:<port>` (`[<v6>]:<port>`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AllowEntry {
    pub host: AllowHost,
    /// `None`: any port.
    pub port: Option<u16>,
}

fn parse_net(s: &str) -> Option<AllowHost> {
    use std::net::IpAddr;
    let (ip, len) = match s.split_once('/') {
        Some((ip, len)) => (ip, Some(len)),
        None => (s, None),
    };
    let ip: IpAddr = ip.parse().ok()?;
    let max = if ip.is_ipv4() { 32 } else { 128 };
    let len = match len {
        Some(l) if !l.is_empty() && l.bytes().all(|b| b.is_ascii_digit()) => {
            l.parse::<u8>().ok().filter(|l| *l <= max)?
        }
        Some(_) => return None,
        None => max,
    };
    Some(AllowHost::Net(canonical(ip), len))
}

/// An IPv4-mapped IPv6 address as the IPv4 address it is.
pub fn canonical(ip: std::net::IpAddr) -> std::net::IpAddr {
    match ip {
        std::net::IpAddr::V6(v6) => v6.to_ipv4_mapped().map_or(ip, std::net::IpAddr::V4),
        v4 => v4,
    }
}

fn parse_name(s: &str) -> Option<AllowHost> {
    (!s.is_empty()
        && s.len() <= 253
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-')))
    .then(|| AllowHost::Name(s.to_ascii_lowercase()))
}

impl AllowEntry {
    pub fn parse(s: &str) -> Result<AllowEntry> {
        let s = s.trim();
        let port = |p: &str| -> Result<u16> {
            p.parse::<u16>()
                .ok()
                .filter(|p| *p > 0)
                .with_context(|| format!("bad port {p:?}"))
        };
        let bad =
            || anyhow::anyhow!("want <host>, <ip> or <ip>/<prefix>, with an optional :<port>");
        if let Some(rest) = s.strip_prefix('[') {
            let (inner, after) = rest.split_once(']').ok_or_else(bad)?;
            let host = parse_net(inner).ok_or_else(bad)?;
            let port = match after {
                "" => None,
                p => Some(port(p.strip_prefix(':').ok_or_else(bad)?)?),
            };
            return Ok(AllowEntry { host, port });
        }
        if let Some(host) = parse_net(s) {
            return Ok(AllowEntry { host, port: None });
        }
        if let Some((h, p)) = s.rsplit_once(':') {
            let host = parse_net(h).or_else(|| parse_name(h)).ok_or_else(bad)?;
            if matches!(&host, AllowHost::Net(ip, _) if ip.is_ipv6()) {
                return Err(bad());
            }
            return Ok(AllowEntry {
                host,
                port: Some(port(p)?),
            });
        }
        Ok(AllowEntry {
            host: parse_name(s).ok_or_else(bad)?,
            port: None,
        })
    }

    /// Whether a target written as `name` (lowercased, no brackets) that
    /// resolved to `ip`, on `port`, is allowed by this entry.
    pub fn matches(&self, name: &str, ip: std::net::IpAddr, port: u16) -> bool {
        if self.port.is_some_and(|p| p != port) {
            return false;
        }
        match &self.host {
            AllowHost::Name(n) => n.eq_ignore_ascii_case(name),
            AllowHost::Net(net, len) => in_net(canonical(ip), *net, *len),
        }
    }
}

fn in_net(ip: std::net::IpAddr, net: std::net::IpAddr, len: u8) -> bool {
    use std::net::IpAddr;
    let (a, b, bits) = match (ip, net) {
        (IpAddr::V4(a), IpAddr::V4(b)) => (u128::from(u32::from(a)), u128::from(u32::from(b)), 32),
        (IpAddr::V6(a), IpAddr::V6(b)) => (u128::from(a), u128::from(b), 128),
        _ => return false,
    };
    if len == 0 {
        return true;
    }
    let shift = bits - u32::from(len);
    (a >> shift) == (b >> shift)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn conn() -> (tempfile::TempDir, Connection) {
        let dir = tempfile::tempdir().unwrap();
        let c = db::open(&dir.path().join("t.db")).unwrap();
        (dir, c)
    }

    fn task(c: &mut Connection) -> i64 {
        db::test_task(c, &Actor::new("human"), "t")
    }

    #[test]
    fn ids_are_hyphen_free_lowercase_alphanumerics() {
        for _ in 0..500 {
            let id = new_id();
            assert_eq!(id.len(), ID_LEN, "{id}");
            assert!(
                id.bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()),
                "{id}"
            );
            assert!(valid_id(&id));
        }
        for bad in ["", "a-b", "ABC", "a.b", "a_b", &"a".repeat(33)] {
            assert!(!valid_id(bad), "{bad}");
        }
    }

    #[test]
    fn targets_default_to_loopback() {
        assert_eq!(parse_target("3000").unwrap(), "http://127.0.0.1:3000");
        assert_eq!(
            parse_target("devbox.lan:8080").unwrap(),
            "http://devbox.lan:8080"
        );
        assert_eq!(parse_target("[::1]:80").unwrap(), "http://[::1]:80");
        for bad in [
            "",
            "0",
            "70000",
            "x",
            "http://a:1",
            "a:",
            ":80",
            "a/b:1",
            "a b:1",
        ] {
            assert!(parse_target(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn add_extend_close_and_expire_with_events() {
        let (_d, mut c) = conn();
        let n = task(&mut c);
        let actor = Actor::new("bot:ops");
        let new = NewTunnel {
            target: "5173".into(),
            name: Some("vite".into()),
            owner: format!("task:{n}"),
            ..Default::default()
        };
        let t = add(
            &mut c,
            &actor,
            &new,
            Some("node-1"),
            DEFAULT_TTL,
            Caps::default(),
            1_000,
        )
        .unwrap();
        assert_eq!(t.state, "open");
        assert_eq!(t.target, "http://127.0.0.1:5173");
        assert_eq!(t.host_header, "target");
        assert_eq!(t.node.as_deref(), Some("node-1"));
        assert_eq!(t.created_by, "bot:ops");
        assert_eq!(epoch_of(&t.expires_at).unwrap(), 1_000 + DEFAULT_TTL);
        assert!(t.is_open(1_000) && !t.is_open(1_000 + DEFAULT_TTL));
        assert!(open(&c, &t.id, 1_001).unwrap().is_some());

        let t = extend(&mut c, &actor, &t.id, 3_600, 2_000).unwrap();
        assert_eq!(epoch_of(&t.expires_at).unwrap(), 5_600);
        assert_eq!(list(&c, false).unwrap().len(), 1);

        // Past its expiry it is no longer open, then marked expired.
        assert!(open(&c, &t.id, 5_600).unwrap().is_none());
        assert_eq!(expire_due(&mut c, 5_600).unwrap(), 1);
        assert_eq!(expire_due(&mut c, 5_601).unwrap(), 0);
        let t = get(&c, &t.id).unwrap();
        assert_eq!(t.state, "expired");
        assert!(extend(&mut c, &actor, &t.id, 60, 6_000).is_err());
        assert!(list(&c, false).unwrap().is_empty());
        assert_eq!(list(&c, true).unwrap().len(), 1);
        let kinds: Vec<_> = events(&c, &t.id)
            .unwrap()
            .into_iter()
            .map(|e| (e.kind, e.actor))
            .collect();
        assert_eq!(
            kinds,
            [
                ("add".to_string(), "bot:ops".to_string()),
                ("extend".into(), "bot:ops".into()),
                ("expire".into(), EXPIRER.into()),
            ]
        );

        let t2 = add(&mut c, &actor, &new, None, 60, Caps::default(), 10_000).unwrap();
        let closed = close(&mut c, &Actor::new("owner"), &t2.id, 10_001).unwrap();
        assert_eq!(closed.state, "closed");
        assert!(closed.closed_at.is_some());
        assert!(open(&c, &t2.id, 10_002).unwrap().is_none());
        // Closing again changes nothing.
        close(&mut c, &Actor::new("owner"), &t2.id, 10_003).unwrap();
        assert_eq!(events(&c, &t2.id).unwrap().len(), 2);
    }

    #[test]
    fn visibility_is_private_by_default_and_public_on_request() {
        let (_d, mut c) = conn();
        let n = task(&mut c);
        let a = Actor::new("human");
        let mut new = NewTunnel {
            target: "3000".into(),
            owner: format!("task:{n}"),
            ..Default::default()
        };
        let t = add(&mut c, &a, &new, None, 60, Caps::default(), 0).unwrap();
        assert_eq!(t.visibility, PRIVATE);
        assert!(!t.is_public());
        assert_eq!(
            events(&c, &t.id).unwrap()[0].body.as_deref(),
            Some("http://127.0.0.1:3000")
        );
        new.visibility = Some(PUBLIC.into());
        let t = add(&mut c, &a, &new, None, 60, Caps::default(), 0).unwrap();
        assert!(t.is_public());
        assert_eq!(
            events(&c, &t.id).unwrap()[0].body.as_deref(),
            Some("http://127.0.0.1:3000, public")
        );
        new.visibility = Some("open".into());
        let e = add(&mut c, &a, &new, None, 60, Caps::default(), 0).unwrap_err();
        assert!(e.to_string().contains("want private or public"), "{e}");
    }

    #[test]
    fn owners_must_exist_and_tasks_not_be_done() {
        let (_d, mut c) = conn();
        let a = Actor::new("human");
        let mut new = NewTunnel {
            target: "3000".into(),
            ..Default::default()
        };
        for bad in ["", "me", "bot:nope", "task:x", "task:999"] {
            new.owner = bad.into();
            assert!(
                add(&mut c, &a, &new, None, 60, Caps::default(), 0).is_err(),
                "{bad}"
            );
        }
        let n = task(&mut c);
        db::set_task(
            &mut c,
            &a,
            n,
            &db::Changes {
                state: Some("done".into()),
                ..Default::default()
            },
        )
        .unwrap();
        new.owner = format!("task:{n}");
        let e = add(&mut c, &a, &new, None, 60, Caps::default(), 0).unwrap_err();
        assert!(e.to_string().contains("done"), "{e}");
    }

    #[test]
    fn a_done_task_closes_its_tunnels() {
        let (_d, mut c) = conn();
        let a = Actor::new("human");
        let n = task(&mut c);
        let other = task(&mut c);
        let mk = |c: &mut Connection, owner: String| {
            let new = NewTunnel {
                target: "3000".into(),
                owner,
                ..Default::default()
            };
            add(
                c,
                &a,
                &new,
                None,
                DEFAULT_TTL,
                Caps::default(),
                crate::remote::epoch(),
            )
            .unwrap()
        };
        let mine = mk(&mut c, format!("task:{n}"));
        let theirs = mk(&mut c, format!("task:{other}"));
        db::set_task(
            &mut c,
            &Actor::new("dispatcher"),
            n,
            &db::Changes {
                state: Some("done".into()),
                ..Default::default()
            },
        )
        .unwrap();
        let mine = get(&c, &mine.id).unwrap();
        assert_eq!(mine.state, "closed");
        let ev = events(&c, &mine.id).unwrap();
        let last = ev.last().unwrap();
        assert_eq!(
            (last.kind.as_str(), last.actor.as_str()),
            ("close", "dispatcher")
        );
        assert_eq!(last.body.as_deref(), Some(&*format!("task {n} done")));
        assert_eq!(get(&c, &theirs.id).unwrap().state, "open");
    }

    #[test]
    fn owners_and_the_server_have_a_cap_on_open_tunnels() {
        let (_d, mut c) = conn();
        let a = Actor::new("test");
        let n = task(&mut c);
        let other = task(&mut c);
        let caps = Caps {
            per_owner: 2,
            open: 3,
        };
        let mk = |c: &mut Connection, owner: &str, now: i64| {
            let new = NewTunnel {
                target: "3000".into(),
                owner: owner.into(),
                ..Default::default()
            };
            add(c, &a, &new, None, 100, caps, now)
        };
        let mine = format!("task:{n}");
        let theirs = format!("task:{other}");
        let first = mk(&mut c, &mine, 1_000).unwrap();
        mk(&mut c, &mine, 1_000).unwrap();
        let e = mk(&mut c, &mine, 1_000).unwrap_err().to_string();
        assert!(e.contains("max_per_owner"), "{e}");
        mk(&mut c, &theirs, 1_000).unwrap();
        let e = mk(&mut c, &theirs, 1_000).unwrap_err().to_string();
        assert!(e.contains("max_open"), "{e}");
        // Closing one frees its place; expired ones count for nothing.
        close(&mut c, &a, &first.id, 1_001).unwrap();
        mk(&mut c, &theirs, 1_001).unwrap();
        mk(&mut c, &mine, 2_000).unwrap();
    }

    #[test]
    fn access_lines_meter_bytes_and_keep_the_latest() {
        let (_d, mut c) = conn();
        let a = Actor::new("test");
        let n = task(&mut c);
        let new = NewTunnel {
            target: "3000".into(),
            owner: format!("task:{n}"),
            ..Default::default()
        };
        let t = add(&mut c, &a, &new, None, 100, Caps::default(), 1_000).unwrap();
        let line = |i: i64| Request {
            at: at(1_000 + i),
            method: "GET".into(),
            path: format!("/p{i}"),
            status: 200,
            bytes_in: 10,
            bytes_out: 100,
            duration_ms: 5,
            who: "owner".into(),
            client_ip: "192.168.0.9".into(),
            websocket: false,
        };
        for i in 0..REQUESTS_KEPT + 5 {
            log_request(&mut c, &t.id, &line(i)).unwrap();
        }
        let t = get(&c, &t.id).unwrap();
        assert_eq!((t.bytes_in, t.bytes_out), (10 * 1005, 100 * 1005));
        let kept: i64 = c
            .query_row("SELECT COUNT(*) FROM tunnel_requests", [], |r| r.get(0))
            .unwrap();
        assert_eq!(kept, REQUESTS_KEPT);
        let last = requests(&c, &t.id, 2).unwrap();
        assert_eq!(last.len(), 2);
        assert_eq!(last[1], line(REQUESTS_KEPT + 4));
        assert_eq!(last[0].path, format!("/p{}", REQUESTS_KEPT + 3));
    }

    #[test]
    fn stats_count_open_tunnels_requests_and_bytes_per_step() {
        let (_d, mut c) = conn();
        let a = Actor::new("test");
        let n = task(&mut c);
        let owner = format!("task:{n}");
        let grid = crate::node_metrics::Grid {
            name: "1h",
            source: crate::node_metrics::Source::Raw,
            step: 60,
            from: 6_000,
            to: 6_300,
        };
        let new = |name: &str| NewTunnel {
            target: "3000".into(),
            owner: owner.clone(),
            name: Some(name.into()),
            ..Default::default()
        };
        // web: 6_030 to its close at 6_150; api: 6_100 on, until 9_000.
        let web = add(&mut c, &a, &new("web"), None, 1_000, Caps::default(), 6_030).unwrap();
        let api = add(&mut c, &a, &new("api"), None, 2_900, Caps::default(), 6_100).unwrap();
        close(&mut c, &a, &web.id, 6_150).unwrap();
        // Before the range: counted in no step.
        let old = add(&mut c, &a, &new("old"), None, 10, Caps::default(), 100).unwrap();
        let line = |t: i64, b_in: i64, b_out: i64| Request {
            at: at(t),
            method: "GET".into(),
            path: "/".into(),
            status: 200,
            bytes_in: b_in,
            bytes_out: b_out,
            duration_ms: 1,
            who: "owner".into(),
            client_ip: "192.168.0.9".into(),
            websocket: false,
        };
        for (id, t, i, o) in [
            (&web.id, 6_031, 10, 100),
            (&web.id, 6_059, 10, 100),
            (&web.id, 6_140, 20, 200),
            (&api.id, 6_101, 1, 5000),
            (&api.id, 6_299, 1, 1),
            (&api.id, 6_300, 1, 1),
        ] {
            log_request(&mut c, id, &line(t, i, o)).unwrap();
        }
        let s = stats(&c, &grid, 6_290, None).unwrap();
        assert_eq!(s.step_seconds, 60);
        let ts: Vec<i64> = s.points.iter().map(|p| p.t).collect();
        assert_eq!(ts, [6_000, 6_060, 6_120, 6_180, 6_240]);
        let col = |f: fn(&StatsPoint) -> i64| s.points.iter().map(f).collect::<Vec<_>>();
        assert_eq!(col(|p| p.open), [1, 2, 2, 1, 1]);
        // Tunnel-seconds: web 6_030-6_150, api from 6_100; the last step ends at now.
        assert_eq!(col(|p| p.open_seconds), [30, 80, 90, 60, 50]);
        assert_eq!(col(|p| p.requests), [2, 1, 1, 0, 1]);
        assert_eq!(col(|p| p.bytes_in), [20, 1, 20, 0, 1]);
        assert_eq!(col(|p| p.bytes_out), [200, 5000, 200, 0, 1]);
        // Busiest first by bytes; a tunnel without lines in the range is out.
        let names: Vec<_> = s.tunnels.iter().map(|t| t.name.as_deref()).collect();
        assert_eq!(names, [Some("api"), Some("web")]);
        assert_eq!(s.tunnels[1].requests, [2, 0, 1, 0, 0]);
        assert!(s.tunnels.iter().all(|t| t.id != old.id));
        assert_eq!(s.complete_since, None);
        // One node's tunnels (`?node=`): web on a, api on b.
        c.execute("UPDATE tunnels SET node='a' WHERE id=?1", [&web.id])
            .unwrap();
        c.execute("UPDATE tunnels SET node='b' WHERE id=?1", [&api.id])
            .unwrap();
        let on_a = stats(&c, &grid, 6_290, Some("a")).unwrap();
        let col_a = |f: fn(&StatsPoint) -> i64| on_a.points.iter().map(f).collect::<Vec<_>>();
        assert_eq!(col_a(|p| p.open), [1, 1, 1, 0, 0]);
        assert_eq!(col_a(|p| p.requests), [2, 0, 1, 0, 0]);
        let names: Vec<_> = on_a.tunnels.iter().map(|t| t.name.as_deref()).collect();
        assert_eq!(names, [Some("web")]);
        assert!(stats(&c, &grid, 6_290, Some("c"))
            .unwrap()
            .tunnels
            .is_empty());

        // A tunnel that dropped lines: complete from its first kept one.
        let busy = add(
            &mut c,
            &a,
            &new("busy"),
            None,
            2_900,
            Caps::default(),
            6_000,
        )
        .unwrap();
        for i in 0..REQUESTS_KEPT + 3 {
            log_request(&mut c, &busy.id, &line(6_010 + i / 5, 1, 1)).unwrap();
        }
        let s = stats(&c, &grid, 6_290, None).unwrap();
        assert_eq!(s.complete_since, Some(6_010));
        assert_eq!(s.tunnels[0].name.as_deref(), Some("api"));
        assert_eq!(s.tunnels.len(), STATS_TOP);
    }

    #[test]
    fn allow_entries() {
        use std::net::IpAddr;
        let ip = |s: &str| s.parse::<IpAddr>().unwrap();
        for (entry, name, addr, port, want) in [
            ("devbox.lan", "devbox.lan", "10.0.0.2", 3000, true),
            ("DevBox.lan:3000", "devbox.lan", "10.0.0.2", 3000, true),
            ("devbox.lan:3000", "devbox.lan", "10.0.0.2", 3001, false),
            ("devbox.lan", "other.lan", "10.0.0.2", 3000, false),
            ("10.0.0.2", "10.0.0.2", "10.0.0.2", 1, true),
            ("10.0.0.0/8:80", "x", "10.9.9.9", 80, true),
            ("10.0.0.0/8:80", "x", "11.0.0.1", 80, false),
            ("10.0.0.0/8", "x", "::ffff:10.1.1.1", 80, true),
            ("fd00::/8", "x", "fd12::1", 80, true),
            ("[fd00::1]:8080", "x", "fd00::1", 8080, true),
            ("[fd00::/16]", "x", "fd00:1::1", 1, true),
            ("0.0.0.0/0", "x", "8.8.8.8", 1, true),
        ] {
            let e = AllowEntry::parse(entry).unwrap();
            assert_eq!(
                e.matches(name, ip(addr), port),
                want,
                "{entry} {name} {addr}:{port}"
            );
        }
        for bad in [
            "",
            "a b",
            "10.0.0.0/33",
            "10.0.0.0/",
            "host:0",
            "host:x",
            "fd00::1:99999",
            "[fd00::1",
            "[fd00::1]x",
            "http://x",
        ] {
            assert!(AllowEntry::parse(bad).is_err(), "{bad}");
        }
    }
}
