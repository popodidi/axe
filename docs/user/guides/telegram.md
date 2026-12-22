---
title: "Telegram"
description: "Connect a bot to Telegram with a BotFather token and a one-tap pairing; no config edit, no restart."
---

Paths in `crates/axe-core/src/`, `crates/axe-telegram/src/`, `crates/axe-server/src/` or `crates/axe/src/` (a file is in one) unless noted.

A bot talks on Telegram with `axe tg` (`send`, `send-file`, `set`,
`react`, `pin`, `file`, `log`, ...; `axe bot tg` is a deprecated alias kept
for one release) through a **channel**: its BotFather token and the
chats it may use, stored by the server in its database
(`channels.rs`). Channels are managed with `axe bot channel telegram`, the
web portal (a bot's Settings tab, [Bots and Telegram from the
portal](bots-from-the-portal.md)) or the API below while the server runs: connecting, pausing, replacing a
token or removing one starts or stops only that bot's poller.

## Connect a bot

1. In Telegram, open `@BotFather`, send `/newbot`, pick a name and a
   username, and copy the token it gives you.
2. Connect it to an axe bot. The token is read from a file or stdin, never
   from the command line (on a terminal it is asked for and not shown):

   ```sh
   axe bot channel telegram connect cos --token-file ~/cos-token
   ```

   The server checks the token with Telegram (`getMe`), stores it sealed and
   prints a one-time pairing link, valid 10 minutes:

   ```
   cos: telegram @cos_bot pairing; chats []; ...
   pair: open https://t.me/cos_bot?start=Xb3... on the phone with your Telegram account and tap Start
   ```

3. Open the link and tap **Start**. The bot answers "Connected to axe bot
   cos." Your private chat with it is allowlisted and the channel is
   `active`.

The first pairing makes that Telegram account the **owner** of this axe
install: the only person whose messages, commands and button presses are
accepted, on every bot. Each later pairing must come from the same account;
anyone else gets "This axe already has an owner." A wrong or expired code
gets no reply, and ten wrong codes void the open one. Group chats are not
paired; see the scripted connect below.

Other checks on connect: one Telegram channel per axe bot, one axe bot per
Telegram bot, and no webhook on the token (a webhook is refused unless you
pass `--take-over`, which deletes it so axe can poll).

## Manage

| Command | Effect |
|---|---|
| `axe bot channel telegram status` | Owner, and each channel: state, `@handle`, chats, ops bot, options, last error |
| `axe bot channel telegram pair cos` | A new pairing link (new phone, lost chat); same owner check |
| `axe bot channel telegram set cos --disable` / `--enable` | Stop or start its poller; `--enable` also retries a channel in `error` |
| `axe bot channel telegram set cos --ops` | Make it the ops bot: it sends runtime cards, the server's node alerts ([config](../reference/config.md)) and alerts for bots with no channel (default: the oldest connected channel) |
| `axe bot channel telegram set cos --thinking-activity on` | The thinking status line adds what the run is doing now (see [bots](../primitives/bot.md)) |
| `axe bot channel telegram rotate cos --token-file F` | Replace the token of the same Telegram bot; `--new-bot` switches to another Telegram bot, and you pair again |
| `axe bot channel telegram rm cos` | Disconnect: stop the poller, delete the channel and its token; the message history stays |

A channel's state is `pairing` (waiting for the first `/start`), `active`,
`disabled`, or `error` with the reason and the fix: an invalid or revoked
token (replace token), another program polling the same token or a webhook
set on it (Telegram's `getUpdates` 409: axe stops instead of fighting over
updates; stop the other one, then `--enable`). The owner gets a message about
a channel that stops through another channel, when one runs.

Messages sent while a channel is `disabled` or in `error` wait on Telegram
(up to 24 hours) and arrive when it runs again. A channel in `pairing`
answers only `/start` and drops the rest, so prefer `--enable` over `rm`
and reconnecting. Disconnecting keeps the message history and the bot's
conversation (its context is per chat, not per channel). A reply to a
message axe never stored is still delivered with the text Telegram quotes
(`flags.reply_quote`): the wake shows `(replying to: "...")` and
`axe bot tg log` shows `re "..."`.

## Scripted installs

`connect` takes the IDs directly instead of pairing:
`axe bot channel telegram connect cos --owner 123456789 --chat -1001234 --token-file F`
goes straight to `active` with those chats (default: the owner's private
chat). An `--owner` that differs from the install's owner is refused; reset
the owner first (`DELETE /api/owner/identities/telegram`), after which the
next pairing sets a new one.

## Where the token lives

The token is stored in the database sealed with AES-256-GCM under a server
key, `channel.key` next to the database (0600, created on first use). A
copied database alone does not reveal tokens. Back the key up with the
database: without it the server still starts, but every channel shows
`error: token unreadable ... replace token` until you `rotate` its token.
No API response, log line or audit event contains a token.

## API

Bearer-token routes (`crates/axe-server/src/server/channel_api.rs`), also
portal writes from the portal's own pages (recorded as the owner); each
change wakes the portal's change stream.

| Method and path | Purpose |
|---|---|
| `GET /api/channels`, `GET /api/bots/{n}/channels` | Channels: `kind`, `state`, `username`, `owner_paired`, `chats`, `ops`, `options`, `running`, `last_ok_at`, `last_error` |
| `PUT /api/bots/{n}/channels/telegram` | Connect `{"token", "take_over"?, "owner_user_id"?, "chats"?, "ops"?, "options"?}`: `pairing` with `pair_url` and `expires_at`, or `active` with IDs |
| `PATCH /api/bots/{n}/channels/telegram` | `enabled`, `ops`, `options`, or `token` (same Telegram bot unless `new_bot`) |
| `POST /api/bots/{n}/channels/telegram/pair` | A new pairing code |
| `DELETE /api/bots/{n}/channels/telegram` | Disconnect |
| `GET /api/bots/{n}/channels/telegram/events` | The channel's audit log (connect, pair, set, disable, enable, rotate, import, error, delete) |
| `GET /api/owner/identities`, `DELETE /api/owner/identities/telegram` | Show or reset the install's owner |

## Moving from `[telegram]` in config.toml

Earlier releases configured Telegram in the server config (`[telegram]`
with `owner_user_id` and `[[telegram.bot]]` entries). This release no
longer reads it: a config with `[telegram]` fails to load, and the server
does not start, with an error that says how to move on. Either:

- Import it with the previous release: start that release's server once
  (it imports the section into the database at startup) or run its
  `server import-channels` command (`--dry-run` to see the plan first). Then
  check `axe bot channel telegram status` shows your bots `active`.
- Or connect each bot again with `axe bot channel telegram connect`
  ([Scripted installs](#scripted-installs) keeps the same owner and chats).

Then remove `[telegram]` and the token files, and upgrade.

The Bot API base URL and the long-poll timeout are not settings: a test
stub sets `$AXE_TELEGRAM_API_BASE` (and `$AXE_TELEGRAM_POLL_TIMEOUT`,
1-50 s, default 30) on the server.
