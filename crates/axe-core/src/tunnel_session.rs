//! TCP and shell sessions through the server (`axe-server`
//! `tunnel_sessions.rs`): their kinds, their WebSocket's settings and the
//! session log, one row per session: who opened it, on which node, when and
//! how many bytes. Never what was typed, shown or sent.
use anyhow::Result;
use rusqlite::{params, Connection};

use crate::iam;

/// The session log.
pub const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS tunnel_sessions (
 id TEXT PRIMARY KEY, protocol TEXT NOT NULL CHECK (protocol IN ('tcp','shell')),
 node TEXT NOT NULL, principal TEXT NOT NULL, token_id INTEGER NOT NULL,
 owner_access INTEGER NOT NULL DEFAULT 0,
 started_at TEXT NOT NULL, ended_at TEXT, end_reason TEXT,
 bytes_in INTEGER NOT NULL DEFAULT 0, bytes_out INTEGER NOT NULL DEFAULT 0
);";

/// Ended sessions kept, newest first.
pub const KEPT: i64 = 10_000;

/// The largest frame either side of a session sends (raw bytes come in
/// frames of 16 to 32 KiB).
pub const MAX_FRAME: usize = 64 * 1024;
/// The most bytes the server holds for one direction of a session.
pub const MAX_BUFFERED: usize = 512 * 1024;

/// What a tunnelled connection carries.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Protocol {
    Http,
    Tcp,
    Shell,
}

impl Protocol {
    pub const ALL: [Protocol; 3] = [Protocol::Http, Protocol::Tcp, Protocol::Shell];

    pub fn as_str(self) -> &'static str {
        match self {
            Protocol::Http => "http",
            Protocol::Tcp => "tcp",
            Protocol::Shell => "shell",
        }
    }
}

/// Why a session ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum End {
    /// Its client left.
    Closed,
    /// The node's end finished.
    Finished,
    /// No byte moved for the idle time.
    Idle,
    NodeLost,
    /// The API key that opened it was revoked or expired.
    KeyRevoked,
    ServerStopped,
}

impl End {
    pub fn as_str(self) -> &'static str {
        match self {
            End::Closed => "closed",
            End::Finished => "finished",
            End::Idle => "idle",
            End::NodeLost => "node_lost",
            End::KeyRevoked => "key_revoked",
            End::ServerStopped => "server_stopped",
        }
    }

    /// What the client is told; `None` when an end of the session itself
    /// ended it.
    pub fn message(self) -> Option<&'static str> {
        match self {
            End::Closed | End::Finished => None,
            End::Idle => Some("the session was idle for too long"),
            End::NodeLost => Some("the node disconnected"),
            End::KeyRevoked => Some("the API key that opened this session was revoked"),
            End::ServerStopped => Some("the server is stopping"),
        }
    }
}

/// The settings of every tunnel WebSocket: each frame is written as it
/// comes, so a slow reader slows the sender instead of filling memory.
pub fn socket_config() -> tungstenite::protocol::WebSocketConfig {
    tungstenite::protocol::WebSocketConfig::default()
        .read_buffer_size(32 * 1024)
        .write_buffer_size(0)
        .max_write_buffer_size(MAX_BUFFERED)
        .max_message_size(Some(MAX_FRAME))
        .max_frame_size(Some(MAX_FRAME))
}

/// Records session `id`, opened by `by` on `node` (`node:<id>`), in the log
/// and in `iam_events`.
pub fn begin(
    conn: &Connection,
    id: &str,
    protocol: Protocol,
    node: &str,
    by: &iam::By,
    now: i64,
) -> Result<()> {
    let tx = conn.unchecked_transaction()?;
    tx.execute(
        "INSERT INTO tunnel_sessions (id, protocol, node, principal, token_id, started_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            id,
            protocol.as_str(),
            node,
            by.actor,
            by.token_id,
            crate::tunnel::at(now)
        ],
    )?;
    tx.execute(
        "DELETE FROM tunnel_sessions WHERE ended_at IS NOT NULL
          AND rowid <= (SELECT max(rowid) FROM tunnel_sessions) - ?1",
        [KEPT],
    )?;
    iam::record(
        &tx,
        by,
        "tunnel_session",
        node,
        &serde_json::json!({"session": id, "protocol": protocol.as_str()}),
        None,
        now,
    )?;
    tx.commit()?;
    Ok(())
}

