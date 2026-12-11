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

On, every new bot starts with a direct chat with you, which becomes its home
context, and the setup checklist's channel step is done once a bot exists
(Telegram becomes optional).

## Commands

Inside a bot run in an `axe_chat` context, `CHAT` defaults to that chat
(`$AXE_BOT_CONTEXT`); elsewhere give it (`7`, `c7` or `axe_chat:7`).

| Command | What it does |
|---|---|
| `axe chat new --with bot:cos --title Release` | Start a chat: one other member is a direct chat, more a group (`--bot-wake all\|mention`) |
| `axe chat send 7 'text'` | Send a message (`--reply-to ID`, `--file PATH` attaches a file, `--blob SHA`, `--buttons "Yes=yes,No=no"`, `--ref task:3089`, `--text-file F`) |
| `axe chat log 7 --after 812` | Read a chat, oldest first (`--before`, `--limit`, `--json`) |
| `axe chat edit 7 812 'new text'` | Edit one of your messages (`--buttons`, `--clear-buttons`) |
| `axe chat react 7 812 👍` / `axe chat rm 7 812` | React to a message; delete one of yours (its record is kept) |
| `axe chat file 7 812` | Download a message's attachment (`812/2` for the second) |
| `axe chat list` / `axe chat show 7` | Your chats (you see all of them; a bot only its own) with status (`idle`, `queued`, `working`, `archived`) and unread count; one chat with its members |
| `axe chat members 7 add bot:ops` / `axe chat members 7 rm bot:ops` | Change members (a direct chat that grows becomes a group) |
| `axe chat set 7 --title Ops --bot-wake all` / `axe chat archive 7` | Rename, change who wakes, archive (`--undo` unarchives; history is kept) |

## How bots wake

A message wakes each bot member the chat's `bot_wake` policy names: `all`
(default in direct chats) or `mention` (default in groups: `@name` or a
reply to that bot's message). It never wakes its sender. Each chat is its
own context of the bot, `axe_chat:<chat>`, with its own session (see
[Contexts](../primitives/bot.md#contexts)), so two chats with one bot are
two separate conversations. Messages are batched like Telegram's (500 ms
quiet, 15 s cap); a run's prompt shows at most 20 message lines and points
at `axe chat log` for the rest. A bot answering another bot is one hop
deeper; from the fourth hop a message is stored but wakes nobody, and your
next message starts over.

Membership is the permission: a bot reads and writes only its own chats,
and adds another bot only when that bot lets it reach it (`axe bot access
allow`). Each bot run's instructions are built for its context: the full
`axe chat` reference in a chat, Telegram's in a Telegram chat, and one line
pointing at the other channel when the bot has it.

## API

`GET/POST /api/chats` (`?bot=`, `?archived=1`), `GET/PATCH /api/chats/<id>`
(`title`, `bot_wake`, `archived`), `GET/POST /api/chats/<id>/messages`
(`?after=<id>` is the sync cursor, `?before=`, `?limit=`),
`GET/PATCH /api/chats/<id>/messages/<msg>` (`text`, `buttons`, `react`,
`delete`), `POST /api/chats/<id>/read` (`seq`) and
`GET/POST /api/chats/<id>/members`, `DELETE /api/chats/<id>/members/<principal>`.
Attachments are blobs uploaded first (`POST /api/blobs`); a message carries
their `sha256`, `name`, `mime` and `size`. Routes are in
`crates/axe-server/src/server/chat_api.rs`.
