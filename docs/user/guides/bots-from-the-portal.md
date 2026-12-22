---
title: "Bots and Telegram from the portal"
description: "Create a bot, edit its basics, connect its Telegram channel and read its wakes and runs by context in the web portal."
---

Paths in `web/` unless noted.

The web portal creates bots and manages each bot's Telegram channel with no
CLI and no config edit (store doc
`harvis/docs/decisions/axe-channels-and-cloud-login.md` §3.4.1, §3.4.8).
`axe mono` on loopback needs no sign-in; otherwise sign in once per browser
with `axe web login-link`.

## Create a bot

On **Bots**, press **New bot** (`components/dashboard/new-bot.tsx`): a
dialog (Esc or **Cancel** closes it) for a
name (lowercase letters, digits and `-`) and a runtime, and optionally a
label and an identity. With several nodes it first asks for the node the
bot lives on. The runtime list is that node's runtimes, the first
ready one chosen; with none ready, the runtime step is inside the dialog:
add a runtime of any tool, install its CLI and log in, as in **Settings** → **Runtimes**
([Runtimes from the portal](runtimes-from-the-portal.md)), and the dialog
picks the runtime once it is ready. A bot on a runtime that is not logged
in yet waits for it. The new bot wakes once
and opens on its **Settings** tab.

## A bot's Settings tab

`components/dashboard/bot-settings.tsx`:

- **Telegram**, one card through the channel's states:
  - *Not connected*: BotFather's three steps and a password field for the
    token. **Connect** checks it with Telegram and stores it sealed; the
    token is never shown again. A token whose bot delivers to a webhook is
    refused with a **Take over the webhook and connect** button.
  - *Pairing*: the one-use link (`https://t.me/<bot>?start=<code>`, 10
    minutes) and its QR code. Open it on your phone and tap **Start**; the
    card turns **Active** by itself. The first account to pair becomes the
    owner of this axe ([Telegram](telegram.md)). **New link** makes another.
  - *Active*: the `@handle`, the owner, the chats, and the options
    **Ops bot** and **Activity line** (`thinking_activity`); **Re-pair**, **Disable**, **Replace token** and
    **Disconnect…** (confirmed; message history stays).
  - *Disabled*: **Enable**, **Replace token**, **Disconnect…**.
  - *Error*: the reason and its one fix: **Replace token** for an
    unreadable, missing or revoked token, **Take over the webhook**, or
    **Retry** (for another poller on the same token, once it is stopped).
- **Archive**: **Archive…** asks in a dialog first (Esc or **Keep** backs
  out; a refusal, such as open work the bot still owns, shows in the
  dialog); **Unarchive** needs no confirm. The outcome shows as a
  notification. See [Archiving a bot](../primitives/bot.md#archiving-a-bot).
- **Placement**, with two nodes or more: a bot on one node can move to
  another, with a runtime check on the target first; a bot allowed on
  several nodes shows them read only ([Moving a
  bot](nodes-from-the-portal.md#moving-a-bot)).
- **Runtime**: the bot's runtime, saved with `PATCH /api/bots/{name}`
  (changing it starts a fresh session; refused while a run is live). Labels,
  identity and conduct show on the bot page and change through the CLI or
  API.

The bots list shows each bot's Telegram `@handle`, with its state when it is
not active (`GET /api/bots` `telegram`), and, when the bots live on two
nodes or more, each bot's node with filter pills.

## A bot's Wakes and Runs tabs

`components/dashboard/bots.tsx`, read-only. A **Context** filter (All
contexts, then each of the bot's [contexts](../primitives/bot.md#contexts)
by name: *Owner Telegram chat*, *Background*, *Bot chat with hlab-admin*) is kept
in the URL (`?context=<key>`) and filters on the server, so a quiet context
is not cut short by the read limit. Each wake and each run shows its context.

A wake row shows its kind, due time, context, sender and delivery, then a
one-line summary that wraps (three lines, then **Show more**):
`lib/wake-summary.ts`. Message text, files and owner notes not sent from
the portal stay out of it (`redact_wakes` in `crates/axe-service/src/bot_ops.rs`),
so those rows are summarised from metadata: *Photo from the owner · message
#12*, *Pressed button t12_a on message #15*, *Text message from hlab-admin ·
chat 1 · message #3*, *Note from the owner (its text stays in Telegram)*. A
wake sent from the portal (a doc comment's **Ask a bot**) shows its note.

## Settings → Owner

**Settings** (`components/dashboard/settings.tsx`) shows the install's
owner: the Telegram account the first pairing set, and **Reset owner…**
(`DELETE /api/owner/identities/telegram`, confirmed in a dialog, the outcome
a notification), after which the next pairing sets a new owner.

## Portal writes

Each action is a portal write: the read session's cookie, from the
server's own pages only (`portal_write` and `same_origin` in
`crates/axe-server/src/server.rs`), recorded as the owner. A write from
another site, or with no `Origin`, gets 401. The allowed routes are the
list in `portal_write`; a `PATCH /api/bots/{name}` body must pass
`runtime_only_edit` or `move_only_edit`.
