//! Integration tests for shared metadata-only SQLite substring search
//! (`GET /api/search`) and per-kind IAM hardening in `GET /api/refs`.
//!
//! Synthetic fixtures only — no internal hosts, URLs, or private data.

mod common;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axe::bot::NewBot;
use axe::db::{self, Actor, Db, Fields, NewTask};
use axe::messaging::{self as chat, Attachment, NewChat, Post};
use axe::search::{
    ensure_backfilled, query, rebuild_index, sync_docs, DocsSyncOutcome, FacetStatus, SearchKind,
    SearchRequest, DEFAULT_BATCH_SIZE,
};
use axe_core::messaging::NoopSink;
use serde_json::{json, Value};

const T0: i64 = 1_760_000_000;

fn actor() -> Actor {
    Actor::new("owner")
}

fn new_bot(name: &str) -> NewBot {
    NewBot {
        name: name.into(),
        agent: Some("claude".into()),
        identity: String::new(),
        conduct: String::new(),
        notes: String::new(),
        heartbeat: None,
        nudge_after: None,
        labels: vec![],
    }
}

#[test]
fn substring_cjk_nfkc_punctuation_multiword_and_caps() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("axe.db");
    let conn = db::open(&db_path).unwrap();
    let db = Db::with_writer(conn, &db_path, 2, -2000).unwrap();
    let docs = axe::doc::Store::open(&axe::config::Docs::default(), &db_path).unwrap();
    let blobs = axe::blob::Store::open(&axe::config::Blobs::default(), &db_path).unwrap();
    let a = actor();

    // Seed bots
    {
        let (mut c, _) = db.write();
        axe::bot::create(&mut c, &a, &new_bot("deploy-bot"), T0).unwrap();
        axe::bot::create(&mut c, &a, &new_bot("alpha-helper"), T0 + 1).unwrap();
    }

    // Seed tasks: English, CJK, fullwidth, literal punctuation, exact ID
    let mut task_ids = Vec::new();
    {
        let (mut c, _) = db.write();
        for title in [
            "Automated deployment pipeline",
            "系統設計文件 v2",
            "Fullwidth ＡＢＣ Report",
            "Quote \"foo*bar\" AND NOT literal",
            "Regular ﬁle naming cleanup",
        ] {
            let id = db::add_task_full(
                &mut c,
                &a,
                &NewTask {
                    title,
                    detail: "body text that must never be indexed: SECRET_BODY_TOKEN",
                    state: "pending",
                    agent: None,
                },
                &[],
                None,
                None,
                &Fields {
                    owner: Some("bot:deploy-bot".into()),
                    ..Default::default()
                },
            )
            .unwrap();
            task_ids.push(id);
        }
    }

    // Seed docs in docs.git
    docs.put(
        "guides/deployment-runbook.md",
        &axe::doc::Body::Doc(
            "---\ntitle: Production Deployment Guide\n---\nBody with SECRET_DOC_BODY\n".into(),
        ),
        None,
        "owner",
        "add guide",
    )
    .unwrap();
    docs.put(
        "specs/cjk-design.md",
        &axe::doc::Body::Doc("# 系統設計文件總覽\nBody text\n".into()),
        None,
        "owner",
        "add cjk doc",
    )
    .unwrap();
    let sync = sync_docs(&db, &docs, DEFAULT_BATCH_SIZE).unwrap();
    assert!(matches!(sync, DocsSyncOutcome::Full { indexed: 2 }));

    // Seed chat + blob attachment
    let chat_id: i64;
    let blob_sha: String;
    {
        let (meta, _) = blobs
            .put(&mut &b"hello world"[..], 11, "application/pdf")
            .unwrap();
        blob_sha = meta.sha256.clone();

        let (mut c, _) = db.write();
        let ch = chat::create(
            &mut c,
            &NoopSink,
            "owner",
            &NewChat {
                with: vec!["bot:deploy-bot".into()],
                title: None,
                bot_wake: None,
            },
            T0,
        )
        .unwrap();
        chat_id = ch.id;
        chat::post(
            &mut c,
            &NoopSink,
            "owner",
            chat_id,
            &Post {
                text: "see attached".into(),
                attachments: vec![Attachment {
                    sha256: blob_sha.clone(),
                    name: "quarterly-設計文件.pdf".into(),
                    mime: Some("application/pdf".into()),
                    size: Some(11),
                }],
                client: "headless_cli".into(),
                ..Post::default()
            },
            T0 * 1000 + 1,
        )
        .unwrap();
    }

    let (conn, _) = db.read();

    // 1. Metadata-only: body tokens must NEVER match.
    let body_res = query(
        &conn,
        None,
        &SearchRequest {
            q: "SECRET_BODY_TOKEN",
            ..Default::default()
        },
    )
    .unwrap();
    assert!(body_res.items.is_empty());

    let doc_body_res = query(
        &conn,
        None,
        &SearchRequest {
            q: "SECRET_DOC_BODY",
            ..Default::default()
        },
    )
    .unwrap();
    assert!(doc_body_res.items.is_empty());

    // 2. >= 3-char Latin trigram substring ("ploy" matches "deployment" & "deploy-bot")
    let ploy = query(
        &conn,
        None,
        &SearchRequest {
            q: "ploy",
            ..Default::default()
        },
    )
    .unwrap();
    let ploy_refs: Vec<&str> = ploy.items.iter().map(|i| i.ref_str.as_str()).collect();
    assert!(ploy_refs.contains(&"bot:deploy-bot"));
    assert!(ploy_refs.contains(&format!("task:{}", task_ids[0]).as_str()));
    assert!(ploy_refs.contains(&"doc:guides/deployment-runbook.md"));

    // 3. 2-char CJK true substring ("文件" within "設計文件" across task, doc, blob)
    let cjk2 = query(
        &conn,
        None,
        &SearchRequest {
            q: "文件",
            ..Default::default()
        },
    )
    .unwrap();
    let cjk2_refs: Vec<&str> = cjk2.items.iter().map(|i| i.ref_str.as_str()).collect();
    assert!(cjk2_refs.contains(&format!("task:{}", task_ids[1]).as_str()));
    assert!(cjk2_refs.contains(&"doc:specs/cjk-design.md"));
    assert!(cjk2_refs.contains(&format!("blob:{blob_sha}").as_str()));

    // 4. 2-char Latin true substring ("df" in "application/pdf" / ".pdf")
    let latin2 = query(
        &conn,
        None,
        &SearchRequest {
            q: "df",
            kinds: vec![SearchKind::Blob],
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(latin2.items.len(), 1);
    assert_eq!(latin2.items[0].id, blob_sha);

    // 5. Symmetric NFKC + casefold: fullwidth "ａｂｃ" / "ＰＬＯＹ" / ligature "file"
    let fw = query(
        &conn,
        None,
        &SearchRequest {
            q: "abc",
            kinds: vec![SearchKind::Task],
            ..Default::default()
        },
    )
    .unwrap();
    assert!(fw.items.iter().any(|i| i.id == task_ids[2].to_string()));

    let fw_q = query(
        &conn,
        None,
        &SearchRequest {
            q: "ＰＬＯＹ",
            kinds: vec![SearchKind::Task],
            ..Default::default()
        },
    )
    .unwrap();
    assert!(fw_q.items.iter().any(|i| i.id == task_ids[0].to_string()));

    let lig = query(
        &conn,
        None,
        &SearchRequest {
            q: "file",
            kinds: vec![SearchKind::Task],
            ..Default::default()
        },
    )
    .unwrap();
    assert!(lig.items.iter().any(|i| i.id == task_ids[4].to_string()));

    // 6. Literal punctuation & FTS5 operators do not error and match literally
    let punct = query(
        &conn,
        None,
        &SearchRequest {
            q: "\"foo*bar\" NOT",
            kinds: vec![SearchKind::Task],
            ..Default::default()
        },
    )
    .unwrap();
    assert!(punct.items.iter().any(|i| i.id == task_ids[3].to_string()));

    // 7. Mixed multi-word (>=3-char + 2-char token): "設計文件 v2"
    let multi = query(
        &conn,
        None,
        &SearchRequest {
            q: "設計文件 v2",
            kinds: vec![SearchKind::Task],
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(multi.items.len(), 1);
    assert_eq!(multi.items[0].id, task_ids[1].to_string());

    // 8. 1-char prefix + honest hint when 0 hits
    let one_hit = query(
        &conn,
        None,
        &SearchRequest {
            q: "a",
            kinds: vec![SearchKind::Bot],
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(one_hit.items.len(), 1);
    assert_eq!(one_hit.items[0].id, "alpha-helper");

    let one_miss = query(
        &conn,
        None,
        &SearchRequest {
            q: "z",
            kinds: vec![SearchKind::Bot],
            ..Default::default()
        },
    )
    .unwrap();
    assert!(one_miss.items.is_empty());
    assert_eq!(
        one_miss.facets["bot"].hint.as_deref(),
        Some("Keep typing for substring matches")
    );

    // 9. Exact ID boost
    let exact = query(
        &conn,
        None,
        &SearchRequest {
            q: &task_ids[0].to_string(),
            kinds: vec![SearchKind::Task],
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(exact.items[0].id, task_ids[0].to_string());

    // 10. 0-char recents with contextual scope=chat:<id> boost
    let recents = query(
        &conn,
        None,
        &SearchRequest {
            q: "",
            scope_chat_id: Some(chat_id),
            scope_chat_bot: Some("bot:deploy-bot"),
            ..Default::default()
        },
    )
    .unwrap();
    assert!(!recents.items.is_empty());
    assert_eq!(
        recents
            .items
            .iter()
            .find(|i| i.kind == SearchKind::Bot)
            .unwrap()
            .id,
        "deploy-bot"
    );

    // 11. Time budget expiration surfaces `truncated`, never false empty `ok`
    let trunc = query(
        &conn,
        None,
        &SearchRequest {
            q: "文件",
            time_budget: Duration::ZERO,
            ..Default::default()
        },
    )
    .unwrap();
    assert!(trunc
        .facets
        .values()
        .any(|f| f.status == FacetStatus::Truncated));

    // 12. Cancellation aborts cleanly
    let cancel = Arc::new(AtomicBool::new(true));
    let cancelled = query(
        &conn,
        None,
        &SearchRequest {
            q: "ploy",
            cancel: Some(cancel),
            ..Default::default()
        },
    );
    assert!(cancelled.is_err());
}

#[test]
fn lifecycle_sync_docs_incremental_and_interrupted_rebuild() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("axe.db");
    let conn = db::open(&db_path).unwrap();
    let db = Db::with_writer(conn, &db_path, 2, -2000).unwrap();
    let docs = axe::doc::Store::open(&axe::config::Docs::default(), &db_path).unwrap();
    let blobs = axe::blob::Store::open(&axe::config::Blobs::default(), &db_path).unwrap();
    let a = actor();

    // Create, rename, archive bot
    {
        let (mut c, _) = db.write();
        axe::bot::create(&mut c, &a, &new_bot("old-bot"), T0).unwrap();
        axe::bot::rename(
            &mut c,
            &a,
            "old-bot",
            "new-bot",
            "rename test",
            Some("msg #1"),
        )
        .unwrap();
        axe::bot_archive::archive(&mut c, &a, "new-bot", None, None).unwrap();
    }
    {
        let (conn, _) = db.read();
        let old = query(
            &conn,
            None,
            &SearchRequest {
                q: "old-bot",
                kinds: vec![SearchKind::Bot],
                ..Default::default()
            },
        )
        .unwrap();
        assert!(old.items.is_empty(), "renamed bot old name must be removed");
        let new = query(
            &conn,
            None,
            &SearchRequest {
                q: "new-bot",
                kinds: vec![SearchKind::Bot],
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(new.items.len(), 1);
        assert!(new.items[0].archived);
    }

    // Docs incremental sync: add, update, delete
    docs.put(
        "notes/alpha.md",
        &axe::doc::Body::Doc("# Alpha Initial\n".into()),
        None,
        "owner",
        "add alpha",
    )
    .unwrap();
    assert!(matches!(
        sync_docs(&db, &docs, 10).unwrap(),
        DocsSyncOutcome::Full { indexed: 1 }
    ));
    assert_eq!(
        sync_docs(&db, &docs, 10).unwrap(),
        DocsSyncOutcome::UpToDate
    );

    docs.put(
        "notes/alpha.md",
        &axe::doc::Body::Doc("# Alpha Updated\n".into()),
        None,
        "owner",
        "update alpha",
    )
    .unwrap();
    docs.put(
        "notes/beta.md",
        &axe::doc::Body::Doc("# Beta Note\n".into()),
        None,
        "owner",
        "add beta",
    )
    .unwrap();
    assert!(matches!(
        sync_docs(&db, &docs, 10).unwrap(),
        DocsSyncOutcome::Incremental {
            updated: 2,
            deleted: 0
        }
    ));

    docs.remove("notes/beta.md", false, "owner").unwrap();
    assert!(matches!(
        sync_docs(&db, &docs, 10).unwrap(),
        DocsSyncOutcome::Incremental {
            updated: 0,
            deleted: 1
        }
    ));
    {
        let (conn, _) = db.read();
        let res = query(
            &conn,
            None,
            &SearchRequest {
                q: "Beta Note",
                kinds: vec![SearchKind::Doc],
                ..Default::default()
            },
        )
        .unwrap();
        assert!(res.items.is_empty(), "deleted doc must be removed");
    }

    // Simulate interrupted rebuild: clear search_resources and set backfill_state=in_progress
    {
        let (conn, _) = db.write();
        conn.execute("DELETE FROM search_resources", []).unwrap();
        conn.execute(
            "INSERT INTO search_index_meta (key, value) VALUES ('backfill_state', 'in_progress')
             ON CONFLICT(key) DO UPDATE SET value = 'in_progress'",
            [],
        )
        .unwrap();
    }
    let resumed = ensure_backfilled(&db, Some(&docs), Some(&blobs), 10).unwrap();
    assert!(resumed.is_some());
    let stats = resumed.unwrap();
    assert_eq!(stats.bots, 1);
    assert_eq!(stats.docs, 1);

    // Second call is a no-op once complete
    assert!(ensure_backfilled(&db, Some(&docs), Some(&blobs), 10)
        .unwrap()
        .is_none());
}

#[test]
fn pagination_is_deterministic_and_respects_caps() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("axe.db");
    let conn = db::open(&db_path).unwrap();
    let db = Db::with_writer(conn, &db_path, 2, -2000).unwrap();
    let a = actor();

    {
        let (mut c, _) = db.write();
        axe::bot::create(&mut c, &a, &new_bot("pag-bot"), T0).unwrap();
        for i in 1..=30 {
            db::add_task_full(
                &mut c,
                &a,
                &NewTask {
                    title: &format!("Pagination widget item {i:02}"),
                    detail: "",
                    state: "pending",
                    agent: None,
                },
                &[],
                None,
                None,
                &Fields {
                    owner: Some("bot:pag-bot".into()),
                    ..Default::default()
                },
            )
            .unwrap();
        }
    }

    let (conn, _) = db.read();
    // Single-kind limit capped at 25
    let p1 = query(
        &conn,
        None,
        &SearchRequest {
            q: "widget",
            kinds: vec![SearchKind::Task],
            limit: Some(100),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(p1.items.len(), 25);
    assert!(p1.facets["task"].has_more);
    assert!(p1.next_cursor.is_some());

    // Page 2 gets the remaining 5 with zero overlap
    let p2 = query(
        &conn,
        None,
        &SearchRequest {
            q: "widget",
            kinds: vec![SearchKind::Task],
            limit: Some(25),
            cursor: p1.next_cursor.as_deref(),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(p2.items.len(), 5);
    assert!(!p2.facets["task"].has_more);
    let ids1: std::collections::HashSet<&str> = p1.items.iter().map(|i| i.id.as_str()).collect();
    for item in &p2.items {
        assert!(!ids1.contains(item.id.as_str()));
    }
}

#[test]
fn iam_enforced_in_search_and_refs_including_role_override_and_revocation() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("axe.db");
    let conn = db::open(&db_path).unwrap();
    let db = Db::with_writer(conn, &db_path, 2, -2000).unwrap();
    let docs = axe::doc::Store::open(&axe::config::Docs::default(), &db_path).unwrap();
    let blobs = axe::blob::Store::open(&axe::config::Blobs::default(), &db_path).unwrap();
    let a = actor();

    let task_id: i64;
    {
        let (mut c, _) = db.write();
        axe::bot::create(&mut c, &a, &new_bot("sec-bot"), T0).unwrap();
        task_id = db::add_task_full(
            &mut c,
            &a,
            &NewTask {
                title: "Confidential rotation plan",
                detail: "",
                state: "pending",
                agent: None,
            },
            &[],
            None,
            None,
            &Fields {
                owner: Some("bot:sec-bot".into()),
                ..Default::default()
            },
        )
        .unwrap();
    }

    let (conn, _) = db.read();
    // Stats reader has `meta.read` + `stats.read`, NOT `task.rw`/`doc.rw`/`blob.rw`/`bot.read`.
    let stats_ctx = axe::iam::Ctx {
        principal: "owner".into(),
        role_override: Some(axe::iam::ROLE_STATS.into()),
        task: None,
    };

    let denied_search = query(
        &conn,
        Some(&stats_ctx),
        &SearchRequest {
            q: "rotation",
            ..Default::default()
        },
    )
    .unwrap();
    assert!(denied_search.items.is_empty());
    for k in ["bot", "task", "doc", "blob"] {
        assert_eq!(denied_search.facets[k].status, FacetStatus::Denied);
    }

    // `refs::resolve` with the same narrowed role_override must NOT leak task title!
    let src = axe::refs::Sources {
        conn: &conn,
        docs: Some(&docs),
        blobs: Some(&blobs),
        links: axe_core::hosts::Links::default(),
        who: "owner",
        iam: Some(&stats_ctx),
        now: 1000,
    };
    let resolved =
        axe::refs::resolve(&src, &[format!("task:{task_id}"), "bot:sec-bot".into()]).unwrap();
    for entry in &resolved {
        assert_eq!(entry["found"], json!(false));
        assert_eq!(entry["error"], json!("unavailable"));
        assert!(entry.get("title").is_none());
    }

    // Owner without role_override sees both
    let owner_ctx = axe::iam::Ctx {
        principal: "owner".into(),
        role_override: None,
        task: None,
    };
    let ok_search = query(
        &conn,
        Some(&owner_ctx),
        &SearchRequest {
            q: "rotation",
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(ok_search.items.len(), 1);
    assert_eq!(ok_search.items[0].id, task_id.to_string());
}

#[test]
fn http_api_search_end_to_end() {
    let dir = tempfile::tempdir().unwrap();
    let srv = common::Server::start(dir.path());
    common::seed_bot(&srv.db, "search-e2e-bot");
    let token = std::fs::read_to_string(&srv.token_file)
        .unwrap()
        .trim()
        .to_string();
    // Create a task via API, then query GET /api/search
    let task_resp: Value = ureq::post(&format!("{}/api/tasks", srv.url))
        .set("Authorization", &format!("Bearer {token}"))
        .send_json(json!({
            "title": "Build 設計文件 search endpoint",
            "owner": "bot:search-e2e-bot"
        }))
        .unwrap()
        .into_json()
        .unwrap();
    let tid = task_resp["id"].as_i64().unwrap();
    let tid_s = tid.to_string();

    let res: Value = srv.get("/api/search?q=%E6%96%87%E4%BB%B6&kinds=task");
    let items = res["items"].as_array().unwrap();
    assert!(
        items
            .iter()
            .any(|i| i["id"].as_str() == Some(tid_s.as_str())),
        "expected task {tid} in 2-char CJK search result: {res}"
    );
    assert_eq!(res["facets"]["task"]["status"], "ok");

    // Invalid kind returns 400
    let st = match srv.request("/api/search?kinds=invalid").call() {
        Ok(r) => r.status(),
        Err(ureq::Error::Status(s, _)) => s,
        Err(e) => panic!("{e}"),
    };
    assert_eq!(st, 400);
}

/// Synthetic 11k and 100k scale benchmark (latency, backfill time, RSS delta,
/// and concurrent chat write responsiveness). Run explicitly via:
/// `scripts/cargo_shared.sh test --locked --release --test search bench_synthetic_11k_and_100k -- --ignored --nocapture`
#[test]
#[ignore]
fn bench_synthetic_11k_and_100k() {
    fn rss_kib() -> Option<u64> {
        let status = std::fs::read_to_string("/proc/self/status").ok()?;
        for line in status.lines() {
            if let Some(rest) = line.strip_prefix("VmRSS:") {
                return rest.split_whitespace().next()?.parse().ok();
            }
        }
        None
    }

    for &n in &[11_000usize, 100_000usize] {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("bench.db");
        let conn = db::open(&db_path).unwrap();
        let db = Db::with_writer(conn, &db_path, 4, -2000).unwrap();
        let rss_before = rss_kib().unwrap_or(0);

        // Bulk-populate synthetic tasks directly into `tasks` to benchmark backfill
        let t_seed = Instant::now();
        {
            let (mut c, _) = db.write();
            let tx = c
                .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
                .unwrap();
            let mut stmt = tx
                .prepare(
                    "INSERT INTO tasks (title, detail, state, created_at, updated_at, owner)
                     VALUES (?1, '', 'pending', ?2, ?2, 'bot:bench')",
                )
                .unwrap();
            for i in 0..n {
                let title = if i % 10 == 0 {
                    format!("系統設計文件 模組 {i} deployment pipeline")
                } else if i % 7 == 0 {
                    format!("Quarterly invoice attachment {i} pdf")
                } else {
                    format!("Synthetic service task {i} monitoring alert")
                };
                let ts = format!("2026-12-18T00:{:02}:{:02}Z", (i / 60) % 60, i % 60);
                stmt.execute(rusqlite::params![title, ts]).unwrap();
            }
            drop(stmt);
            tx.commit().unwrap();
        }
        let seed_ms = t_seed.elapsed().as_millis();

        // Measure batched backfill wall time
        let t_backfill = Instant::now();
        let stats = rebuild_index(&db, None, None, DEFAULT_BATCH_SIZE).unwrap();
        let backfill_ms = t_backfill.elapsed().as_millis();
        let db_bytes = std::fs::metadata(&db_path).map(|m| m.len()).unwrap_or(0);
        let rss_after_bf = rss_kib().unwrap_or(0);

        // Measure search latencies across query types
        let (conn, _) = db.read();
        let cases = [
            ("0-char recents", ""),
            ("1-char prefix", "s"),
            ("2-char Latin", "df"),
            ("2-char CJK", "文件"),
            ("3+ trigram", "ploy"),
            ("common trigram", "syn"),
            ("multi-word CJK", "設計文件 模組"),
        ];
        println!(
            "\n=== BENCH N={n} (seed={seed_ms}ms, backfill={backfill_ms}ms, indexed_tasks={}, db={:.2} MiB, rss_delta={} KiB) ===",
            stats.tasks,
            db_bytes as f64 / (1024.0 * 1024.0),
            rss_after_bf.saturating_sub(rss_before)
        );
        for (label, q) in cases {
            let mut times = Vec::with_capacity(20);
            let mut last_status = FacetStatus::Ok;
            let mut last_count = 0usize;
            for _ in 0..20 {
                let t0 = Instant::now();
                let resp = query(
                    &conn,
                    None,
                    &SearchRequest {
                        q,
                        kinds: vec![SearchKind::Task],
                        ..Default::default()
                    },
                )
                .unwrap();
                times.push(t0.elapsed().as_micros());
                last_status = resp.facets["task"].status;
                last_count = resp.items.len();
            }
            times.sort_unstable();
            let p50 = times[times.len() / 2];
            let p95 = times[(times.len() * 95) / 100];
            println!(
                "  {label:16} -> p50={:.2}ms p95={:.2}ms items={last_count} status={last_status:?}",
                p50 as f64 / 1000.0,
                p95 as f64 / 1000.0
            );
        }
        drop(conn);

        // Concurrent write + read responsiveness check
        let db_arc = Arc::new(db);
        let stop_flag = Arc::new(AtomicBool::new(false));
        let db_w = Arc::clone(&db_arc);
        let stop_w = Arc::clone(&stop_flag);
        let writer = std::thread::spawn(move || {
            let a = actor();
            let mut write_us = Vec::new();
            for i in 0..50 {
                if stop_w.load(Ordering::Relaxed) {
                    break;
                }
                let t0 = Instant::now();
                let (mut c, _) = db_w.write();
                let _ = db::add_task_full(
                    &mut c,
                    &a,
                    &NewTask {
                        title: &format!("Concurrent write task {i}"),
                        detail: "",
                        state: "pending",
                        agent: None,
                    },
                    &[],
                    None,
                    None,
                    &Fields {
                        owner: Some("bot:bench".into()),
                        ..Default::default()
                    },
                );
                write_us.push(t0.elapsed().as_micros());
            }
            write_us
        });
        let mut read_us = Vec::new();
        for _ in 0..50 {
            let t0 = Instant::now();
            let (c, _) = db_arc.read();
            let _ = query(
                &c,
                None,
                &SearchRequest {
                    q: "ploy",
                    kinds: vec![SearchKind::Task],
                    ..Default::default()
                },
            );
            read_us.push(t0.elapsed().as_micros());
        }
        stop_flag.store(true, Ordering::Relaxed);
        let mut write_us = writer.join().unwrap();
        read_us.sort_unstable();
        write_us.sort_unstable();
        let rp95 = read_us[(read_us.len() * 95) / 100];
        let wp95 = write_us
            .get((write_us.len() * 95) / 100)
            .copied()
            .unwrap_or(0);
        println!(
            "  concurrent(50w/50r) -> read_p95={:.2}ms write_p95={:.2}ms",
            rp95 as f64 / 1000.0,
            wp95 as f64 / 1000.0
        );
    }
}
