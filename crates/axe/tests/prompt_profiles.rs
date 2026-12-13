//! What a bot's prompt says per deployment profile (feature flags PR 4): the
//! server's facts on `register` (`portal_url`, `tunnels`), the bot's
//! Telegram channel on its claim, and the prompt text gated on them.
mod common;

use axe::bot::{self, Bot, Facts, ServerInfo};
use axe::db::{self, Actor};
use axe::remote;
use common::{Server, TOKEN};
use serde_json::{json, Value};

fn bot_with_retro(on: bool) -> Bot {
    let mut b: Bot = serde_json::from_value(json!({
        "id":1,"name":"p","project":"proj","agent":"claude",
        "identity":"I.\n","conduct":"C.\n",
        "notes":"","heartbeat_seconds":0,"nudge_after_seconds":600,"state":"active",
        "session_agent":null,"session_id":null,"resume_count":0,"failures":0,
        "created_at":"x","updated_at":"x"}))
    .unwrap();
    b.retro = Some(axe::ask::RetroConfig {
        on,
        ..Default::default()
    });
    b
}

fn server(portal: Option<&str>, tunnels: bool) -> ServerInfo {
    // As the node reads it from a `register` reply.
    ServerInfo::from_register(&json!({
        "generation":"g",
        "server":{"portal_url":portal,"tunnels":tunnels}
    }))
}

struct Profile {
    name: &'static str,
    server: ServerInfo,
    telegram: bool,
    retro_on: bool,
    portal_line: &'static str,
}

fn profiles() -> Vec<Profile> {
    let hlab = || server(Some("http://axe.hlab"), true);
    let mono = || server(Some("http://localhost:8790"), true);
    let cloud = |t| server(Some("https://u1.axe-os.app"), t);
    vec![
        Profile {
            name: "(a) hlab",
            server: hlab(),
            telegram: true,
            retro_on: true,
            portal_line: "Portal links: on (http://axe.hlab)",
        },
        Profile {
            name: "(a) hlab, retro off",
            server: hlab(),
            telegram: true,
            retro_on: false,
            portal_line: "Portal links: on (http://axe.hlab)",
        },
        Profile {
            name: "(b) Telegram-only pilot VM",
            server: server(None, false),
            telegram: true,
            retro_on: true,
            portal_line:
                "Portal links: off (no domain); send files with `axe bot tg send-file PATH`",
        },
        Profile {
            name: "(c) axe mono, paired",
            server: mono(),
            telegram: true,
            retro_on: true,
            portal_line: "Portal links: on (http://localhost:8790)",
        },
        Profile {
            name: "(c) axe mono, unpaired",
            server: mono(),
            telegram: false,
            retro_on: true,
            portal_line: "Portal links: on (http://localhost:8790)",
        },
        Profile {
            name: "(d) cloud, tunnels on",
            server: cloud(true),
            telegram: true,
            retro_on: true,
            portal_line: "Portal links: on (https://u1.axe-os.app)",
        },
        Profile {
            name: "(d) cloud, tunnels off",
            server: cloud(false),
            telegram: true,
            retro_on: true,
            portal_line: "Portal links: on (https://u1.axe-os.app)",
        },
    ]
}

/// Whether `system` holds `axe blob add ... --link` on one line.
fn blob_link(system: &str) -> bool {
    system
        .lines()
        .any(|l| l.contains("axe blob add") && l.contains("--link"))
}

#[test]
fn each_profile_mentions_exactly_the_features_it_has() {
    for p in profiles() {
        let b = bot_with_retro(p.retro_on);
        let facts = Facts::new(&p.server, &b, p.telegram);
        let system = bot::system_prompt(&b, &facts, &[]);
        let name = p.name;
        let control = p.server.control_plane;
        let retro = p.telegram && p.retro_on;
        // Portal links live in the Telegram section: a bot shares them with
        // the owner there.
        let links = control && p.telegram;
        let checks: [(&str, bool, bool); 8] = [
            ("/d/", system.contains("/d/"), links),
            ("login-link", system.contains("login-link"), links),
            ("blob … --link", blob_link(&system), links),
            (
                "a tab on your bot page",
                system.contains("tab on your bot page"),
                links,
            ),
            (
                "axe tunnel",
                system.contains("axe tunnel"),
                p.server.tunnels,
            ),
            ("axe bot tg", system.contains("axe bot tg"), p.telegram),
            ("/runtimes", system.contains("/runtimes"), p.telegram),
            ("Retro feedback", system.contains("Retro feedback"), retro),
        ];
        for (phrase, present, want) in checks {
            assert_eq!(present, want, "{name}: {phrase}\n{system}");
        }
        assert_eq!(
            system.contains("## Talking to the owner (Telegram)\n"),
            p.telegram,
            "{name}"
        );
        assert!(
            system.contains(&format!("\n## Environment\n- {}\n", p.portal_line)),
            "{name}\n{system}"
        );
        // The no-portal hint only when there is no portal.
        assert_eq!(
            system.contains("This server has no portal"),
            p.telegram && !control,
            "{name}"
        );
        // Every gate marker and comment is gone; the always-on sections stay.
        assert!(!system.contains("<!--"), "{name}\n{system}");
        for always in [
            "## Runs and wakes\n",
            "## Services\n",
            "## Memory\n",
            "## Goals\n",
            "## Authority\n",
            "## Routing (free text)\n",
            "## Owner secrets\n",
            "Routing is security config: only the owner changes runtimes",
        ] {
            assert!(system.contains(always), "{name}: {always}");
        }
    }
}

