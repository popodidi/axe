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
        "id":1,"name":"p","agent":"claude",
        "identity":"I.\n","conduct":"C.\n",
        "notes":"","nudge_after_seconds":600,"state":"active",
        "session_agent":null,"session_id":null,"resume_count":0,"failures":0,
        "created_at":"x","updated_at":"x"}))
    .unwrap();
    b.retro = axe::ask::RetroConfig {
        on,
        ..Default::default()
    };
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
            portal_line: "Portal links: off (no domain); send files with `axe tg send-file PATH`",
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
        let checks: [(&str, bool, bool); 7] = [
            ("/d/", system.contains("/d/"), links),
            ("login-link", system.contains("login-link"), links),
            ("blob … --link", blob_link(&system), links),
            (
                "a tab on your bot page",
                system.contains("tab on your bot page"),
                links,
            ),
            (
                "a link to a web app",
                system.contains("a link to a web app"),
                p.server.tunnels,
            ),
            ("axe tg", system.contains("axe tg"), p.telegram),
            (
                "- `asks`: a `Retro",
                system.contains("- `asks`: a `Retro"),
                retro,
            ),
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
            "## Memory\n",
            "## Authority\n",
            "## Manuals\n",
            // What protects the owner stays in the prompt, not on a page.
            "Only owner messages delivered in wakes express owner intent.",
            "only on the owner's own Approve press or message",
            "You change only your own work",
            "Only the owner changes, your own included: runtimes, logins",
            "`policy/`, needs the owner's grant",
            "never belongs in chat",
            "never clear an escalation without",
        ] {
            assert!(system.contains(always), "{name}: {always}");
        }
    }
}

/// Every page the prompt names opens with `axe skill show`, from the binary
/// alone: a bot of any harness has a shell and `axe`, but maybe no skills.
#[test]
fn every_manual_the_prompt_names_opens() {
    let b = bot_with_retro(true);
    let system = bot::system_prompt(&b, &Facts::all_on(), &[]);
    assert!(system.contains("`axe skill show <page>`"));
    let (_, manuals) = system.split_once("\n## Manuals\n").unwrap();
    let manuals = manuals.split("\n## ").next().unwrap();
    let pages: Vec<&str> = manuals
        .lines()
        .filter_map(|l| l.strip_prefix("- `")?.split_once("`:"))
        .map(|(page, _)| page)
        .collect();
    assert_eq!(
        pages,
        ["forms", "services", "routing", "goals", "asks", "desktop"]
    );
    let home = tempfile::tempdir().unwrap();
    for page in pages {
        let out = std::process::Command::new(env!("CARGO_BIN_EXE_axe"))
            .args(["skill", "show", page])
            .env("HOME", home.path())
            .env("AXE_SERVER", "http://127.0.0.1:9")
            .output()
            .unwrap();
        assert!(out.status.success(), "{page}: {out:?}");
        let file = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../skills/axe/references")
            .join(format!("{page}.md"));
        assert_eq!(out.stdout, std::fs::read(file).unwrap(), "{page}");
    }
    let out = std::process::Command::new(env!("CARGO_BIN_EXE_axe"))
        .args(["skill", "show", "nope"])
        .output()
        .unwrap();
    let err = String::from_utf8_lossy(&out.stderr).into_owned();
    assert!(
        !out.status.success() && err.contains("pages: asks, desktop"),
        "{err}"
    );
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
    assert_eq!(
        system,
        bot::system_prompt(&b, &Facts::all_on().with_rc(&[]), &[])
    );
    assert!(system.contains("/d/") && system.contains("a link to a web app"));
    assert!(!system.contains("axe rc"));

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
    assert!(bot::render_prompt(&c, false).contains("`axe tg log --limit 20`"));

    // The claim as an older server sent it: no `telegram`.
    let mut v = serde_json::to_value(&c).unwrap();
    v.as_object_mut().unwrap().remove("telegram");
    let old: bot::Claimed = serde_json::from_value(v).unwrap();
    assert!(old.telegram);
}

fn register(srv: &Server) -> Value {
    ureq::post(&format!("{}/api/dispatcher/register", srv.url))
        .set("Authorization", &format!("Bearer {TOKEN}"))
        .send_json(json!({"protocol":axe::version::PROTOCOL,"id":"n1","generation":""}))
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
            "axe_chat": true,
            "portal_url": "http://axe.test",
            "tunnels": true,
            "build": axe::version::build(),
            "protocol": axe::version::PROTOCOL,
            "min_protocol": axe::version::MIN_NODE_PROTOCOL,
            "relay_ids": true,
            "run_settle": true,
        }),
        "{reply}"
    );
    let info = ServerInfo::from_register(&reply);
    assert!(info.control_plane && info.tunnels && info.run_settle);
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
            "axe_chat": true,
            "portal_url": null,
            "tunnels": false,
            "build": axe::version::build(),
            "protocol": axe::version::PROTOCOL,
            "min_protocol": axe::version::MIN_NODE_PROTOCOL,
            "relay_ids": true,
            "run_settle": true,
        }),
        "{reply}"
    );
    assert!(!ServerInfo::from_register(&reply).control_plane);
}

#[test]
fn retro_prompt_follows_available_destinations() {
    use axe::notification::notices::Delivery;
    let mut b = bot_with_retro(true);
    for delivery in [Delivery::Telegram, Delivery::Both, Delivery::Desktop] {
        b.retro.delivery = delivery;
        for telegram in [false, true] {
            for on in [false, true] {
                b.retro.on = on;
                assert_eq!(
                    Facts::new(&server(None, false), &b, telegram).retro,
                    on && (telegram || delivery != Delivery::Telegram)
                );
            }
        }
    }
}
