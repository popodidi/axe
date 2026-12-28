//! The core every front end calls: one action per change or query, so the
//! HTTP API, the Telegram gateway and the node do the same thing the same
//! way (store doc harvis/docs/decisions/axe-layering-review.md). The server
//! implements [`Axe`] for its state and injects it into each channel.
//!
//! An action validates, writes through the primitive's storage module and
//! notifies ([`Axe::changed`]) itself; a query reads. Channel code calls
//! only these methods: never [`Axe::db`] or [`Axe::changed`], and no SQL
//! (`tests/layering.rs` enforces it).
use std::sync::MutexGuard;

use anyhow::Result;
use rusqlite::{Connection, TransactionBehavior};
use serde_json::Value;

use crate::ask;
use crate::board;
use crate::bot::{self, NewMessage};
use crate::channel::{self, StoredMessage};
use crate::db::Actor;
use crate::notification;
use crate::owner_views;
use crate::topic::Topics;

fn now() -> i64 {
    time::OffsetDateTime::now_utc().unix_timestamp()
}

/// Epoch milliseconds: a message wake's quiet window is sub-second.
fn now_ms() -> i64 {
    (time::OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000) as i64
}

/// The read-only owner views (`/status`, `/cost`, ...), served by
/// Telegram and `GET /api/views/<view>`.
pub const VIEWS: [&str; 7] = [
    "status", "node", "cost", "goals", "services", "routines", "stt",
];

fn snapshot<T>(
    mut conn: MutexGuard<'_, Connection>,
    read: impl FnOnce(&Connection) -> Result<T>,
) -> Result<T> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Deferred)?;
    let result = read(&tx)?;
    tx.commit()?;
    Ok(result)
}

