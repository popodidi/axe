//! `web/lib/api.ts` holds the TypeScript form of the API types the dashboard
//! reads. This test fails when it drifts from the Rust types; regenerate with
//! `AXE_BLESS=1 cargo test -p axe-os --features ts --test ts_bindings`.
#![cfg(feature = "ts")]

use std::path::PathBuf;

use axe::{
    ask, board, bot, bot_archive, bot_context, channels, db, goal, iam, messaging, node_bind,
    node_metrics, pin, rule, schedule, search, service, tunnel, version,
};
use ts_rs::{Config, TS};

fn bindings() -> String {
    // The API serialises integers as JSON numbers, and ids stay far below 2^53.
    let cfg = Config::new().with_large_int("number");
    let decls = [
        axe::runtime::ModelLimit::decl(&cfg),
        db::Task::decl(&cfg),
        db::TaskSummary::decl(&cfg),
        db::TaskList::decl(&cfg),
        db::Deps::decl(&cfg),
        db::DepRef::decl(&cfg),
        db::Event::decl(&cfg),
        db::RunRecord::decl(&cfg),
        bot::Bot::decl(&cfg),
        bot::WakeHold::decl(&cfg),
        bot::Detail::decl(&cfg),
        bot::Edit::decl(&cfg),
        bot_archive::Change::decl(&cfg),
        bot_archive::OpenWork::decl(&cfg),
        channels::Channel::decl(&cfg),
        channels::Options::decl(&cfg),
        channels::View::decl(&cfg),
        ask::RetroConfig::decl(&cfg),
        bot::Rotation::decl(&cfg),
        bot::Message::decl(&cfg),
        bot::Wake::decl(&cfg),
        bot::BotRun::decl(&cfg),
        bot_context::BotContext::decl(&cfg),
        bot::Event::decl(&cfg),
        bot::MessageMeta::decl(&cfg),
        bot::TaskAction::decl(&cfg),
        bot::Activity::decl(&cfg),
        board::Board::decl(&cfg),
        board::Section::decl(&cfg),
        board::BoardLine::decl(&cfg),
        board::LineGoal::decl(&cfg),
        board::Item::decl(&cfg),
        board::View::decl(&cfg),
        schedule::Schedule::decl(&cfg),
        goal::Goal::decl(&cfg),
        goal::Budget::decl(&cfg),
        goal::Window::decl(&cfg),
        goal::Event::decl(&cfg),
        goal::LinkedTask::decl(&cfg),
        goal::Detail::decl(&cfg),
        service::Service::decl(&cfg),
        service::Status::decl(&cfg),
        service::Schedule::decl(&cfg),
        tunnel::Tunnel::decl(&cfg),
        tunnel::Access::decl(&cfg),
        tunnel::Request::decl(&cfg),
        tunnel::Stats::decl(&cfg),
        tunnel::StatsPoint::decl(&cfg),
        tunnel::StatsTunnel::decl(&cfg),
        iam::Token::decl(&cfg),
        iam::PairingCode::decl(&cfg),
        iam::KeyPerm::decl(&cfg),
        iam::KeyAccess::decl(&cfg),
        messaging::Chat::decl(&cfg),
        messaging::ChatThreadSummary::decl(&cfg),
        messaging::Member::decl(&cfg),
        messaging::Policy::decl(&cfg),
        messaging::ChatMessage::decl(&cfg),
        messaging::ThreadSummary::decl(&cfg),
        messaging::ChatMatch::decl(&cfg),
        messaging::ChatFound::decl(&cfg),
        version::Version::decl(&cfg),
        version::Build::decl(&cfg),
        version::DesktopCompat::decl(&cfg),
        node_metrics::Series::decl(&cfg),
        node_metrics::Point::decl(&cfg),
        node_metrics::Sample::decl(&cfg),
        node_metrics::Runs::decl(&cfg),
        node_bind::Node::decl(&cfg),
        node_bind::View::decl(&cfg),
        node_bind::Logs::decl(&cfg),
        node_bind::JoinCode::decl(&cfg),
        node_bind::NewKey::decl(&cfg),
        node_bind::BotMove::decl(&cfg),
        node_bind::Migration::decl(&cfg),
        node_bind::Removed::decl(&cfg),
        node_bind::Removal::decl(&cfg),
        rule::Match::decl(&cfg),
        rule::Use::decl(&cfg),
        rule::NewRule::decl(&cfg),
        rule::Rule::decl(&cfg),
        pin::Size::decl(&cfg),
        pin::Pin::decl(&cfg),
        pin::PinList::decl(&cfg),
        search::SearchKind::decl(&cfg),
        search::SearchItem::decl(&cfg),
        search::FacetStatus::decl(&cfg),
        search::SearchFacet::decl(&cfg),
        search::SearchResponse::decl(&cfg),
        serde_json::Value::decl(&cfg),
    ];
    let mut out = String::from(
        "// Generated from the Rust API types by crates/axe/tests/ts_bindings.rs.\n\
         // Do not edit; regenerate with\n\
         // AXE_BLESS=1 cargo test -p axe-os --features ts --test ts_bindings\n",
    );
    for decl in decls {
        out.push_str("\nexport ");
        out.push_str(&decl);
        out.push('\n');
    }
    out
}

#[test]
fn web_api_types_match_rust() {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../web/lib/api.ts");
    let want = bindings();
    if std::env::var_os("AXE_BLESS").is_some() {
        std::fs::write(&path, &want).unwrap();
        return;
    }
    let have = std::fs::read_to_string(&path).unwrap_or_default();
    assert!(
        have == want,
        "web/lib/api.ts is stale; run AXE_BLESS=1 cargo test -p axe-os --features ts --test ts_bindings"
    );
}
