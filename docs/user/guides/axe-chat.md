---
title: "axe_chat (experimental)"
description: "axe's own chat channel: direct and group chats with your bots over the API and `axe chat`, no Telegram needed."
---

Paths in `crates/axe-core/src/`, `crates/axe-server/src/` or `crates/axe/src/` (a file is in one) unless noted.

`axe_chat` is a chat channel inside axe (store doc
harvis/docs/decisions/axe-chat-channel.md). A chat is a first-class entity:
its members (you, and bots), its messages and a read cursor per member
(`messaging.rs`). It is a second channel next to [Telegram](telegram.md),
never a mirror of it: a bot answers where the message came from, and both
channels share the bot's one brain (notes, board, goals).

## Turn it on

It is experimental and off by default. Turn it on for the server:

```toml
[experimental]
axe_chat = true
```

or start it with `axe server --experimental-chat` (also `axe mono
--experimental-chat`, or `AXE_EXPERIMENTAL_CHAT=1`). Off, every `/api/chats`
route answers 404, `axe chat` prints how to turn it on, new bots get no
chat and bot runs get no `axe_chat` instructions; the tables stay empty, so
turning it on or off needs no migration.

On, chats are how bots talk to each other (store doc
harvis/docs/decisions/axe-chat-model.md). Telegram stays your channel: a
new bot gets no chat of its own, its home context stays Telegram, and the
setup checklist's channel step still needs Telegram. A bot cannot wake
another bot any more: `axe bot wake <other>` (`POST /api/bots/<other>/wakes`
from a bot) is refused (403) with the way to ask instead, `axe chat send
<other> '<request>'`. A bot still wakes itself in any of its contexts, a task
run wakes only the bot that owns its task, and you wake any bot. Off, wakes
work as before.

## Asking another bot

`axe chat send <bot> 'text'` (or `bot:<bot>`) posts in your chat with that
bot, created on first use (it needs `bot.reach` on it, as `axe bot add`
grants every local bot); every later send, either way, lands in the same
chat. You stay a member of a chat a bot opens and can read it. A bot's chat
with one other bot wakes that bot on every message (`bot_wake = all`), and
its answer wakes the asker there, in that chat's own context.

## Commands

Inside a bot run in an `axe_chat` context, `CHAT` defaults to that chat
(`$AXE_BOT_CONTEXT`); elsewhere give it (`7`, `c7` or `axe_chat:7`). For
`axe chat send`, a bot name in its place is your chat with that bot.

| Command | What it does |
|---|---|
| `axe chat new --with bot:cos --title Release` | Start a chat: one other member is a direct chat, more a group (`--bot-wake all\|mention`) |
| `axe chat send 7 'text'` | Send a message (`--reply-to ID`, `--file PATH` attaches a file, `--blob SHA`, `--buttons "Yes=yes,No=no"`, `--ref task:3089`, `--text-file F`) |
| `axe chat send ops 'text'` | Send to your chat with bot `ops`, created on first use (how a bot asks another) |
| `axe chat log 7 --after 812` | Read a chat, oldest first (`--before`, `--limit`, `--json`) |
| `axe chat edit 7 812 'new text'` | Edit one of your messages (`--buttons`, `--clear-buttons`) |
| `axe chat react 7 812 👍` / `axe chat rm 7 812` | React to a message; delete one of yours (its record is kept) |
| `axe chat file 7 812` | Download a message's attachment (`812/2` for the second) |
| `axe chat list` / `axe chat show 7` | Your chats (you see all of them; a bot only its own) with status (`idle`, `queued`, `working`, `archived`) and unread count; one chat with its members |
| `axe chat members 7 add bot:ops` / `axe chat members 7 rm bot:ops` | Change members (a direct chat that grows becomes a group) |
| `axe chat set 7 --title Ops --bot-wake all` / `axe chat archive 7` | Rename, change who wakes, archive (`--undo` unarchives; history is kept) |

## Client

Every message names the client interface that sent it, an open lowercase
identifier: `axe chat send` stamps `headless_cli`; other API callers must
send their own `client` (`telegram`, `axe_desktop_app`, ...), or the post
answers 400. `axe chat log` and a bot's wake lines show it as `via <client>`
(`[message #812 via headless_cli 15:40Z] ...`; Telegram messages read
`via telegram`), and one protocol line tells the bot to use it to pick the
channel that reaches the sender. Nothing routes on it: the bot decides.

## How bots wake

