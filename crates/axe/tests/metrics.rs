mod common;

use axe::{db, metrics::Metrics};
use common::{Server, TOKEN};
use std::time::{Duration, Instant};

fn scrape(srv: &Server) -> String {
    let response = ureq::get(&format!("{}/metrics", srv.url)).call().unwrap();
    assert_eq!(
        response.header("Content-Type"),
        Some("text/plain; version=0.0.4; charset=utf-8")
    );
    response.into_string().unwrap()
}

#[test]
fn aggregate_snapshot_is_read_only_bounded_and_survives_reset() {
    let dir = tempfile::tempdir().unwrap();
    let conn = db::open(&dir.path().join("fixture.db")).unwrap();
    conn.execute_batch("INSERT INTO tasks (title,detail,state,created_at,updated_at,owner,labels) VALUES
        ('private-title','private-detail','pending','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z','bot:ops','[\"orchid\",\"web\"]'),
        ('hidden','secret','done','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z',NULL,'[\"secret-project\",\"web\",\"secret-label\"]');
        INSERT INTO runs(task_id,agent,mode,claim,started_at,ended_at,log_path) VALUES
        (1,'secret-agent','fresh','secret-claim','2026-01-01T00:00:00Z',NULL,'private-path'),
        (2,'secret-agent','fresh','secret-claim','2026-01-01T00:00:00Z','2026-01-01T00:01:00Z','private-path');").unwrap();
    let changes = conn.total_changes();
    // Without `[metrics] owners`, every owner is `other`; no task owner is
    // `unowned`; without `[metrics] labels`, no label series.
    let unlisted = Metrics::default();
    unlisted.refresh(&conn).unwrap();
    let body = unlisted.render(0, 0);
    assert!(body.contains("axe_active_runs{owner=\"other\"} 1\n"));
    assert!(body.contains("axe_completed_runs{owner=\"unowned\"} 1\n"));
    assert!(!body.contains("bot:ops"));
    assert!(!body.contains("axe_label_"));
    assert!(!body.contains("project="));
    // The replay cache and the database file's size and free pages.
    assert!(body.contains("axe_replay_rows 0\n"), "{body}");
    assert!(body.contains("axe_db_size_bytes "), "{body}");
    assert!(body.contains("axe_db_free_bytes "), "{body}");
    let m = Metrics::new(&["bot:ops".into()], &["orchid".into(), "web".into()]);
    m.refresh(&conn).unwrap();
    let body = m.render(0, 0);
    assert!(body.contains("axe_tasks{owner=\"all\",state=\"pending\"} 1\n"));
    assert!(body.contains("axe_tasks{owner=\"unowned\",state=\"done\"} 1\n"));
    assert!(body.contains("axe_active_runs{owner=\"bot:ops\"} 1\n"));
    assert!(body.contains("axe_completed_runs{owner=\"other\"} 0\n"));
    // Label series count a task under each listed label it carries (its
    // project counts), so they overlap and have no `all` or `other`.
    assert!(body.contains("axe_label_tasks{label=\"orchid\",state=\"pending\"} 1\n"));
    assert!(body.contains("axe_label_tasks{label=\"web\",state=\"pending\"} 1\n"));
    assert!(body.contains("axe_label_tasks{label=\"web\",state=\"done\"} 1\n"));
    assert!(body.contains("axe_label_active_runs{label=\"web\"} 1\n"));
    assert!(body.contains("axe_label_completed_runs{label=\"web\"} 1\n"));
    assert!(!body.contains("label=\"all\""));
    let seconds: f64 = body
        .lines()
        .find(|s| s.starts_with("axe_completed_run_duration_seconds{owner=\"all\"}"))
        .unwrap()
        .split_whitespace()
        .last()
        .unwrap()
        .parse()
        .unwrap();
    assert!((seconds - 60.).abs() < 0.001);
    for secret in ["private", "secret", "hidden", "task_id", "session_id"] {
        assert!(!body.contains(secret));
    }
    assert_eq!(changes, conn.total_changes());
    // Rendering is cache-only, even if the underlying connection is unavailable.
    drop(conn);
    assert_eq!(body, m.render(0, 0));
    let fresh = Metrics::new(&["bot:ops".into()], &[]);
    let conn = db::open(&dir.path().join("fixture.db")).unwrap();
    fresh.refresh(&conn).unwrap();
    assert!(fresh
        .render(0, 0)
        .contains("axe_completed_runs{owner=\"all\"} 1\n"));
    assert!(!fresh.render(0, 0).contains("axe_http_requests_total{"));
}

#[test]
fn real_http_metrics_auth_errors_cache_and_restart() {
    let dir = tempfile::tempdir().unwrap();
    let config = dir.path().join("config.toml");
    // `projects` is the deprecated name of `labels`.
    std::fs::write(
        &config,
        "[metrics]\nowners = [\"bot:ops\"]\nprojects = [\"orchid\"]\n",
    )
    .unwrap();
    let start = || Server::start_with(dir.path(), &config, Some(TOKEN), &[], &[]);
    let srv = start();
    let initial = scrape(&srv);
    assert!(initial.contains("axe_tasks{owner=\"all\",state=\"pending\"} 0\n"));
    assert!(initial.contains("axe_pending_oldest_age_seconds{owner=\"all\"} 0\n"));
    assert!(initial.contains("axe_label_tasks{label=\"orchid\",state=\"pending\"} 0\n"));
    assert_eq!(srv.get("/healthz")["ok"], true);
    for n in 0..20 {
        let e = srv
            .request(&format!("/private-{n}?token=do-not-leak"))
            .call()
            .unwrap_err();
        assert_eq!(e.into_response().unwrap().status(), 404);
    }
    let e = ureq::post(&format!("{}/api/tasks", srv.url))
        .send_json(serde_json::json!({"title":"private-title"}))
        .unwrap_err();
    assert_eq!(e.into_response().unwrap().status(), 401);
    srv.ok(&[
        "task",
        "add",
        "--project",
        "orchid",
        "--title",
        "private-title",
        "--state",
        "blocked",
        "--owner",
        "bot:ops",
    ]);
    let before = srv.get("/api/tasks/1/events");
    let deadline = Instant::now() + Duration::from_secs(20);
    let body = loop {
        let body = scrape(&srv);
        if body.contains("axe_label_tasks{label=\"orchid\",state=\"blocked\"} 1\n") {
            break body;
        }
        assert!(Instant::now() < deadline, "snapshot did not refresh");
        std::thread::sleep(Duration::from_millis(200));
    };
    assert!(body
        .contains("axe_http_requests_total{method=\"GET\",route=\"unknown\",status=\"404\"} 20\n"));
    assert!(body.contains(
        "axe_http_requests_total{method=\"POST\",route=\"/api/tasks\",status=\"401\"} 1\n"
    ));
    assert!(body.contains("axe_http_request_duration_seconds_bucket{method=\"GET\",route=\"unknown\",status=\"404\",le=\"+Inf\"} 20\n"));
    assert!(body.contains(
        "axe_http_request_duration_seconds_sum{method=\"GET\",route=\"unknown\",status=\"404\"} "
    ));
    for secret in [TOKEN, "private-title", "private-", "do-not-leak", "task_id"] {
        assert!(!body.contains(secret));
    }
    assert_eq!(before, srv.get("/api/tasks/1/events"));
    drop(srv);
    let srv = start();
    let body = scrape(&srv);
    assert!(!body.contains("route=\"unknown\""));
    assert!(body.contains("axe_label_tasks{label=\"orchid\",state=\"blocked\"} 1\n"));
    assert!(body.contains("axe_tasks{owner=\"bot:ops\",state=\"blocked\"} 1\n"));
}

#[test]
fn arbitrary_methods_and_paths_cannot_expand_labels() {
    let m = Metrics::default();
    for i in 0..1000 {
        let path = vec![format!("sensitive-{i}")];
        m.observe(
            &format!("METHOD{i}"),
            axe::metrics::route(&path),
            404,
            Instant::now(),
            0.0,
        );
    }
    let body = m.render(0, 0);
    assert!(body.contains(
        "axe_http_requests_total{method=\"OTHER\",route=\"unknown\",status=\"404\"} 1000\n"
    ));
    assert!(!body.contains("sensitive"));
    assert_eq!(
        body.lines()
            .filter(|l| l.starts_with("axe_http_requests_total{"))
            .count(),
        1
    );
    assert_eq!(
        axe::metrics::route(&["api".into(), "tasks".into(), "private-id".into()]),
        "/api/tasks/:id"
    );
}

#[test]
fn bot_routes_have_bounded_labels() {
    let r = |p: &[&str]| axe::metrics::route(&p.iter().map(|s| s.to_string()).collect::<Vec<_>>());
    assert_eq!(r(&["api", "bots"]), "/api/bots");
    assert_eq!(r(&["api", "bots", "ivy-cos"]), "/api/bots/:name");
    assert_eq!(
        r(&["api", "bots", "ivy-cos", "inbox"]),
        "/api/bots/:name/action"
    );
    assert_eq!(
        r(&["api", "bots", "ivy-cos", "activity"]),
        "/api/bots/:name/action"
    );
    assert_eq!(r(&["api", "bot-runs", "9", "log"]), "/api/bot-runs/:id/log");
    assert_eq!(
        r(&["api", "bot-runs", "9", "meta"]),
        "/api/bot-runs/:id/meta"
    );
    assert_eq!(r(&["api", "runs", "9", "meta"]), "/api/runs/:id/meta");
    assert_eq!(r(&["api", "store", "stats"]), "/api/store/stats");
}

/// Over the global connection cap (here 256) a connection gets a 503 with
/// `Retry-After` instead of being dropped, and `/metrics` counts it.
#[test]
fn over_the_connection_cap_answers_503_and_counts_it() {
    use std::io::{Read, Write};
    use std::net::TcpStream;
    let dir = tempfile::tempdir().unwrap();
    // The cap before `[server] max_connections` (default 4096).
    let config = dir.path().join("config.toml");
    std::fs::write(&config, "[server]\nmax_connections = 256\n").unwrap();
    let srv = Server::start_with(dir.path(), &config, Some(TOKEN), &[], &[]);
    let addr = srv.url.trim_start_matches("http://").to_string();
    let gauge = |body: &str, name: &str| -> u64 {
        body.lines()
            .find_map(|l| l.strip_prefix(&format!("{name} ")))
            .unwrap_or_else(|| panic!("{name} missing"))
            .parse()
            .unwrap()
    };
    assert_eq!(gauge(&scrape(&srv), "axe_connections_rejected_total"), 0);
    // Idle connections each hold a server thread (as SSE streams do).
    let mut held: Vec<TcpStream> = (0..256)
        .map(|_| TcpStream::connect(&addr).unwrap())
        .collect();
    // Until every held connection is accepted a probe may still get a slot
    // (a full listen backlog retries SYNs), so probe until one gets a 503.
    let deadline = Instant::now() + Duration::from_secs(20);
    let reply = loop {
        let mut probe = TcpStream::connect(&addr).unwrap();
        probe
            .set_read_timeout(Some(Duration::from_secs(10)))
            .unwrap();
        probe
            .write_all(b"GET /healthz HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n")
            .unwrap();
        let mut reply = String::new();
        probe.read_to_string(&mut reply).unwrap();
        if reply.starts_with("HTTP/1.1 503 ") {
            break reply;
        }
        assert!(Instant::now() < deadline, "never got a 503: {reply}");
        std::thread::sleep(Duration::from_millis(100));
    };
    assert!(reply.contains("\r\nRetry-After: 1\r\n"), "{reply}");
    // Free slots, then the scrape gets through and shows the rejection.
    // Slots free as the server sees the closes, so a scrape can still meet
    // the cap; each 503 it gets is one more counted rejection.
    held.truncate(200);
    let mut rejected = 1;
    let deadline = Instant::now() + Duration::from_secs(10);
    let body = loop {
        match ureq::get(&format!("{}/metrics", srv.url)).call() {
            Ok(r) => break r.into_string().unwrap(),
            Err(ureq::Error::Status(503, _)) => rejected += 1,
            Err(_) => {}
        }
        assert!(Instant::now() < deadline, "server never freed a slot");
        std::thread::sleep(Duration::from_millis(50));
    };
    assert_eq!(gauge(&body, "axe_connections_rejected_total"), rejected);
    assert!(gauge(&body, "axe_connections") >= 201);
    drop(held);
}

/// Routes that used to fall into `unknown` (task 3138) have their own
/// bounded labels; node operations are split from the other node calls.
#[test]
fn api_collections_and_node_calls_have_their_own_labels() {
    let r = |p: &[&str]| axe::metrics::route(&p.iter().map(|s| s.to_string()).collect::<Vec<_>>());
    assert_eq!(
        r(&["api", "dispatcher", "operation"]),
        "/api/dispatcher/operation"
    );
    assert_eq!(
        r(&["api", "dispatcher", "runtime-alert"]),
        "/api/dispatcher/action"
    );
    assert_eq!(
        r(&["api", "dispatcher", "services"]),
        "/api/dispatcher/services"
    );
    assert_eq!(r(&["api", "nodes"]), "/api/nodes");
    assert_eq!(r(&["api", "nodes", "n1", "drain"]), "/api/nodes/:name");
    assert_eq!(r(&["api", "stats", "cost"]), "/api/stats/cost");
    assert_eq!(r(&["api", "stats", "attention"]), "/api/stats/attention");
    assert_eq!(
        r(&["api", "bots", "b", "board", "items", "3"]),
        "/api/bots/:name/board"
    );
    assert_eq!(r(&["api", "bots", "b", "tg", "send"]), "/api/bots/:name/tg");
    assert_eq!(
        r(&["api", "bots", "b", "services", "s", "logs"]),
        "/api/bots/:name/services"
    );
    assert_eq!(
        r(&["api", "bots", "b", "schedules", "x"]),
        "/api/bots/:name/action"
    );
    assert_eq!(
        r(&["api", "runtimes", "claude-1", "login"]),
        "/api/runtimes"
    );
    assert_eq!(r(&["api", "asks", "a1", "rate"]), "/api/asks");
    assert_eq!(r(&["api", "nope"]), "unknown");
}

/// Node operations are labelled by op from a fixed list, never by what a
/// client sends, and `/metrics` carries the CPU, lock and thread families.
#[test]
fn node_operations_and_cpu_families_are_bounded() {
    let m = Metrics::default();
    m.observe_op("bot_ready", Instant::now(), 0.002);
    for i in 0..100 {
        m.observe_op(&format!("secret-op-{i}"), Instant::now(), 0.0);
    }
    m.db_lock(Duration::from_millis(5));
    m.observe("GET", "/api/tasks/:id", 200, Instant::now(), 0.0);
    let body = m.render(0, 0);
    assert!(
        body.contains("axe_dispatcher_operation_duration_seconds_count{op=\"bot_ready\"} 1\n"),
        "{body}"
    );
    assert!(
        body.contains("axe_dispatcher_operation_cpu_seconds_total{op=\"bot_ready\"} 0.002\n"),
        "{body}"
    );
    assert!(
        body.contains("axe_dispatcher_operation_duration_seconds_count{op=\"other\"} 100\n"),
        "{body}"
    );
    assert!(!body.contains("secret-op"));
    assert!(
        body.contains("axe_db_lock_acquisitions_total 1\n"),
        "{body}"
    );
    assert!(
        body.contains("axe_db_lock_wait_seconds_total 0.005\n"),
        "{body}"
    );
    assert!(body.contains("axe_http_request_cpu_seconds_total{method=\"GET\",route=\"/api/tasks/:id\",status=\"200\"} "), "{body}");
    if cfg!(target_os = "linux") {
        let threads = Metrics::render_threads();
        for name in ["main", "tg-board", "other"] {
            let line = format!("axe_thread_cpu_seconds_total{{thread=\"{name}\"}} ");
            assert!(threads.contains(&line), "{threads}");
        }
    }
}

/// Spins this thread for about `ms` milliseconds of its own CPU.
fn burn(ms: u64) {
    let until = axe::metrics::thread_cpu_seconds() + ms as f64 / 1000.0;
    let mut x = 0u64;
    while axe::metrics::thread_cpu_seconds() < until {
        x = std::hint::black_box(x.wrapping_mul(31).wrapping_add(7));
    }
}

fn request_cpu(body: &str) -> f64 {
    body.lines()
        .filter(|l| l.starts_with("axe_http_request_cpu_seconds_total{"))
        .map(|l| l.rsplit(' ').next().unwrap().parse::<f64>().unwrap())
        .sum()
}

/// Two requests served one after the other on one reused thread (as on
/// the async runtime's blocking pool) each record their own CPU, not the
/// thread's lifetime CPU (task 3297).
#[test]
fn request_cpu_is_each_requests_own_on_a_reused_thread() {
    if !cfg!(unix) {
        return;
    }
    let m = Metrics::default();
    std::thread::spawn(move || {
        burn(60); // the thread's earlier work: no request's
        let mut own = 0.0;
        for _ in 0..2 {
            let start = Instant::now();
            let ((), cpu) = axe::metrics::with_thread_cpu(|| burn(20));
            assert!((0.019..0.2).contains(&cpu), "{cpu}");
            own += cpu;
            m.observe("GET", "/api/tasks/:id", 200, start, cpu);
        }
        let recorded = request_cpu(&m.render(0, 0));
        assert!((recorded - own).abs() < 1e-9, "{recorded} vs {own}");
        // The thread's lifetime CPU, 100+ ms, appears in neither.
        assert!(recorded < 0.06 + 0.04 * 2.0, "{recorded}");
    })
    .join()
    .unwrap();
}

/// Over a small load loop against a real server, the summed request CPU
/// is at most the server process's CPU.
#[test]
fn summed_request_cpu_stays_within_process_cpu() {
    if !cfg!(target_os = "linux") {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    srv.ok(&[
        "task",
        "add",
        "--owner",
        common::OWNER,
        "--title",
        "load",
        "--state",
        "blocked",
    ]);
    for _ in 0..100 {
        srv.get("/api/tasks/1");
        srv.get("/api/tasks");
        srv.get("/healthz");
    }
    let body = scrape(&srv);
    let stat = std::fs::read_to_string(format!("/proc/{}/stat", srv.child.id())).unwrap();
    // Fields after the `(comm)`: utime and stime are the 12th and 13th.
    let fields: Vec<&str> = stat
        .rsplit(')')
        .next()
        .unwrap()
        .split_whitespace()
        .collect();
    let ticks: f64 = fields[11].parse::<f64>().unwrap() + fields[12].parse::<f64>().unwrap();
    // SAFETY: sysconf only reads a system constant.
    let hz = unsafe { libc::sysconf(libc::_SC_CLK_TCK) } as f64;
    let process = ticks / hz;
    let requests = request_cpu(&body);
    assert!(requests > 0.0, "{body}");
    // One tick of slack for the process clock's resolution.
    assert!(
        requests <= process + 1.0 / hz,
        "request CPU {requests} s > process CPU {process} s"
    );
}
