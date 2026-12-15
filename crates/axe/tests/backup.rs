//! `axe backup` (`POST /api/backup`) against a live server: it succeeds
//! while the server is busy and whatever its temp dir is, and a failure
//! reaches the CLI as the server's reason, never as a dropped connection.
mod common;

use std::io::Read;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use axe::db;
use common::{Server, TOKEN};

const SEEDED: i64 = 300;

/// A snapshot's integrity check, task count and journal mode.
fn integrity(path: &Path) -> (String, i64, String) {
    let c = rusqlite::Connection::open(path).unwrap();
    let mode: String = c
        .query_row("PRAGMA journal_mode", [], |r| r.get(0))
        .unwrap();
    let check: String = c
        .query_row("PRAGMA integrity_check", [], |r| r.get(0))
        .unwrap();
    let tasks: i64 = c
        .query_row("SELECT COUNT(*) FROM tasks", [], |r| r.get(0))
        .unwrap();
    (check, tasks, mode)
}

fn staged_left(dir: &Path) -> Vec<String> {
    std::fs::read_dir(dir)
        .unwrap()
        .filter_map(|e| e.ok()?.file_name().into_string().ok())
        .filter(|n| n.starts_with(".axe-backup-"))
        .collect()
}

#[test]
fn backup_succeeds_on_a_busy_server_with_an_unusable_temp_dir() {
    let dir = tempfile::tempdir().unwrap();
    let config = dir.path().join("config.toml");
    std::fs::write(&config, "").unwrap();
    // The server's temp dir refuses every write, as a full or over-quota
    // tmpfs `/tmp` does (and as root too: a file is not a directory).
    // Backups used to be staged there and failed with "Unexpected EOF".
    let no_tmp = dir.path().join("not-a-dir");
    std::fs::write(&no_tmp, "").unwrap();
    let srv = Server::start_with(
        dir.path(),
        &config,
        Some(TOKEN),
        &[],
        &[("TMPDIR", no_tmp.to_str().unwrap())],
    );

    // Another connection with uncheckpointed commits and a statement left
    // in progress (an open read transaction) for the whole test.
    let other = db::open(&srv.db).unwrap();
    other.pragma_update(None, "wal_autocheckpoint", 0).unwrap();
    let tx = other.unchecked_transaction().unwrap();
    for id in 1..=SEEDED {
        tx.execute(
            "INSERT INTO tasks (id, title, state, created_at, updated_at, labels, owner)
             VALUES (?1, 'seeded', 'pending', 'then', 'then', '[\"busy\"]', 'human')",
            [id],
        )
        .unwrap();
        tx.execute(
            "INSERT INTO events (task_id, at, actor, kind, from_value, to_value, body)
             VALUES (?1, 'then', 'ops', 'created', NULL, 'seeded', 'state=pending')",
            [id],
        )
        .unwrap();
    }
    tx.commit().unwrap();
    let mut held = other.prepare("SELECT id FROM events").unwrap();
    let mut rows = held.query([]).unwrap();
    assert!(rows.next().unwrap().is_some());

    let stop = AtomicBool::new(false);
    let served = AtomicUsize::new(0);
    let written = AtomicUsize::new(0);
    let snapshots = std::thread::scope(|s| {
        // Readers on the server's shared connection, as the portal, the node
        // and Telegram boards keep it busy.
        for _ in 0..3 {
            s.spawn(|| {
                while !stop.load(Ordering::Relaxed) {
                    let r = srv.request("/api/tasks?all=1").call().unwrap();
                    assert_eq!(r.status(), 200);
                    served.fetch_add(1, Ordering::Relaxed);
                }
            });
        }
        // A writer through the server.
        s.spawn(|| {
            while !stop.load(Ordering::Relaxed) {
                srv.ok(&[
                    "task",
                    "add",
                    "--title",
                    "during backup",
                    "--owner",
                    common::OWNER,
                ]);
                written.fetch_add(1, Ordering::Relaxed);
            }
        });
        let backups: Vec<_> = (0..3)
            .map(|i| {
                let srv = &srv;
                let to = dir.path().join(format!("snap-{i}.db"));
                s.spawn(move || {
                    let out = srv.run(&["backup", to.to_str().unwrap()]);
                    (to, out)
                })
            })
            .collect();
        let done: Vec<_> = backups.into_iter().map(|b| b.join()).collect();
        // Stop the load before any assertion, so a failure ends the test.
        stop.store(true, Ordering::Relaxed);
        done
    });
    for done in snapshots {
        let (to, out) = done.unwrap();
        assert!(out.status.success(), "backup: {out:?}");
        let (check, tasks, mode) = integrity(&to);
        assert_eq!(check, "ok");
        // Standalone: no WAL to carry along with the file.
        assert_eq!(mode, "delete");
        assert!(tasks >= SEEDED, "{tasks} tasks in {}", to.display());
    }
    assert!(served.load(Ordering::Relaxed) > 0);
    assert!(written.load(Ordering::Relaxed) > 0);
    drop(rows);
    drop(held);

    // The snapshot is a standalone database the CLI can open, and nothing
    // staged is left next to the live one.
    let snap = dir.path().join("snap-0.db");
    let c = db::open(&snap).unwrap();
    assert_eq!(
        db::events(&c, SEEDED)
            .unwrap()
            .into_iter()
            .map(|e| e.kind)
            .collect::<Vec<_>>(),
        ["created"]
    );
    assert_eq!(staged_left(dir.path()), Vec::<String>::new());
}

#[test]
fn backup_failure_answers_500_with_the_reason() {
    let dir = tempfile::tempdir().unwrap();
    let mut srv = Server::start(dir.path());
    srv.ok(&["task", "add", "--title", "t", "--owner", common::OWNER]);
    // The database file is gone from under the running server: no snapshot
    // can be taken.
    std::fs::rename(&srv.db, dir.path().join("moved.db")).unwrap();

    let error = ureq::post(&format!("{}/api/backup", srv.url))
        .set("Authorization", &format!("Bearer {TOKEN}"))
        .call()
        .unwrap_err();
    let ureq::Error::Status(500, resp) = error else {
        panic!("expected HTTP 500, got {error}");
    };
    let body: serde_json::Value = resp.into_json().unwrap();
    let msg = body["error"].as_str().unwrap();
    assert!(msg.starts_with("backup failed: "), "{body}");
    assert!(msg.contains("unable to open database file"), "{body}");

    let to = dir.path().join("snap.db");
    let out = srv.run(&["backup", to.to_str().unwrap()]);
    assert!(!out.status.success());
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(stderr.contains("backup failed: "), "{stderr}");
    assert!(!stderr.contains("Unexpected EOF"), "{stderr}");
    assert!(!to.exists());
    assert_eq!(staged_left(dir.path()), Vec::<String>::new());

    // The server logged why.
    let mut log = srv.child.stderr.take().unwrap();
    srv.child.kill().unwrap();
    srv.child.wait().unwrap();
    let mut text = String::new();
    log.read_to_string(&mut text).unwrap();
    assert!(
        text.contains("axe server: backup failed: ") && text.contains("unable to open database"),
        "{text}"
    );
}