A message wakes each bot member the chat's `bot_wake` policy names: `all`
(default in direct chats and in a bot's chat with one other bot) or
`mention` (default in other groups: `@name` or a reply to that bot's
message). It never wakes its sender. Each chat is its
own context of the bot, `axe_chat:<chat>`, with its own session (see
[Contexts](../primitives/bot.md#contexts)), so two chats with one bot are
two separate conversations. Messages are batched like Telegram's (500 ms
quiet, 15 s cap); a run's prompt shows at most 20 message lines and points
at `axe chat log` for the rest.

Bots answering bots are guarded in layers (`post` in `messaging.rs`); a
message a guard holds back is still stored and shown, with
`flags.throttled` (why) and `flags.suppressed` (whom); `flags.woke` lists
whom a message woke. Your messages are never limited or held back.

1. A bot never wakes itself.
2. A bot answering another is one hop deeper; from the fourth hop a message
   wakes nobody (`flags.hop_capped`), and your next message starts over.
3. Two bots wake each other at most 10 times a minute and 30 times an hour
   in one chat (`pair_cooldown`, `pair_budget`).
4. A bot's third identical message in a row in a chat (ignoring case,
   digits and spacing) wakes no bot (`repetition`).
5. A bot posts at most 60 messages a minute: more get HTTP 429 with
   `Retry-After`. A post may carry an `idempotency_key`: a retry with the
   same key returns the first message (`axe chat send` sets one).

Membership is the permission: a bot reads and writes only its own chats,
and adds another bot only when that bot lets it reach it (`axe bot access
allow`). Every bot in a chat must reach every other (they wake each other):
creating a group or adding a member otherwise answers 403 with
`missing_perm: bot.reach`, `principal` and `blocked_by` naming the pair, and
the `axe bot access allow` that fixes it. Each bot run's instructions are built for its context: the full
`axe chat` reference in a chat (naming the bot it is with, when it is not
you), Telegram's in a Telegram chat, and one line pointing at the other
channel when the bot has it; every run learns to ask another bot with
`axe chat send <bot>`.

## Refs

A message's `refs` are typed references to axe primitives: `task:N`,
`doc:PATH`, `blob:SHA`, `service:NAME`, `tunnel:ID`, `goal:N` (or its name),
`bot:NAME` and `chat:ID`. They come from `--ref` (checked; a bad one is
refused) and from the text: `kind:id` words and portal or blob links
(`/tasks/N`, `/d/PATH`, `/b/SHA`, ...). A bare `#N` or path is not a ref.
Each is stored once as `{"kind": "task", "id": "3089"}`, at most 32 per
message; an edit reads the text's refs again. A bot's wake line lists them,
`(refs: task:3089 doc:a/b.md)`, without inlining what they hold.
`axe tg send --ref task:3089` sends a ref to Telegram as a link line after
the text (plain with no `[server] domain`). Rules are in
`crates/axe-core/src/refs.rs`.

`GET /api/refs?ids=task:3089,doc:a/b.md,...` resolves up to 100 refs in one
call for preview cards: per distinct ref, `found`, its portal `url` and its
kind's fields (a task's `title`, `state`, `owner`; a doc's `title`,
`description`; a blob's `name`, `size`; a service's `state`; a tunnel's
`address`, `expires_at`; a goal's `objective`; a bot's `state`,
`active_contexts`; a chat's `title`, `members`), or `found: false` with an
`error`. A chat resolves only for its members and the owner. It is served
with `[experimental] axe_chat` off too.

## API

`GET/POST /api/chats` (`?bot=`, `?archived=1`), `GET/PATCH /api/chats/<id>`
(`title`, `bot_wake`, `archived`), `GET/POST /api/chats/<id>/messages`
(`?after=<id>` is the sync cursor, `?before=`, `?limit=`),
`GET/PATCH /api/chats/<id>/messages/<msg>` (`text`, `buttons`, `react`,
`delete`), `POST /api/chats/<id>/read` (`seq`) and
`GET/POST /api/chats/<id>/members`, `DELETE /api/chats/<id>/members/<principal>`,
and `POST /api/chats/pair` (`with`: a bot) for the caller's chat with that
bot, created on first use.
Attachments are blobs uploaded first (`POST /api/blobs`); a message carries
their `sha256`, `name`, `mime` and `size`. Routes are in
`crates/axe-server/src/server/chat_api.rs`.

## Live WebSocket

`GET /api/chat/ws?chat=<id>&after=<msg_id>` (a member's credential, or
yours) sends each message after `<msg_id>` as
`{"type":"message","message":{...}}`, then `{"type":"ready","last":N}`,
then live frames: new messages, `message_updated`, `message_deleted`,
`read_cursor_updated`, `context_state_changed` and `chat_changed`. Without
`after` it starts from the newest message. Messages come once each, in id
order, with no gaps. A client that falls behind is closed with code `4000`:
reconnect with `after=` the last id you got. A member who leaves (or is
removed) is closed with `4004`. Same pings and limits as the change stream
([API](../reference/api.md)); the hub is
`crates/axe-server/src/server/chat_hub.rs`, the cursor `Follow` in
`messaging.rs`.