/// What every front end calls; the server implements it.
pub trait Axe: Send + Sync + 'static {
    /// The database, for the actions below only: channel code never calls
    /// it (`tests/layering.rs`).
    fn db(&self) -> MutexGuard<'_, Connection>;
    /// Independent queries only. Keep checks and their writes together on `db`.
    fn read_db(&self) -> MutexGuard<'_, Connection> {
        self.db()
    }
    /// A database change on `topics` was committed (wakes SSE clients and
    /// the board loops waiting on any of them, `topic.rs`). Called by the
    /// actions below, not by channel code.
    fn changed_on(&self, topics: &Topics);
    /// A committed change that names no topics: it wakes every waiter.
    fn changed(&self) {
        self.changed_on(&Topics::all());
    }
    /// A committed change of bot `bot`'s own state (every waiter when the
    /// bot is not found).
    fn changed_bot(&self, bot: &str) {
        let id = channel::bot_id(&self.db(), bot);
        self.changed_on(&Topics::bot_or_all(id));
    }
    /// A committed change of stored message `msg` (its bot's topic).
    fn changed_message(&self, msg: i64) {
        let id = bot::id_of_message(&self.db(), msg);
        self.changed_on(&match id {
            Ok(Some(id)) => Topics::bot(id),
            _ => Topics::all(),
        });
    }
    /// The change counter that [`Axe::changed_on`] bumps.
    fn seq(&self) -> u64;
    /// Waits until a change on `topics` moves the counter past `seen`, or
    /// `timeout` elapses; returns the counter.
    fn wait_changed(&self, seen: u64, topics: &Topics, timeout: std::time::Duration) -> u64;
    /// What bot `bot`'s board pass reads ([`board::topics`]); every topic
    /// when the bot is not found.
    fn board_topics(&self, bot: &str) -> Topics {
        match self.bot_id(bot) {
            Ok(id) => board::topics(id),
            Err(_) => Topics::all(),
        }
    }
    /// Bot `bot`'s board loop ran a pass (`axe_board_passes_total`).
    fn board_passed(&self, _bot: &str) {}
    fn stopping(&self) -> bool;
    fn runtime_names(&self) -> crate::usage::RuntimeNames {
        Default::default()
    }

    /// Node `node`'s runtimes (`runtime::view`; a dispatcher id, `None`: the
    /// node views target); none outside a server.
    fn runtimes(&self, _node: Option<&str>) -> Value {
        Value::Null
    }
    /// Runs `f` with node `node` (a dispatcher id; `None`: bot `bot`'s) as
    /// the node every runtime view and change in it targets
    /// ([`Axe::runtimes`], `runtime_*`): a bot's channel shows and manages
    /// the runtimes of the node it lives on, not the primary's, and a
    /// runtime card those of the node that sent it. Outside a server, or for
    /// a bot no node holds yet, `f` runs as is.
    fn on_bot_node(&self, _bot: &str, _node: Option<&str>, f: &mut dyn FnMut()) {
        f()
    }
    /// Whether the node is draining for a restart or upgrade, by its last
    /// admission report (kept until the restarted node reports); never
    /// outside a server.
    fn node_restarting(&self) -> bool {
        false
    }
    /// Takes a channel's sealed form reply and delivers it to the node
    /// (`form.rs`); returns the form after the attempt.
    fn form_submit(&self, _sealed: &str) -> Result<crate::form::Form> {
        anyhow::bail!("sealed forms need an axe server")
    }
    /// Claims closing a finished form's prompt from the reply's `bot` and
    /// `chat` (`form::Forms::claim_close`): `Some(open)` when the caller
    /// re-sends the keyboard with the `open` forms' buttons (purpose, link;
    /// none: removes it), `None` when it does nothing.
    fn form_close(&self, _form: &str, _bot: &str, _chat: i64) -> Option<Vec<(String, String)>> {
        None
    }
    /// Starts a login of a node runtime by `method`
    /// (`runtime::login_methods`) on behalf of the owner, prompted through
    /// `bot`; with `provider`, a sealed form for that provider's API key.
    /// Returns the text for the owner.
    fn runtime_login(
        &self,
        _bot: &str,
        _runtime: &str,
        _method: &str,
        _provider: Option<&str>,
    ) -> Result<String> {
        anyhow::bail!("runtime logins need an axe server")
    }
    /// Adds a node runtime of `harness` (`runtime::Registry::create`); a
    /// `bot` with no runtime yet gets it as its primary. Returns its name.
    fn runtime_add(&self, _actor: &Actor, _harness: &str, _bot: Option<&str>) -> Result<String> {
        anyhow::bail!("runtime changes need an axe server")
    }
    /// Whether a bot on node `node` may run on `name` (a primary or
    /// backup): that node has it. The check every bot edit makes
    /// ([`crate::bot::edit`]).
    fn bot_runtime_ok(&self, _node: &str, _name: &str) -> Result<()> {
        anyhow::bail!("runtime checks need an axe server")
    }
    /// Removes node runtime `runtime` (`runtime::Registry::remove`);
    /// returns what happened to its login files.
    fn runtime_remove(&self, _runtime: &str) -> Result<String> {
        anyhow::bail!("runtime changes need an axe server")
    }
    /// Removes node runtime `runtime` only while it waits for its first
    /// login (an abandoned add, `runtime::Registry::cancel_add`).
    fn runtime_cancel_add(&self, _runtime: &str) -> Result<String> {
        anyhow::bail!("runtime changes need an axe server")
    }
    /// Has the node install the pinned CLI of `target` (a runtime or a
    /// harness, `runtime::Registry::install`) in the background; the
    /// runtime's card reports the outcome.
    fn runtime_install(&self, _target: &str) -> Result<serde_json::Value> {
        anyhow::bail!("runtime changes need an axe server")
    }
    /// Checks node runtime `runtime`'s login now
    /// (`runtime::Registry::check_now`); the outcome comes back as a card.
    fn runtime_check(&self, _runtime: &str) -> Result<()> {
        anyhow::bail!("runtime checks need an axe server")
    }
    /// Clears node runtime `runtime`'s limited or degraded state now
    /// (`runtime::Registry::retry`) and wakes the tasks held for a healthy
    /// runtime; returns the node's note and the woken task ids.
    fn runtime_retry(&self, _runtime: &str) -> Result<(String, Vec<i64>)> {
        anyhow::bail!("runtime retries need an axe server")
    }

    // Queries.

    /// What runs where ([`crate::routing::Routing`]): the node's runtimes,
    /// every bot's primary and backup, and the rules. With `node` (a
    /// dispatcher id): what runs there, so only the bots that may. Read only.
    fn routing(&self, node: Option<&str>) -> Result<crate::routing::Routing> {
        let view = self.runtimes(node);
        let conn = self.db();
        let mut bots = bot::list(&conn)?;
        if let Some(node) = node.map(crate::node_bind::of_dispatcher) {
            bots.retain(|b| b.allows(&node));
        }
        let mut r = crate::routing::Routing::build(&view, &bots, &crate::rule::list(&conn)?);
        // Tasks run on their bot's nodes: none on a node without a bot.
        if node.is_some() && r.bots.is_empty() {
            r.tasks.clear();
        }
        Ok(r)
    }
    /// Bot `name`'s row id.
    fn bot_id(&self, name: &str) -> Result<i64> {
        snapshot(self.read_db(), |conn| channel::bot_id(conn, name))
    }
    fn get_bot(&self, name: &str) -> Result<bot::Bot> {
        snapshot(self.read_db(), |conn| bot::get(conn, name))
    }
    /// The axe bot config name `name` stands for (`bot::bound_name`).
    fn bound_name(&self, name: &str) -> Result<Option<String>> {
        bot::bound_name(&self.db(), name)
    }
    /// The id of bot `bot_id`'s latest event, 0 with none.
    fn last_bot_event(&self, bot_id: i64) -> i64 {
        bot::last_event_id(&self.read_db(), bot_id)
    }
    /// Bot `bot_id`'s `attention` events after event `after`.
    fn attention_since(&self, bot_id: i64, after: i64) -> Result<Vec<(i64, String)>> {
        bot::attention_since(&self.read_db(), bot_id, after)
    }
    fn message(&self, bot: &str, id: i64) -> Result<StoredMessage> {
        channel::get_message(&self.db(), bot, id)
    }
    /// The instance owner's Telegram user id (`owner_identities`), if set.
    fn telegram_owner(&self) -> Result<Option<i64>> {
        crate::channels::telegram_owner(&self.db())
    }
    /// Whether channel `id` has an open pairing code.
    fn channel_pairing_open(&self, id: i64) -> Result<bool> {
        crate::channels::pairing_open(&self.db(), id, now())
    }
    /// Redeems a `/start <code>` that Telegram user `from` sent to channel
    /// `id` in its private chat `chat` (`channels::pair`).
    fn channel_pair(
        &self,
        id: i64,
        code: &str,
        from: i64,
        display: Option<&str>,
        chat: i64,
    ) -> Result<crate::channels::Paired> {
        let r = crate::channels::pair(&mut self.db(), id, code, from, display, chat, now())?;
        self.changed();
        Ok(r)
    }
    /// Channel `id`'s poller reports: its token works (`Ok` with the bot's
    /// id and handle from `getMe`) or the channel fails (`Err`: state
    /// `error` with that message, and an `error` event).
    fn channel_report(
        &self,
        id: i64,
        report: std::result::Result<(String, Option<String>), String>,
    ) -> Result<()> {
        {
            let conn = self.db();
            match &report {
                Ok((external, username)) => {
                    if let Some(other) =
                        crate::channels::by_external(&conn, crate::channels::TELEGRAM, external)?
                            .filter(|o| *o != id)
                    {
                        anyhow::bail!("Telegram bot {external} is bound to channel {other}");
                    }
                    crate::channels::mark_ok(&conn, id, external, username.as_deref())?;
                }
                Err(e) => {
                    crate::channels::set_state(&conn, id, crate::channels::ERROR, Some(e))?;
                    crate::channels::event(
                        &conn,
                        Some(id),
                        "error",
                        &Actor::new("telegram"),
                        &serde_json::json!({ "error": e }),
                    )?;
                }
            }
        }
        self.changed();
        Ok(())
    }
    /// The stored message for Telegram message `tg_msg` in `chat`, if any.
    fn message_at(&self, bot: &str, chat: i64, tg_msg: i64) -> Result<Option<StoredMessage>> {
        let conn = self.db();
        let id = channel::bot_id(&conn, bot)?;
        match channel::local_id(&conn, id, chat, tg_msg)? {
            Some(l) => Ok(Some(channel::get_message(&conn, bot, l)?)),
            None => Ok(None),
        }
    }
    /// The chat of bot `bot`'s latest inbound message.
    fn last_inbound_chat(&self, bot: &str) -> Result<Option<i64>> {
        let conn = self.db();
        let id = channel::bot_id(&conn, bot)?;
        channel::last_inbound_chat(&conn, id)
    }
    /// Fails with "task N not found" when task `id` does not exist.
    fn task_exists(&self, id: i64) -> Result<()> {
        crate::db::get_task(&self.db(), id).map(|_| ())
    }
    /// Where the wake of bot `name`'s inbound message `msg` stands.
    fn message_wake(&self, name: &str, msg: i64) -> Result<Option<bot::MessageWake>> {
        bot::message_wake(&self.db(), name, msg)
    }
    /// (chat, thread) of the messages whose wakes bot `name`'s live run took.
    fn live_chats(&self, name: &str) -> Result<Vec<(i64, Option<i64>)>> {
        channel::live_chats(&self.read_db(), name)
    }
    /// Bot `name`'s runs, newest first (only live ones with `live`): the
    /// portal's bots list, with each run's current activity.
    fn bot_runs(&self, name: &str, live: bool, limit: i64) -> Result<Vec<bot::BotRun>> {
        bot::runs(&self.db(), Some(name), live, limit)
    }
    /// Bot `name`'s voice acks due their edit, with their voice messages
    /// (`channel::due_voice_acks`).
    fn due_voice_acks(&self, name: &str) -> Result<Vec<(StoredMessage, StoredMessage)>> {
        snapshot(self.read_db(), |conn| channel::due_voice_acks(conn, name))
    }
    /// The owner's Telegram notification deliveries that are due
    /// (`notification::due_telegram`).
    fn due_notifications(&self) -> Result<Vec<notification::Due>> {
        notification::due_telegram(&self.db(), crate::remote::epoch())
    }
    /// Bot `name`'s runtime cards that still have buttons, oldest first.
    fn open_runtime_cards(&self, name: &str) -> Result<Vec<StoredMessage>> {
        snapshot(self.read_db(), |conn| {
            channel::open_runtime_cards(conn, name)
        })
    }
    /// The `/node` view with its buttons, in bot `bot`'s chat
    /// ([`owner_views::node`]).
    fn node_view(&self, bot: &str, arg: &str, web: Option<&str>) -> Result<owner_views::NodeView> {
        owner_views::node(&self.db(), bot, arg, web, now())
    }
    /// One read-only owner view ([`VIEWS`]) for bot `bot`, in HTML; `arg`
    /// is the bot of `cost` (empty: the whole install) or the node of `node`
    /// (empty: [`owner_views::node`] picks), `web` the public URL for links.
    fn view(&self, view: &str, bot: &str, arg: &str, web: Option<&str>) -> Result<String> {
        // Before the database: the server's runtime view reads it too.
        let runtimes = match view {
            "status" => self.runtimes(None),
            _ => Value::Null,
        };
        let conn = self.db();
        match view {
            "status" => owner_views::status(&conn, bot, now(), &runtimes),
            "node" => {
                let v = owner_views::node(&conn, bot, arg, web, now())?;
                anyhow::ensure!(!v.gone, "node {arg:?} not found");
                Ok(v.text)
            }
            "cost" => owner_views::cost_named(&conn, arg, now(), &self.runtime_names()),
            "goals" => owner_views::goals(&conn, bot, web),
            "services" => owner_views::services(&conn, bot, web, now()),
            "routines" => owner_views::routines(&conn, bot, web, now()),
            "stt" => owner_views::stt(&conn, web),
            v => anyhow::bail!("unknown view {v:?} (expected one of {})", VIEWS.join(", ")),
        }
    }
    fn retro_schedules(&self) -> Result<Vec<(String, ask::RetroConfig)>> {
        ask::schedules(&self.read_db())
    }
    fn previous_retro(&self, bot: &str, before: Option<i64>) -> Result<Option<ask::SentRetro>> {
        ask::previous_retro(&self.read_db(), bot, before)
    }
    fn desktop_retro(&self, id: i64) -> Result<(String, ask::SentRetro)> {
        ask::desktop_retro(&self.read_db(), id)
    }
    fn post_retro(
        &self,
        sink: &dyn crate::messaging::EventSink,
        bot: &str,
        text: &str,
        card: Value,
    ) -> Result<i64> {
        let m = crate::messaging::post_retro(&mut self.db(), sink, bot, text, card, now_ms())?;
        self.changed_on(&Topics::of([crate::topic::Topic::Chats]));
        Ok(m.id)
    }
    fn update_retro(
        &self,
        sink: &dyn crate::messaging::EventSink,
        chat: i64,
        id: i64,
        text: &str,
        card: &Value,
    ) -> Result<()> {
        crate::messaging::update_retro(&self.db(), sink, chat, id, text, card)?;
        self.changed_on(&Topics::of([crate::topic::Topic::Chats]));
        Ok(())
    }
    fn ratings(&self, ids: &[String]) -> Result<std::collections::HashMap<String, String>> {
        ask::ratings(&self.db(), ids)
    }
    /// Bot `bot`'s retro card now (`ask::bot_retro`).
    fn bot_retro(&self, bot: &str, limit: Option<usize>) -> Result<ask::Retro> {
        ask::bot_retro(&self.db(), now(), bot, limit)
    }
    /// A one-time web portal login link (`login.rs`, the link `axe web
    /// login-link` makes) on the portal (`[server] domain`), with its expiry.
    fn login_link(&self) -> Result<(String, i64)> {
        anyhow::bail!("login links need an axe server")
    }
    /// A fresh signed link to blob `sha`, when the server has a blob store.
    fn blob_link(&self, _sha: &str) -> Option<String> {
        None
    }
    /// Bot `bot`'s board now (`board::board`): Done today from `done_since`,
    /// default the start of the day in the bot's timezone; `web` is the
    /// public URL for links.
    fn board(&self, bot: &str, done_since: Option<i64>, web: Option<&str>) -> Result<board::Board> {
        let conn = self.db();
        let id = channel::bot_id(&conn, bot)?;
        let tz = board::timezone(&conn, id)?;
        let t = now();
        let since = done_since.unwrap_or_else(|| board::day_start(&tz, t));
        let blob = |sha: &str| self.blob_link(sha);
        board::board(&conn, bot, since, t, &board::Links { web, blob: &blob })
    }
    /// Bot `bot`'s open board items.
    fn board_items(&self, bot: &str) -> Result<Vec<board::Item>> {
        board::items(&self.db(), bot)
    }
    /// Bot `bot`'s timezone (`board::timezone`).
    fn bot_timezone(&self, bot: &str) -> Result<String> {
        let conn = self.db();
        board::timezone(&conn, channel::bot_id(&conn, bot)?)
    }
    fn board_views(&self, bot: &str) -> Result<Vec<board::View>> {
        snapshot(self.read_db(), |conn| board::views(conn, bot))
    }
    /// Bot `bot`'s home chat (`board::home`).
    fn board_home(&self, bot: &str) -> Result<Option<board::View>> {
        snapshot(self.read_db(), |conn| board::home(conn, bot))
    }
    fn card_needs(&self, bot: &str) -> Result<Vec<board::CardNeed>> {
        board::card_needs(&self.db(), bot)
    }
    /// Bot `bot`'s board pins in a channel (`channel::board_pins`).
    fn board_pins(&self, bot: &str) -> Result<Vec<StoredMessage>> {
        snapshot(self.read_db(), |conn| channel::board_pins(conn, bot))
    }
    /// Bot `bot`'s parked cards whose keyboard is still shown.
    fn parked_cards(&self, bot: &str) -> Result<Vec<StoredMessage>> {
        snapshot(self.read_db(), |conn| channel::parked_cards(conn, bot))
    }
    fn goal_name(&self, id: i64) -> Result<Option<String>> {
        crate::goal::name_of(&self.db(), id)
    }

    // Actions.

    /// Records bot event `kind` for bot `bot`.
    fn bot_event(&self, bot: &str, actor: &Actor, kind: &str, body: &Value) -> Result<()> {
        let id = {
            let conn = self.db();
            let id = channel::bot_id(&conn, bot)?;
            bot::event(&conn, id, actor, kind, &body.to_string())?;
            id
        };
        self.changed_on(&Topics::bot(id));
        Ok(())
    }
    /// Stores message `m` of bot `bot`; returns its local id.
    fn record_message(&self, bot: &str, m: &NewMessage) -> Result<i64> {
        let actor = Actor::new("telegram");
        let (id, _) = bot::record_message_ms(&mut self.db(), &actor, bot, m, now_ms())?;
        self.changed_message(id);
        Ok(id)
    }
    /// Stores an inbound message `m` of `m.chat_id` from `actor`, linking
    /// its edit and reply targets by their Telegram ids; returns whether it
    /// was stored before (a redelivered update) and its local id.
    fn record_inbound(
        &self,
        actor: &Actor,
        bot: &str,
        edit_of_tg: Option<i64>,
        reply_tg: Option<i64>,
        m: NewMessage,
    ) -> Result<(bool, i64)> {
        let r = {
            let mut conn = self.db();
            let id = channel::bot_id(&conn, bot)?;
            let edit_of = match edit_of_tg {
                Some(t) => channel::local_id(&conn, id, m.chat_id, t)?,
                None => None,
            };
            let reply_to = match reply_tg {
                Some(r) => channel::local_id(&conn, id, m.chat_id, r)?,
                None => None,
            };
            let dup = channel::is_recorded(&conn, id, m.chat_id, m.message_id, &m.kind)?;
            let m = NewMessage {
                edit_of,
                reply_to,
                ..m
            };
            let (msg, _) = bot::record_message_ms(&mut conn, actor, bot, &m, now_ms())?;
            (dup, msg, id)
        };
        self.changed_on(&Topics::bot(r.2));
        let r = (r.0, r.1);
        Ok(r)
    }
    /// A button press `press` (kind `button`, message id the update id) on
    /// Telegram message `tg_msg`: stored and the pressed message marked
    /// answered (with `label` of its flags), unless that keyboard was
    /// already answered by another update. Returns the pressed message and
    /// whether it was already answered.
    fn record_press(
        &self,
        actor: &Actor,
        bot: &str,
        tg_msg: Option<i64>,
        press: NewMessage,
        data: &str,
        label: &dyn Fn(&Value) -> String,
    ) -> Result<(Option<StoredMessage>, bool)> {
        let r = {
            let mut conn = self.db();
            let id = channel::bot_id(&conn, bot)?;
            let target = match tg_msg {
                Some(t) => channel::local_id(&conn, id, press.chat_id, t)?,
                None => None,
            };
            let stored = target
                .map(|t| channel::get_message(&conn, bot, t))
                .transpose()?;
            let uid = press.message_id;
            // A later press on an answered keyboard is not a new wake.
            let answered = stored.as_ref().is_some_and(|m| {
                !m.flags["answered"].is_null() && m.flags["answered"]["update"] != uid
            });
            if !answered {
                let press = NewMessage {
                    reply_to: target,
                    ..press
                };
                bot::record_message_ms(&mut conn, actor, bot, &press, now_ms())?;
                if let Some(m) = stored.as_ref() {
                    let answer =
                        serde_json::json!({"label": label(&m.flags), "data": data, "update": uid});
                    channel::mark_answered(&conn, m.id, &answer)?;
                }
            }
            (stored, answered, id)
        };
        self.changed_on(&Topics::bot(r.2));
        let r = (r.0, r.1);
        Ok(r)
    }
    /// A reaction (kind `reaction`) to Telegram message `tg_msg`.
    fn record_reaction(
        &self,
        actor: &Actor,
        bot: &str,
        tg_msg: Option<i64>,
        m: NewMessage,
    ) -> Result<()> {
        let id = {
            let mut conn = self.db();
            let id = channel::bot_id(&conn, bot)?;
            let reply_to = match tg_msg {
                Some(t) => channel::local_id(&conn, id, m.chat_id, t)?,
                None => None,
            };
            bot::record_message_ms(
                &mut conn,
                actor,
                bot,
                &NewMessage { reply_to, ..m },
                now_ms(),
            )?;
            id
        };
        self.changed_on(&Topics::bot(id));
        Ok(())
    }
    /// [`bot::edit`] with the runtime check every caller makes
    /// ([`Axe::bot_runtime_ok`]).
    fn bot_edit(&self, actor: &Actor, name: &str, e: &bot::Edit, why: &str) -> Result<bot::Bot> {
        let check = |node: &str, n: &str| self.bot_runtime_ok(node, n);
        let r = bot::edit(&mut self.db(), actor, name, e, why, &check);
        self.changed_on(&Topics::bot_and_list(r.as_ref().map(|b| b.id)));
        r
    }
    /// Stop, pause, resume or reset bot `name` (`bot::change`).
    fn bot_change(&self, actor: &Actor, name: &str, action: &str) -> Result<bot::Bot> {
        self.bot_change_in(actor, name, action, None)
    }
    /// [`Axe::bot_change`]; `stop` and `reset` on one context (a key) when
    /// given (`bot::change_in`).
    fn bot_change_in(
        &self,
        actor: &Actor,
        name: &str,
        action: &str,
        context: Option<&str>,
    ) -> Result<bot::Bot> {
        let r = bot::change_in(&mut self.db(), actor, name, action, context);
        self.changed_on(&Topics::bot_and_list(r.as_ref().map(|b| b.id)));
        r
    }
    /// A wake for bot `name` at `due` (`bot::add_wake`); a repeated `key`
    /// returns the existing one and changes nothing.
    fn add_wake(
        &self,
        actor: &Actor,
        name: &str,
        due: i64,
        note: &str,
        key: Option<&str>,
    ) -> Result<(i64, String)> {
        let (r, new) = {
            let mut conn = self.db();
            let new = match key {
                Some(k) => !bot::has_wake(&conn, name, k)?,
                None => true,
            };
            (
                bot::add_wake(&mut conn, actor, name, due, note, key, now())?,
                new,
            )
        };
        if new {
            self.changed_bot(name);
        }
        Ok(r)
    }
    /// The wake asking bot `name` to post the card of escalated task `n`
    /// ([`board::card_wake_note`]), in `n`'s context at `n`'s due time (none:
    /// `background`, now). Keyed by task and escalation: a repeat (a restart,
    /// the next board pass) changes nothing.
    fn card_wake(&self, actor: &Actor, name: &str, n: &board::CardNeed) -> Result<()> {
        let key = format!("card-task-{}-{}", n.task, n.since);
        let new = {
            let mut conn = self.db();
            let new = !bot::has_wake(&conn, name, &key)?;
            let t = now();
            bot::add_wake_in(
                &mut conn,
                actor,
                name,
                n.due.map_or(t, |d| d.max(t)),
                &board::card_wake_note(n),
                Some(&key),
                None,
                n.context.as_deref(),
                t,
            )?;
            new
        };
        if new {
            self.changed_bot(name);
        }
        Ok(())
    }
    /// The owner rates ask `id` (`ask::rate`).
    fn rate(&self, actor: &Actor, id: &str, rating: &str) -> Result<ask::Ask> {
        let r = ask::rate(&mut self.db(), actor, id, rating);
        self.changed();
        r
    }
    /// The owner accepts the recommendations of `items` (`ask::accept`).
    fn accept_recs(&self, actor: &Actor, items: &[ask::RetroItem]) -> Result<usize> {
        let r = ask::accept(&mut self.db(), actor, items);
        self.changed();
        r
    }
    /// Sets flag `path` of message `msg` to `v`.
    fn set_flag(&self, msg: i64, path: &str, v: Value) -> Result<()> {
        channel::set_flag(&self.db(), msg, path, &v)?;
        self.changed_message(msg);
        Ok(())
    }
    /// Marks message `msg` as the runtime card of `runtime`.
    fn mark_runtime_alert(&self, msg: i64, runtime: &str) -> Result<()> {
        channel::mark_runtime_alert(&self.db(), msg, runtime)?;
        self.changed_message(msg);
        Ok(())
    }
    /// Records an edit of message `msg` (`channel::record_edit`).
    fn record_edit(
        &self,
        msg: i64,
        text: Option<&str>,
        buttons: Option<&[(String, String)]>,
        html: bool,
    ) -> Result<()> {
        channel::record_edit(&self.db(), msg, text, buttons, html)?;
        self.changed_message(msg);
        Ok(())
    }
    /// Records the bot's reaction to message `msg` (`channel::record_react`).
    fn record_react(&self, msg: i64) -> Result<()> {
        channel::record_react(&self.db(), msg)?;
        self.changed_message(msg);
        Ok(())
    }
    fn record_pin(&self, msg: i64, pin: bool) -> Result<()> {
        channel::record_pin(&self.db(), msg, pin)?;
        self.changed_message(msg);
        Ok(())
    }
    fn mark_deleted(&self, msg: i64) -> Result<()> {
        channel::mark_deleted(&self.db(), msg)?;
        self.changed_message(msg);
        Ok(())
    }
    /// Records the server's edit of message `msg` to `text`.
    fn set_text_edited(&self, msg: i64, text: &str) -> Result<()> {
        channel::set_text_edited(&self.db(), msg, text)?;
        self.changed_message(msg);
        Ok(())
    }
    /// Settles voice ack `msg` (`channel::settle_voice_ack`).
    fn settle_voice_ack(&self, msg: i64, text: Option<&str>) -> Result<()> {
        channel::settle_voice_ack(&self.db(), msg, text)?;
        self.changed_message(msg);
        Ok(())
    }
    /// Records how a Telegram notification delivery ended
    /// (`notification::settle`).
    fn settle_notification(&self, delivery: i64, outcome: &str) -> Result<()> {
        notification::settle(&self.db(), delivery, outcome)
    }
    /// Closes card `msg` with `text` if it still has a keyboard; false when
    /// another pass closed it first.
    fn claim_close(&self, msg: i64, text: &str, reason: &str) -> Result<bool> {
        let n = channel::claim_close(&self.db(), msg, text, reason)?;
        if n > 0 {
            self.changed_message(msg);
        }
        Ok(n > 0)
    }
    /// Adds an item to bot `bot`'s board (`board::add`).
    fn board_add(&self, actor: &Actor, bot: &str, n: &board::NewItem) -> Result<board::Item> {
        let r = board::add(&mut self.db(), actor, bot, n, now())?;
        self.changed_bot(bot);
        Ok(r)
    }
    /// Changes board item `id` (`board::edit`).
    fn board_edit(
        &self,
        actor: &Actor,
        bot: &str,
        id: i64,
        e: &board::ItemEdit,
    ) -> Result<board::Item> {
        let r = board::edit(&mut self.db(), actor, bot, id, e, now())?;
        self.changed_bot(bot);
        Ok(r)
    }
    /// `done`, `drop` or `reopen` board item `id` (`board::set_state`).
    fn board_state(
        &self,
        actor: &Actor,
        bot: &str,
        id: i64,
        action: &str,
        why: &str,
    ) -> Result<board::Item> {
        let r = board::set_state(&mut self.db(), actor, bot, id, action, why, now())?;
        self.changed_bot(bot);
        Ok(r)
    }
    /// Parks a decision for review (`board::park`). With `wake` (the
    /// owner parked it) and no doc yet (`board::has_doc`), the bot gets one
    /// wake to write it.
    fn board_park(
        &self,
        actor: &Actor,
        bot: &str,
        p: &board::Park,
        wake: bool,
    ) -> Result<board::Item> {
        let r = {
            let mut conn = self.db();
            let item = board::park(&mut conn, actor, bot, p, now())?;
            if wake && !board::has_doc(&item) {
                let key = format!("board-park-{}", item.id);
                bot::add_wake(
                    &mut conn,
                    actor,
                    bot,
                    now(),
                    &board::park_wake_note(&item),
                    Some(&key),
                    now(),
                )?;
            }
            item
        };
        self.changed_bot(bot);
        Ok(r)
    }
    /// Creates or changes bot `bot`'s view in a chat (`board::set_view`).
    fn board_view_set(
        &self,
        actor: &Actor,
        bot: &str,
        channel: &str,
        chat: i64,
        thread: i64,
        e: &board::ViewEdit,
    ) -> Result<board::View> {
        let r = board::set_view(&mut self.db(), actor, bot, channel, chat, thread, e, now())?;
        self.changed_bot(bot);
        Ok(r)
    }
    /// Bot `bot`'s first view, in the chat it sends to, when it has none
    /// (`board::default_view`).
    fn board_view_default(&self, bot: &str, channel: &str, chat: i64, thread: i64) -> Result<bool> {
        let made = board::default_view(&mut self.db(), bot, channel, chat, thread, now())?;
        if made {
            self.changed_bot(bot);
        }
        Ok(made)
    }
    /// Board pin `msg` shows `text`; `key` is its text and keyboard.
    fn set_board_text(&self, msg: i64, text: &str, key: &str) -> Result<()> {
        channel::set_board_text(&self.db(), msg, text, key)?;
        self.changed_message(msg);
        Ok(())
    }
    /// Message `msg` is no longer a board pin (`channel::drop_board_pin`).
    fn drop_board_pin(&self, msg: i64, text: Option<&str>) -> Result<()> {
        channel::drop_board_pin(&self.db(), msg, text)?;
        self.changed_message(msg);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    struct Store(crate::db::Db);

    impl Axe for Store {
        fn db(&self) -> MutexGuard<'_, Connection> {
            self.0.write().0
        }
        fn read_db(&self) -> MutexGuard<'_, Connection> {
            self.0.read().0
        }
        fn changed_on(&self, _: &Topics) {
            unreachable!()
        }
        fn seq(&self) -> u64 {
            unreachable!()
        }
        fn wait_changed(&self, _: u64, _: &Topics, _: Duration) -> u64 {
            unreachable!()
        }
        fn stopping(&self) -> bool {
            false
        }
    }

    #[test]
    fn polling_and_metrics_progress_with_writer_held() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pool.db");
        let store = Store(crate::db::Db::open(&path, 1).unwrap());
        let mut writer = store.db();
        writer
            .execute_batch(
                "INSERT INTO bots(name,state,created_at,updated_at,node)
            VALUES ('test','active','','','node')",
            )
            .unwrap();
        let poll = |store: &Store| {
            let id = store.bot_id("test").unwrap();
            assert_eq!(store.get_bot("test").unwrap().id, id);
            assert_eq!(store.last_bot_event(id), 0);
            assert!(store.attention_since(id, 0).unwrap().is_empty());
            assert!(store.live_chats("test").unwrap().is_empty());
            assert!(store.due_voice_acks("test").unwrap().is_empty());
            assert!(store.open_runtime_cards("test").unwrap().is_empty());
            assert!(store.board_pins("test").unwrap().is_empty());
            assert!(store.board_home("test").unwrap().is_none());
            assert!(store.board_views("test").unwrap().is_empty());
            assert!(store.parked_cards("test").unwrap().is_empty());
            crate::metrics::Metrics::new(&[], &[])
                .refresh_from(&store.0)
                .unwrap();
        };
        std::thread::scope(|scope| {
            let tx = writer.transaction().unwrap();
            tx.execute_batch("UPDATE bots SET name='pending'").unwrap();
            let (send, recv) = std::sync::mpsc::channel();
            let shared = &store;
            scope.spawn(move || {
                poll(shared);
                send.send(()).unwrap();
            });
            let result = recv.recv_timeout(Duration::from_secs(5));
            tx.rollback().unwrap();
            drop(writer);
            result.unwrap();
        });
        poll(&Store(crate::db::Db::open(&path, 0).unwrap()));
    }
}