#[test]
fn the_protocol_with_every_fact_on_is_the_source_without_its_markers() {
    let all = bot::protocol(&Facts::all_on());
    let stripped: String = bot::PROTOCOL
        .lines()
        .filter(|l| !l.trim_start().starts_with("<!--"))
        .map(|l| format!("{l}\n"))
        .collect();
    // The leading comment spans several lines; drop the rest of it.
    let stripped = stripped.replace(
        "nest) are kept only when every named fact holds for the bot (`!FACT`: when\n\
         it does not; `bot::protocol`): `control_plane` (the server has a portal domain),\n\
         `telegram` (the bot has an active Telegram channel), `tg_here` (it has, and\n\
         the run answers on Telegram rather than in an `axe_chat` chat), `retro`\n\
         (retro on and Telegram), `tunnels`, `voice_fix` (the node runs\n\
         `[experimental] voice_fix`) and `axe_chat` (the server runs `[experimental]\n\
         axe_chat`). The `axe_chat` block is synthesized per run\n\
         after this file (`bot::messaging_section`). -->\n",
        "",
    );
    // `axe_chat` is off on a server that does not say (`ServerInfo`'s
    // default): its line is the one the `!axe_chat` line replaces.
    let stripped = stripped.replace(
        "  bot in chat (`axe chat send <bot> '<request>'`); it decides\n",
        "",
    );
    // Only the `!control_plane` block differs: it is off when the portal is on.
    let (before, rest) = stripped.split_once("- This server has no portal").unwrap();
    let after = rest.split_once("paste a short doc as text.\n").unwrap().1;
    assert_eq!(all, format!("{before}{after}"));
}

#[test]
fn a_register_reply_without_server_keeps_every_feature_on() {
    // An older server: no `server` object.
    let old = ServerInfo::from_register(&json!({"generation":"g"}));
    assert_eq!(old, ServerInfo::default());
    assert!(old.control_plane && old.tunnels && old.portal_url.is_none());
    assert_eq!(old.portal_line(true), "Portal links: on");
    let b = bot_with_retro(true);
    let system = bot::system_prompt(&b, &Facts::new(&old, &b, true), &[]);
    // Voice correction is the node's, not the server's: off unless it says so.
    let all = Facts {
        voice_fix: false,
        ..Facts::all_on()
    };
    assert_eq!(system, bot::system_prompt(&b, &all, &[]));
    assert!(system.contains("/d/") && system.contains("axe tunnel"));

    // A current server with no domain: both off.
    let off = server(None, false);
    assert!(!off.control_plane && !off.tunnels);
    assert_eq!(off.portal_line(false), "Portal links: off (no domain)");
}

