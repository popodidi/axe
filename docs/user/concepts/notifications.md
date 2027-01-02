---
title: "Subscriptions and notifications"
description: "One subscription primitive for the owner and every bot: a bot's matches wake it, the owner's write notifications that Axe Desktop and other surfaces show once."
---

Paths in `crates/axe-core/src/`, `crates/axe-server/src/` or `crates/axe/src/` (a file is in one) unless noted.

A subscription belongs to a principal: `owner` or `bot:<name>`
(`subscriptions` table, `bot.rs` `SUBSCRIPTIONS`). One engine
(`subscription.rs`) decides who hears each event; delivery differs only at
the end:

- A **bot's** match wakes it (`bot_feed`, `bot_wakes`), as
  [`axe bot subscribe`](../primitives/bot.md) sets it up.
- The **owner's** match writes one **notification** (`notification.rs`): a
  durable record (`kind`, `source_ref`, `origin_channel`, `title`, `body`,
  `severity`, `created_at`, `read_at`) that surfaces such as Axe Desktop
  show. A notification is not a chat message and not a wake.

## The owner's subscriptions

Each names one target and the events that notify (an empty list mutes the
target):

| Target | Events | Default on creation |
|---|---|---|
| `--all`, `--label L` | task events (`new`, `pending`, `blocked`, `escalated`, `done`), plus service and routine events | `escalated` |
| `--task ID` (dropped when the task is done) | task events | `done,escalated,blocked` |
| `--service NAME`, `--all-services` | `started`, `stopped`, `failed`, `crash_loop`, `run_finished` | `failed,crash_loop` |
| `--routine ID`, `--all-routines` | `fired`, `failed` | `failed` |
| `--chat ID`, `--all-chats` | `message` (a bot's message in a chat you are in), `mention` (one that names `@owner` or replies to you), `observed` (a message between two bots you only read) | `message` |
| `--bot NAME` | the same chat events, for that bot's messages | `message` |

The most specific target decides, as for bots: a task watch, then a label,
then all; one service or routine, then every one of its kind, then a label,
then all; one chat (a thread, then its parent chat), then the sender bot,
then every chat. So `--bot ci --events mention` keeps a chatty bot quiet
unless it names you, under `--all-chats`.

```sh
axe subscription set --all                      # escalations
axe subscription set --all-chats --events message,mention
axe subscription set --bot ci --events mention
axe subscription set --all-services             # failures
axe subscription list
axe subscription rm --bot ci
```

`axe subscription` acts on your own subscriptions; `--principal owner` or
`--principal bot:<name>` names another. A bot's take the same events as
`axe bot subscribe --wake` and need `--why`; chat and bot targets are the
owner's only (a bot hears its chats as a member).

Your own actions never notify you: acting on a task (as the owner) reads its
notifications instead. A task that goes on without you, because a bot resumed
it, reads its escalation too: nothing is left to answer.

The notification of an escalated task says what it asks: the task's title,
then its question. `data.question` has up to 600 characters of it.

## Reading, once for every surface

Reading a notification on any surface sets its `read_at` once on the
server, and every other surface hears it:

- Desktop marks one read when you open it.
- Reading a chat (your read cursor moves past the message) or replying in it
  reads that chat's notifications up to there.
- `POST /api/notifications/{id}/read`, or `POST /api/notifications/read`
  with `ids`, `all: true` or a `source` (`task:12`, `chat:4`).

A surface never echoes an event back to where it came from: each
notification records its `origin_channel` (`axe_chat:<chat>`, empty for a
task, service or routine event).

## The Inbox

The Inbox is the same log as one row per thing: a task that escalated twice, or
a chat with ten new messages, is one row. It is the owner's alone; a bot or a
task run gets a 403.

```sh
axe inbox list                    # new first, then earlier; * marks what is new or waits
axe inbox show service:feed       # one thing's events, newest first; marks nothing read
axe inbox read chat:4 task:12     # or --all; --upto EVENT leaves what came later new
axe inbox unread chat:4           # its newest event is new again
axe inbox archive chat:4 task:12  # put away, read; --upto as above
axe inbox list --archived         # what you put away
axe inbox unarchive chat:4        # bring it back
```

| Group | Thing | Its events |
|---|---|---|
| `task:12`, `service:feed`, `routine:3` | as named | what you [subscribe to](#the-owners-subscriptions) |
| `chat:4` | a chat or a thread, also one between two bots | messages, mentions |
| `node:<id>`, `runtime:<node>:<name>` | a node, a runtime on it | [server notices](#server-notices) |
| `server` | the server itself | every other server notice |

- **Reading, once for every surface.** Desktop and the phone app share the
  same Inbox list, order, count and unfolding stacks: opening an item marks it
  read on the server, and opening a chat or thread jumps to the first new
  message (or the chosen event in a stack). On the phone, the Inbox tab keeps
  its copy in the local store so it shows at once on opening and without a
  connection; on an older server without the `inbox` capability, the tab says
  the server needs an update. Swipe right to archive (with a 5-second Undo),
  swipe left to mark read or unread, hold a row for the same actions in words,
  or use Unread and Archive in an open item's header. Open **Archived** from
  the Inbox menu and swipe left to move a row back.

- **Order.** What is new and what waits for you, newest first (at most 200),
  then 50 earlier groups at a time. `count` is the number of things with news,
  not of events.
- **Waiting for you** is an escalated task, or a runtime that needs a login. It
  stays on top until that is settled, also after you read it. The server asks
  the task or the runtime each time. After a restart it knows a runtime's state
  once the runtime's node reports again.
- **Reading** names the newest event you saw (`upto`); what came after it stays
  new. Reading a chat's group moves your read cursor in that chat as well. In a
  chat between two bots you have none, so only the events are read.
- **Marking unread** makes the newest event of a group new again. A chat's read
  cursor goes back to just before that message. Telegram does not repeat what you
  have seen.
- **Archiving** takes a group out of the Inbox up to the newest event you saw
  (`upto`) and reads it, also one that waits for you. When something new happens,
  the group is back with only the new events; the older ones stay in the archive.
  Bringing a group back leaves it read. An app undoes an archive by sending its
  answer back: what was new is new again, and a chat's read cursor is where it
  was, unless you read on in the chat meanwhile.
- **In Axe Desktop.** In full chat, the side panel switches between **Bots** and
  **Inbox** with its count of new things (hidden when connected to an older server
  without the `inbox` capability). The panel widens while Inbox is open (380 px by
  default, draggable and remembered per profile) and yields first when the window
  narrows; **Bots** keeps its own width. Clicking a row opens the chat, thread
  beside its bot's chat, or native preview modal (tasks with the escalation's
  question on top; services with state, what happened and the last 100 log lines;
  routines with schedule, last runs and the task they are about; server notices
  with their full text and clickable links — each linking to its bot's chat);
  Cmd+click opens a canvas pane. Arrows, `J`/`K`, `Enter` and `Esc` navigate
  the list whenever focus is not in a message box. Press `E` to archive and move
  to the next item (opening it if an Inbox item is open, including while a
  preview opened from Inbox has focus), `U` to mark unread and close the open
  item, and `Cmd+Z` (`Ctrl+Z` on Linux/Windows) or the 5-second **Undo** toast
  to undo step by step. Hover or focus a row for its read/unread and archive
  buttons, right-click for the row menu, and use the **Archived** button in the
  Inbox header to inspect archived items and move them back. A thing with several
  events appears as a small stack: click the icon stack or its count pill (or
  press `Right` / `Left`) to unfold and fold it in place without marking anything
  read, showing the newest five events and loading 20 more at a time. Clicking
  the row's words still opens the thing; clicking an event opens it at that
  event (a chat jumps to and marks the message, loading older history if needed,
  a task opens its **Events** tab, and a service highlights the matching log
  line). Read and archive always act on the whole group. A quiet strip at
  the bottom shows which bots are working. Side chat carries the same
  **Bots | Inbox** switch in its header: switching back to **Bots** restores the
  chat you had, at the same scroll spot, with your draft. **Cmd+K** (`Ctrl+K`
  on Linux/Windows) lists **Inbox** and opens it from side chat or while the chat
  is hidden. The menu bar and Dock show the same Inbox count (things, not
  messages; against an older server they count as before), and the menu bar
  lists the newest Inbox items plus **Open Inbox**. Clicking a Desktop banner
  opens the chat or preview as before without switching the panel, and marks the
  whole Inbox group read. Over remote control (`axe rc`), `inbox.open` (with
  optional `group` and `event`) and `inbox.close` open or close the Inbox, and
  `inbox.state` (owner only) reads its state; an item opened over remote control
  stays unread until you use the window.
- **A muted chat** has no group while it is muted.
- **A service's** row adds its failures up (`failures`): one event can report
  several. When it runs again, its news stays and its `state` says `running`. The
  notice that it keeps crashing joins the same row.

- **Old events go by themselves:** 90 days after you read or archived them, or a
  year after they came if you never did. What still waits for you stays, and so
  does what you marked unread. The chat or task itself is not touched.

[Server notices](#server-notices) are in the Inbox wherever they are delivered,
also when Telegram is not set up. Sign-in links are not.

## Server notices

In Axe Desktop, open **Settings → Profile → Notification Rules → Delivery**.
Under **Server notices**, choose **Axe Desktop**, **Telegram** or **Both**.
The default is **Telegram**, including after an upgrade. The choice applies
to the owner on this server, independently of chat and work subscriptions.

- **Axe Desktop** writes directly to the owner's notification log. No Telegram
  bot is needed. Open a runtime notice to go to **Runtimes** and log in or
  retry. When the runtime recovers, the server marks the warning read and
  Desktop closes its banner. A nearly-out warning appears once per runtime,
  node and quota window. Repeated node status reports leave one unread
  notice per node.
- **Telegram** sends messages and interactive runtime cards. In axe the notice is
  only in the [Inbox](#the-inbox): it raises no banner, and `/api/notifications`
  does not list it.
  **Both** sends to each destination immediately. The unread fallback below
  never sends a second copy of a server notice.

This covers node outages, recovery and conflicts, runtime health and quota,
refused access, permission changes and other server alerts. A login started
in Telegram still gets its result in that chat. Telegram sign-in links and
sealed forms stay there too.

Read the owner's `desktop` entry with `GET /api/notification-sinks`.
Its `config.server_notices` is `desktop`, `telegram` or `both`. To change
only this choice, send the following JSON to `POST /api/notification-sinks`.

```json
{"sink":"desktop","config":{"server_notices":"desktop"}}
```

## Telegram fallback

Telegram is an optional delivery subscriber for when you are away from
Desktop. Turn it on with the bot that should send, which must already be
allowed to write to your private chat (`axe bot channel telegram connect
... --owner`):

```sh
curl -X POST "$AXE_SERVER/api/notification-sinks" -H "Authorization: Bearer $KEY" \
  -d '{"sink":"telegram","enabled":true,"config":{"bot":"atlas","delay_seconds":300}}'
```

A notification still unread after `delay_seconds` (default 300, at most
86400; 0 sends at once) goes to your private chat as its title and body,
checked about every 15 seconds (`crates/axe-telegram/src/telegram.rs`,
`notify_loop`). Read on Desktop or elsewhere first, it never goes. Turning
the subscriber off drops what is still waiting. An event that came from
Telegram is never sent back there. Each delivery's outcome (`sent`, `read`,
`disabled`, `failed: ...`) is kept in `notification_deliveries`.

## Access

Subscriptions, notifications and delivery subscribers are owned work:
the owner reads and changes every principal's; a bot (or a task run, as its
task's owner bot) only its own, or another bot's with `bot.control` on it,
and never the owner's (403).

A bot that asks for remote control of Axe can change the owner's notification
settings there, once the owner allows it: Axe makes the change as the owner's
own app and shows it with **Undo**. See
[Notification settings](../guides/desktop.md#notification-settings-over-remote-control).

## API

| Route | What |
|---|---|
| `GET /api/subscriptions[?principal=]` | `{principal, subscriptions}` |
| `POST /api/subscriptions` | `principal`, one target (`label`, `all`, `task`, `service`, `routine`, `chat`, `bot`), `wake`, `why` (a bot's) |
| `DELETE /api/subscriptions` (legacy `POST /api/subscriptions/remove`) | the same target fields |
| `GET /api/notifications[?principal=&unread=1&after=ID&limit=N]` | `{principal, notifications, cursor: {last, read_seq, unread}}`, newest first (oldest first with `after`) |
| `GET /api/notifications/{id}` | one |
| `POST /api/notifications/{id}/read`, `POST /api/notifications/read` | `{read: [ids]}` |
| `GET /api/inbox[?before=ID&archived=1]` | `{count, groups, next}`; each group: `group`, `kind`, `name`, `new`, `waiting`, `state`, `failures`, its newest five `events` and whether it has `more`. `before` (the answer's `next`): the next earlier groups. `archived=1`: the archive; `count` is still the Inbox's |
| `GET /api/inbox/events?group=G[&before=ID&archived=1]` | `{group, events, next}`, 20 at a time, newest first |
| `POST /api/inbox/read` | `{"group": "chat:4", "upto": ID}` or `{"all": true, "upto": ID}`; answers `{read: [ids]}` |
| `POST /api/inbox/unread` | `{"group": "chat:4"}`; answers `{unread: [ids]}`, empty when it had news already |
| `POST /api/inbox/archive` | `{"group": "chat:4", "upto": ID}`; answers `{group, archived: [ids], read: [ids], mark: {from, to}}`: what it archived, what of it was new, and how far your read cursor in the chat moved |
| `POST /api/inbox/unarchive` | `{"group": "chat:4"}`, or the answer of an archive to undo it; answers `{unarchived: [ids]}` |
| `GET /api/notification-sinks`, `POST /api/notification-sinks` | the delivery subscribers: `desktop` (on unless turned off, owner config includes `server_notices`) and `telegram` (`config`: `bot`, `delay_seconds`) |

The owner's chat stream (`GET /api/chat/ws`, `chat_hub.rs`) carries
notifications too: `hello` names the log's cursor (`notifications: {last,
read_seq, unread}`); `?after_notif=<id>` replays the unread ones after that
id (`"replay": true`) after `ready`; then a `{"type":"notification",...}`
frame for each new one and `{"type":"notification_read","ids":[...],
"read_seq":N}` whenever any is read. With `?topics=1`, and on `/api/stream`, the
topic `inbox` says that the Inbox changed: an event, a read, an archive, or what
one of its things is now. A chat that is unread again comes whole, as
`chat_changed`: a read cursor frame only moves forward. A server with the capability `inbox` has all of this.

## Upgrading

Schema v54 moves every bot subscription to `subscriptions` with its bot,
target, events, batch and context, so bots hear exactly what they heard
before. It is one way: going back to a v53 binary means restoring the
backup taken before the upgrade (`axe backup`).

Schema v69 gives every notification its Inbox group, those already stored too.
A failure stored before the upgrade counts as one, and an older notice that a
service keeps crashing stays in the group `server`.
