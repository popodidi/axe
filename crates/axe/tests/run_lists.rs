//! The run lists, `GET /api/runs` and `GET /api/bot-runs`: a time range
//! (`since`, `until`), pages of older rows (`before`), and a clear 400 for a
//! bad value or a parameter the route does not know.
mod common;
use common::Server;
use serde_json::{json, Value};

const ROUTES: [(&str, usize); 2] = [("/api/runs", 1000), ("/api/bot-runs", 500)];
/// More rows than either route returns at once.
const ROWS: i64 = 1205;

/// A server with [`ROWS`] task runs and as many bot runs. Run `n` of each
/// started `n` minutes after 2026-01-01T00:00Z, with nanoseconds as axe
/// writes them on odd rows and whole seconds on even ones.
fn seeded(dir: &std::path::Path) -> Server {
    let srv = Server::start(dir);
    let add = ["task", "add", "--title", "listed", "--owner", common::OWNER];
    let task = srv.ok(&add);
    let task = task.trim().trim_start_matches('#');
    let mut c = axe::db::open(&srv.db).unwrap();
    common::ensure_bot(&mut c, "lister");
    let started = "strftime('%Y-%m-%dT%H:%M:%S', '2026-01-01', '+'||n||' minutes')
                   || CASE n % 2 WHEN 1 THEN '.123456789Z' ELSE 'Z' END";
    c.execute_batch(&format!(
        "WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM s WHERE n < {ROWS})
         INSERT INTO runs(id, task_id, agent, mode, claim, started_at, ended_at, log_path)
          SELECT n, {task}, 'a', 'fresh', 'c', {started}, '2026-02-01T00:00:00Z', '' FROM s;
         WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM s WHERE n < {ROWS})
         INSERT INTO bot_runs(id, bot_id, agent, mode, claim, dispatcher, generation,
                              started_at, ended_at, context_id)
          SELECT n, b.id, 'a', 'fresh', 'c', 'd', 'g', {started}, '2026-02-01T00:00:00Z',
                 (SELECT MIN(id) FROM bot_contexts WHERE bot_id = b.id)
          FROM s, bots b WHERE b.name = 'lister';"
    ))
    .unwrap();
    srv
}

/// Status and body of a GET as `bearer`.
fn get_as(srv: &Server, bearer: &str, path: &str) -> (u16, Value) {
    let r = ureq::get(&format!("{}{path}", srv.url))
        .set("Authorization", &format!("Bearer {bearer}"))
        .call();
    match r {
        Ok(r) => (r.status(), r.into_json().unwrap()),
        Err(ureq::Error::Status(c, r)) => (c, r.into_json().unwrap()),
        Err(e) => panic!("GET {path}: {e}"),
    }
}

fn get(srv: &Server, path: &str) -> (u16, Value) {
    get_as(srv, &srv.token().unwrap(), path)
}

fn ids(srv: &Server, path: &str) -> Vec<i64> {
    let (status, v) = get(srv, path);
    assert_eq!(status, 200, "GET {path}: {v}");
    ids_of(&v)
}

fn ids_of(v: &Value) -> Vec<i64> {
    let rows = v.as_array().unwrap().iter();
    rows.map(|r| r["id"].as_i64().unwrap()).collect()
}

fn down(from: i64, to: i64) -> Vec<i64> {
    (to..=from).rev().collect()
}

#[test]
fn a_time_range_bounds_both_lists() {
    let dir = tempfile::tempdir().unwrap();
    let srv = seeded(dir.path());
    for (route, _) in ROUTES {
        // `since` is inclusive, `until` exclusive. 20:00 is run 1200.
        assert_eq!(
            ids(&srv, &format!("{route}?since=2026-01-01T20:00:00Z")),
            down(ROWS, 1200),
            "{route} since"
        );
        // Older than the newest 50, so not in the default list.
        assert_eq!(
            ids(&srv, &format!("{route}?until=2026-01-01T00:04:00Z")),
            down(3, 1),
            "{route} until"
        );
        assert_eq!(
            ids(
                &srv,
                &format!("{route}?since=2026-01-01T00:03:00Z&until=2026-01-01T00:07Z")
            ),
            down(6, 3),
            "{route} both"
        );
        // An age, as in the other lists: every row here is older.
        assert_eq!(ids(&srv, &format!("{route}?since=0s")), [0; 0], "{route}");
        assert_eq!(ids(&srv, &format!("{route}?until=0s&limit=1")), [ROWS]);
        // Without a range, the newest 50 as before.
        assert_eq!(ids(&srv, route), down(ROWS, ROWS - 49), "{route}");
    }
}