#[test]
fn a_claim_without_telegram_from_an_older_server_assumes_telegram() {
    let dir = tempfile::tempdir().unwrap();
    let mut conn = db::open(&dir.path().join("t.db")).unwrap();
    let human = Actor::new("human");
    bot::create(
        &mut conn,
        &human,
        &bot::NewBot {
            name: "p".into(),
            agent: Some("fake".into()),
            identity: "I".into(),
            conduct: "C".into(),
            notes: String::new(),
            heartbeat: None,
            nudge_after: None,
            labels: vec!["a".into()],
        },
        remote::epoch(),
    )
    .unwrap();
    let claim = |conn: &mut rusqlite::Connection, now: i64| {
        bot::add_wake(conn, &human, "p", now, "ping", None, now).unwrap();
        let tx = conn.transaction().unwrap();
        let c = bot::claim(&tx, "p", None, &format!("c{now}"), "d", "g", now)
            .unwrap()
            .unwrap();
        tx.commit().unwrap();
        bot::finish(conn, c.run, Some(0), "exit", Some("s"), None, now).unwrap();
        c
    };
    let now = remote::epoch();
    let c = claim(&mut conn, now);
    assert!(!c.telegram, "no channel");

    // A pairing channel is not Telegram yet; an active one is.
    let bot_id: i64 = conn
        .query_row("SELECT id FROM bots WHERE name='p'", [], |r| r.get(0))
        .unwrap();
    let ch = axe::channels::insert(
        &conn,
        &axe::channels::NewChannel {
            bot_id,
            kind: axe::channels::TELEGRAM,
            external_id: None,
            username: None,
            state: axe::channels::PAIRING,
            ops: false,
            options: Default::default(),
            last_error: None,
        },
    )
    .unwrap();
    assert!(!claim(&mut conn, now + 100).telegram);
    axe::channels::set_state(&conn, ch, axe::channels::ACTIVE, None).unwrap();
    let c = claim(&mut conn, now + 200);
    assert!(c.telegram);
    assert!(bot::render_prompt(&c, false).contains("`axe bot tg log --limit 20`"));

    // The claim as an older server sent it: no `telegram`.
    let mut v = serde_json::to_value(&c).unwrap();
    v.as_object_mut().unwrap().remove("telegram");
    let old: bot::Claimed = serde_json::from_value(v).unwrap();
    assert!(old.telegram);
}

fn register(srv: &Server) -> Value {
    ureq::post(&format!("{}/api/dispatcher/register", srv.url))
        .set("Authorization", &format!("Bearer {TOKEN}"))
        .send_json(json!({"id":"n1","generation":""}))
        .unwrap()
        .into_json()
        .unwrap()
}

#[test]
fn register_reports_the_portal_and_tunnels() {
    let dir = tempfile::tempdir().unwrap();
    let config = dir.path().join("config.toml");
    std::fs::write(&config, "[server]\ndomain = \"axe.test\"\n").unwrap();
    let srv = Server::start_with(dir.path(), &config, Some(TOKEN), &[], &[]);
    let reply = register(&srv);
    assert_eq!(
        reply["server"],
        json!({
            "axe_chat": false,
            "portal_url": "http://axe.test",
            "tunnels": true,
            "build": axe::version::build(),
            "protocol": axe::version::PROTOCOL,
            "min_protocol": axe::version::MIN_PROTOCOL,
            "relay_ids": true,
        }),
        "{reply}"
    );
    let info = ServerInfo::from_register(&reply);
    assert!(info.control_plane && info.tunnels);
    assert_eq!(info.build, Some(axe::version::build()));
    assert_eq!(info.protocol, axe::version::PROTOCOL);
    drop(srv);

    // No domain: control plane and tunnels off.
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let reply = register(&srv);
    assert_eq!(
        reply["server"],
        json!({
            "axe_chat": false,
            "portal_url": null,
            "tunnels": false,
            "build": axe::version::build(),
            "protocol": axe::version::PROTOCOL,
            "min_protocol": axe::version::MIN_PROTOCOL,
            "relay_ids": true,
        }),
        "{reply}"
    );
    assert!(!ServerInfo::from_register(&reply).control_plane);
}

/// The voice glossary section (task 3332) is in the protocol only on a node
/// with `[experimental] voice_fix`; off, the prompt is what it was.
#[test]
fn the_voice_glossary_section_is_only_there_with_voice_fix() {
    let b = bot_with_retro(true);
    for p in profiles() {
        let facts = Facts::new(&p.server, &b, p.telegram);
        let off = bot::system_prompt(&b, &facts, &[]);
        let on = bot::system_prompt(&b, &facts.clone().with_voice_fix(true), &[]);
        assert!(!off.contains("## Voice glossary") && !off.contains("axe bot glossary"));
        assert!(on.contains("## Voice glossary\n"), "{}\n{on}", p.name);
        assert!(on.contains("`axe bot glossary add 'TERM'`"), "{on}");
        // Only that section differs.
        let section = on
            .split_once("## Voice glossary\n")
            .and_then(|(_, r)| r.split_once("\n\n## "))
            .unwrap()
            .0;
        assert_eq!(
            on.replace(&format!("## Voice glossary\n{section}\n\n"), ""),
            off
        );
        assert!(section.lines().count() <= 6, "{section}");
    }
}