/// Records how session `id` ended and the bytes it moved.
pub fn finish(
    conn: &Connection,
    id: &str,
    end: End,
    bytes_in: u64,
    bytes_out: u64,
    now: i64,
) -> Result<()> {
    conn.execute(
        "UPDATE tunnel_sessions SET ended_at=?2, end_reason=?3, bytes_in=?4, bytes_out=?5
         WHERE id=?1 AND ended_at IS NULL",
        params![
            id,
            crate::tunnel::at(now),
            end.as_str(),
            bytes_in as i64,
            bytes_out as i64
        ],
    )?;
    Ok(())
}

/// The newest session still open in the log. At a start, before any new one
/// opens, a server that crashed left it and those before it
/// ([`end_left_over`]).
pub fn left_over(conn: &Connection) -> Result<Option<i64>> {
    Ok(conn.query_row(
        "SELECT max(rowid) FROM tunnel_sessions WHERE ended_at IS NULL",
        [],
        |r| r.get(0),
    )?)
}

/// Ends the open sessions up to `last` ([`left_over`]).
pub fn end_left_over(conn: &Connection, last: i64, now: i64) -> Result<usize> {
    Ok(conn.execute(
        "UPDATE tunnel_sessions SET ended_at=?1, end_reason=?2
         WHERE ended_at IS NULL AND rowid <= ?3",
        params![crate::tunnel::at(now), End::ServerStopped.as_str(), last],
    )?)
}

/// Why a session opened with key `token` on `node` (its id) may not go on:
/// the key is gone, or the node was removed.
pub fn refused(conn: &Connection, token: i64, node: &str, now: i64) -> Result<Option<End>> {
    if iam::resolve_key(conn, token, now)?.is_none() {
        return Ok(Some(End::KeyRevoked));
    }
    let removed = crate::node_bind::state(conn, node)?.is_some_and(|s| s == "removed");
    Ok(removed.then_some(End::NodeLost))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn db() -> (tempfile::TempDir, Connection) {
        let dir = tempfile::tempdir().unwrap();
        let conn = crate::db::open(&dir.path().join("t.db")).unwrap();
        (dir, conn)
    }

    #[test]
    fn a_session_is_logged_with_its_opener_node_times_and_bytes() {
        let (_dir, conn) = db();
        let by = iam::By {
            token_id: Some(7),
            actor: "owner".into(),
        };
        begin(&conn, "s1", Protocol::Shell, "node:n1", &by, 1000).unwrap();
        begin(&conn, "s2", Protocol::Tcp, "node:n1", &by, 1001).unwrap();
        finish(&conn, "s1", End::Idle, 3, 5, 1010).unwrap();
        // The first end stands.
        finish(&conn, "s1", End::Closed, 9, 9, 1020).unwrap();
        let last = left_over(&conn).unwrap().unwrap();
        // One opened since then goes on.
        begin(&conn, "s3", Protocol::Tcp, "node:n1", &by, 1025).unwrap();
        assert_eq!(end_left_over(&conn, last, 1030).unwrap(), 1);
        finish(&conn, "s3", End::Closed, 0, 0, 1040).unwrap();
        assert_eq!(left_over(&conn).unwrap(), None);
        let row = |id: &str| -> (String, String, i64, String, String, i64, i64) {
            conn.query_row(
                "SELECT protocol, principal, token_id, ended_at, end_reason, bytes_in, bytes_out
                 FROM tunnel_sessions WHERE id=?1",
                [id],
                |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                        r.get(6)?,
                    ))
                },
            )
            .unwrap()
        };
        assert_eq!(
            row("s1"),
            (
                "shell".into(),
                "owner".into(),
                7,
                crate::tunnel::at(1010),
                "idle".into(),
                3,
                5
            )
        );
        assert_eq!(row("s2").4, "server_stopped");
        assert_eq!(row("s3").4, "closed");
        let events: i64 = conn
            .query_row(
                "SELECT count(*) FROM iam_events WHERE kind='tunnel_session' AND target='node:n1'
                  AND token_id=7",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(events, 3);
    }

    #[test]
    fn a_session_is_refused_once_its_key_is_revoked() {
        let (_dir, conn) = db();
        let key = iam::NewToken {
            principal: iam::OWNER.into(),
            kind: iam::API_KEY.into(),
            ..Default::default()
        };
        let (t, _) = iam::mint(&conn, &key, &iam::By::system(), 1000).unwrap();
        assert_eq!(refused(&conn, t.id, "n1", 1001).unwrap(), None);
        iam::revoke(&conn, t.id, &iam::By::system(), None, 1002).unwrap();
        assert_eq!(
            refused(&conn, t.id, "n1", 1003).unwrap(),
            Some(End::KeyRevoked)
        );
    }
}