#[test]
fn pages_reach_every_older_run_once() {
    let dir = tempfile::tempdir().unwrap();
    let srv = seeded(dir.path());
    for (route, cap) in ROUTES {
        for (range, want) in [
            ("", down(ROWS, 1)),
            (
                "&since=2026-01-01T00:02:00Z&until=2026-01-01T20:00:00Z",
                down(1199, 2),
            ),
        ] {
            // Asking for more than the cap still returns the cap.
            let mut page = ids(&srv, &format!("{route}?limit=9999{range}"));
            assert_eq!(page.len(), cap, "{route}");
            let mut seen = Vec::new();
            while let Some(last) = page.last().copied() {
                seen.extend(page);
                assert!(seen.len() <= ROWS as usize, "{route} repeats rows");
                page = ids(&srv, &format!("{route}?limit=9999&before={last}{range}"));
            }
            assert_eq!(seen, want, "{route}{range}");
        }
    }
    // The filters and the page combine.
    assert_eq!(
        ids(&srv, "/api/runs?task=1&before=4&limit=2"),
        down(3, 2),
        "task"
    );
    assert_eq!(
        ids(&srv, "/api/bot-runs?bot=lister&before=4&limit=2"),
        down(3, 2),
        "bot"
    );
    assert_eq!(ids(&srv, "/api/runs?live=1&before=4"), [0; 0]);
}

#[test]
fn a_bad_value_or_unknown_parameter_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    for (route, _) in ROUTES {
        for (query, says) in [
            ("since=yesterday", "since: bad time bound \"yesterday\""),
            ("until=2026-12-20", "until: bad time bound \"2026-12-20\""),
            (
                "since=2026-01-02T00:00:00Z&until=2026-01-01T00:00:00Z",
                "since must be before until",
            ),
            ("before=x", "invalid before \"x\""),
            ("offset=50", "unknown query parameter \"offset\" (expected "),
            ("limit=5&sicne=7d", "unknown query parameter \"sicne\""),
        ] {
            let (status, v) = get(&srv, &format!("{route}?{query}"));
            assert_eq!(status, 400, "{route}?{query}: {v}");
            let error = v["error"].as_str().unwrap();
            assert!(error.contains(says), "{route}?{query}: {error}");
        }
    }
    // What released apps send (v0.14 on) keeps working.
    for path in [
        "/api/runs?task=1&limit=200",
        "/api/runs?live=1&limit=100",
        "/api/bot-runs?live=1&limit=1000",
        "/api/bot-runs?bot=b&limit=1000&context=background",
    ] {
        assert_eq!(ids(&srv, path), [0; 0], "{path}");
    }
}

/// Who may read the lists is as before: a bot reads both, a stats key
/// neither, whatever parameters it sends.
#[test]
fn the_lists_keep_their_permissions() {
    let dir = tempfile::tempdir().unwrap();
    let srv = seeded(dir.path());
    let bot = common::key_for(&srv.db, "bot:lister");
    let made: Value = ureq::post(&format!("{}/api/tokens", srv.url))
        .set("Authorization", &format!("Bearer {}", srv.token().unwrap()))
        .send_json(json!({"label": "stats", "role": "roles/stats.reader"}))
        .unwrap()
        .into_json()
        .unwrap();
    let stats = made["secret"].as_str().unwrap();
    for (route, _) in ROUTES {
        for query in ["", "?until=2026-01-01T00:04:00Z", "?before=4"] {
            let path = format!("{route}{query}");
            let (status, v) = get_as(&srv, &bot, &path);
            assert_eq!(status, 200, "bot {path}: {v}");
            assert_eq!(ids_of(&v), ids(&srv, &path), "bot {path}");
            let (status, v) = get_as(&srv, stats, &path);
            assert_eq!(status, 403, "stats {path}: {v}");
        }
        let (status, _) = get_as(&srv, stats, &format!("{route}?offset=1"));
        assert_eq!(status, 403, "refused before its parameters are read");
    }
}
