---
title: "axe_chat"
description: "axe's own chat channel: direct chats and one-layer threads with your bots over the API and `axe chat`, no Telegram needed."
---

Paths in `crates/axe-core/src/`, `crates/axe-server/src/` or `crates/axe/src/` (a file is in one) unless noted.

`axe_chat` is a chat channel inside axe. A chat is a first-class entity:
its members (you, and bots), its messages and a read cursor per member
(`messaging.rs`). It is a second channel next to [Telegram](telegram.md),
never a mirror of it: a bot answers where the message came from, and both
channels share the bot's one brain (notes, board, goals).

## Chats and wakes

It is always on. Chats are how bots talk to each other. Telegram stays your channel: a
new bot gets no chat of its own, and the setup checklist's channel step still
needs Telegram. A bot cannot wake another bot: `axe bot wake <other>` (`POST /api/bots/<other>/wakes`
from a bot) is refused (403) with the way to ask instead, `axe chat send
<other> '<request>'`. A bot still wakes itself in any of its contexts, a task
run wakes only the bot that owns its task, and you wake any bot.

## Asking another bot

`axe chat send <bot> 'text'` (or `bot:<bot>`) posts in your chat with that
bot, created on first use (it needs `bot.reach` on it, as `axe bot add`
grants every local bot); every later send, either way, lands in the same
chat. A chat has two members: a bot's chat with another bot is a `direct`
chat of the two, without you. You read it (`axe chat log`, the API and the
socket show it to you as to its members) and cannot post in it (403). It
wakes the other bot on every message (`bot_wake = all`), and its answer
wakes the asker there, in that chat's own context.

## Chats on a wide screen

In the phone app, open a thread on a tablet or unfolded phone to read it beside
its chat. In a wider window the **Bots** list stays on the left. Narrow the
window to read one conversation at a time. Each message box keeps its draft.
Opening a thread keeps your place in the chat. Back closes the thread, then
leaves the chat. It skips earlier choices made in the same pane.

Drag the divider to give either side more room. The app remembers the split
on this device. Double-tap the divider to reset it. With VoiceOver or TalkBack,
adjust **Bots list width** or **Thread width**.

On iPhone Duo, when the time and battery run down the side and there’s room
below them, **Search** moves there. In a chat or thread, tap **Threads** above
it to see all the chat’s threads. A dot means there are unread replies.
VoiceOver reads the count.

## Threads

A plain message (`axe chat send 7 'text'`) suits ordinary conversation. A
reply stays in its chat: `axe chat send --reply-to 812 7 'text'` (or
Desktop's **Reply**) quotes message 812 of the same chat (`reply_to`; a
message of another chat is a 404) when targeting a specific earlier message
helps, and Desktop shows the quote above the reply. A thread moves a topic
with its own sustained follow-ups out of the main chat instead.

A thread is a chat off one message of a direct chat: `POST
/api/chats/<id>/messages/<msg>/thread` (optional JSON body `{"title": "..."}`
when creating) opens it on first use (201) and returns the same active one after
(200, without overwriting an existing title). It has its parent's members, wakes its
bots on every message, and is its own context of each bot
(`axe_chat:<thread>`): a separate session, whose wake lines name the thread
and its root message (`[message #820 re #812 in thread 9 ...]`, with the
root's first words). `axe chat send --thread 812 'text'` posts in the thread
on message 812 (opening it on first use; pass `--thread-title 'Short title'`
to name a new thread on creation). To post a new root message and immediately
open its thread in one atomic operation (waking bots only in the new thread
context, never in the parent chat), use `axe chat send --new-thread 7 'text'`
(optional `--thread-title 'Short title'`, or `POST /api/chats/<id>/threads`
returning `{"message": ..., "thread": ...}`). In Axe (macOS) that is `/thread`
before the message; on the phone, the thread button in the message box, or
`/thread` too. `axe chat log` marks a message
that has an active thread (`[thread 9: 3 replies]`) and `axe chat log 9` reads it.
A thread opened without a title takes the first 80 characters of its root
message and is marked untitled (`policy.title_auto: true` on the chat). A bot
woken there that may rename it gets `Untitled thread 9: name it in 2-5 words
with axe chat set 9 --title '...'` in its run prompt, so its first reply
names the thread. Any explicit title (on creation, or `axe chat set --title`
by the owner or a bot, from Desktop too) clears the mark, so a bot names a
thread at most once and never overwrites a title someone set.
Archiving a thread (`axe chat archive 9` or `PATCH /api/chats/9` with
`{"archived": true}`) keeps its history readable (`axe chat list --archived`,
`axe chat show 9`, `axe chat log 9`), hides it from normal lists, counts,
search, and parent thread pills, and rejects new messages, button presses, or
`--thread` shortcuts until explicitly unarchived (`axe chat archive --undo 9`). A
bot's protocol in a chat (axe_chat only; Telegram has no threads) leaves
when to its judgement: open a thread for a topic with its own follow-ups (a
request that became a task, a doc, a long investigation) and keep the main
chat for short answers and decisions; its conduct overrides. Threads are one layer: a thread
on a thread, or on any chat that is not `direct`, is a 400. Opening one is a
write (members only); an existing one is given to its members and to you.
A parent's messages carry `thread: {chat_id, reply_count, last_at,
unread}` when they have one the reader is in. Desktop creates a thread with its first
message (Reply in thread is a draft until then) and treats an opened thread
with no message as none; `axe chat prune` lists such empty threads and the
owner's `axe chat prune --apply` deletes them (`GET` and `DELETE
/api/chats/empty-threads`, `iam.admin`). Group chats are disabled: a chat with two
other members, or a third member, is a 400.

On the phone, hold a thread in the list or tap its title to **Rename** or
**Archive** it. The archive button beside **Search** on the home screen opens
**Archived**, with chats and threads from all bots. When Search is beside the
time on iPhone Duo, the button is above the Bots list. Hold a row there or open
it and tap its title to **Unarchive** it. To see archived threads of just one
chat, turn on **Include archived** in **All threads**.

## Send photos and files from the phone

In the phone app, **+** in the message box opens a small sheet:

| | What it does |
|---|---|
| **Photos** | Opens the phone's own photo picker, newest first. Choose one or several |
| **Camera** | Takes a picture |
| **Files** | Opens the phone's own file picker, for any kind of file |

A picture you copied elsewhere pastes into the message box: hold your finger on
the box and tap **Paste**. A pasted text of 4,000 characters or more becomes a
file, as in the Mac app; tap **Show in text field** on it to have it as text.

What you added stands above the text, with **✕** to take it out again. It uploads
at once. If you tap **Send** before that is done, the message is sent as soon as it
is; changing the message calls that off. An upload that fails says why, and
**Retry** sends the same file again. One the connection cut goes on by itself.
Attachments stay with the draft like its text, also when the app was closed. A
message needs no text when it has an attachment.

A message takes at most 10 attachments, as in the Mac app, each as large as the
server takes: 1 GiB, unless yours is set up otherwise.

**Where a photo was taken is removed.** Before the upload the app takes the
place, the time and the camera's details out of every JPEG, PNG and WebP picture,
from wherever you add it. The picture itself is not changed. A photo in the
iPhone's HEIC form, or another form that bots and the Mac app cannot show, becomes
a JPEG. GIFs and all other files are sent exactly as they are, so a video or a
raw photo from **Files** still says where it was taken.

The app has no access to your photo library: it gets only the photos you choose.
Only the camera needs a permission, and the phone asks for it the first time you tap
**Camera**. If you refused it, tap **Open Settings** above the message box and
allow it there; photos and files work without it.

## Send from a keyboard on the phone

With the cursor in the message box, press **Command+Return** on iPhone or iPad
or **Ctrl+Enter** on Android to send. This works in a chat, in a thread and
when starting a thread. When you edit a sent message, the shortcut saves it.
Return alone starts a new line. If you are choosing characters, finish that
first, then press the shortcut.

## Dictate on the phone

In the phone app, the microphone in the message box writes down what you say.

1. Tap the microphone. The first time, the phone asks to allow it, and an
   iPhone before iOS 26 also asks about speech recognition.
2. Speak. The words appear where the cursor is, in gray italics while they may
   still change. A level meter shows that the phone hears you, and what you
   typed stays.
3. **Stop** leaves the words as text to edit. **Send** waits for the last words
   and sends the text. **✕** drops the words.

A message has only text, never a recording, and nothing is sent before you tap
**Send**. A call, a locked screen, another app or leaving the chat stops the
microphone and keeps the words in the draft. After a minute without a word it
stops by itself.

**Your voice stays on the phone.** The app uses only speech recognition that
works on the phone itself, and never an online service instead. That needs:

| | Needs |
|---|---|
| iPhone | A language that iOS recognizes without the network |
| Android | Android 12 or later, with on-device speech recognition |

Without it the app says so, and you can type as before. It listens in the
phone's language. Tap the language beside the meter to choose another.

On **iOS 26 or later**, you can also choose a language the iPhone can download.
If your language is missing, tap **Choose a language** above the message box.
Tap **Download** to get the speech model from Apple. You can cancel and try
again. When it is ready, tap the microphone to start. To give up the space,
choose **Release** in the language menu. iOS decides when to remove files
that other apps may also use.

The languages depend on the phone. For Mandarin, choose **Chinese (Taiwan)**
or **Chinese (China mainland)**. For Cantonese, choose **Cantonese (Hong Kong)**.
With Traditional Chinese or Taiwan set on the iPhone, Mandarin gives Traditional
characters.

On Android 13 or later, a language the phone can fetch has a **Download**
button. Android 12 does not list languages, so there it is always the phone's.

If you refused the microphone, tap **Open Settings** above the message box and allow
it for Axe.

## Offline on the phone

The phone app keeps a local copy of the chats, messages, tasks, docs, blobs (up
to 50 MB each), widgets, bots and nodes you opened, plus pinned items, so it
opens with your data even in airplane mode. Anything never opened says **Not
saved on this device**.

Returning to the app opens the chat socket straight away with the saved server
facts and downloads only what changed since last time. On Wi-Fi, while the app
is in front and after what is on screen has loaded, it also fetches ahead the
newest messages of recent chats and the docs and files up to 5 MB in them;
fetching ahead never runs on mobile data and stops immediately when the app
leaves the front or the network becomes metered.

Text is kept in the app's own folder (out of phone backups) up to 200 MB, and
files in the system's cache folder up to 1 GB (never over 10% of free space),
oldest use removed first. API keys, sealed form contents, run logs and search
results are never stored. Open **Server** to see **Saved on this device** and
**Clear** the cached copy without removing unsent messages or drafts.
**Disconnect** or a revoked key removes all stored data and files from the phone.

## Commands

Inside a bot run in an `axe_chat` context, `CHAT` defaults to that chat
(`$AXE_BOT_CONTEXT`); elsewhere give it (`7`, `c7` or `axe_chat:7`). For
`axe chat send`, a bot name in its place is your chat with that bot.

| Command | What it does |
|---|---|
| `axe chat new --with bot:atlas --title Release` | Start a direct chat with one other member (`--bot-wake all\|mention`; two or more is refused: groups are disabled) |
| `axe chat send 7 'text'` | Send a message (`--reply-to ID`, `--text-file PATH` reads the message from a file, `--file PATH` attaches it, `--blob SHA`, `--buttons "Yes=yes,No=no"`, `--ref task:3089`, `--long`: [Long messages](#long-messages)) |
| `axe chat send --thread 812 7 'text'` | Post in the thread on message 812 of chat 7, opened on first use (`--thread-title TITLE` names a new thread; [Threads](#threads)) |
| `axe chat send --new-thread 7 'text'` | Atomically post a root message in direct chat 7, open its thread, and wake bots only in the thread (`--thread-title TITLE` optional) |
| `axe chat send ops 'text'` | Send to your chat with bot `ops`, created on first use (how a bot asks another) |
| `axe chat log 7 --after 812` | Read a chat, oldest first (`--before`, `--limit`, `--json`); a line starting with `  \| ` continues the message above it |
| `axe chat edit 7 812 'new text'` | Edit one of your messages (`--buttons`, `--clear-buttons`, `--long`; with a button flag, the text is optional: `axe chat edit 7 812 --clear-buttons`). Two values are `ID TEXT` (`axe chat edit 812 'new text'` in an `axe_chat` run), or `CHAT ID` with a button flag when the second is a number |
| `axe chat react 7 812 👍` / `axe chat rm 7 812` | React to a message; delete one of yours (its record is kept) |
| `axe chat file 7 812` | Download a message's attachment (`812/2` for the second) |
| `axe chat list` / `axe chat show 7` | Your chats (you see all of them; a bot only its own) with status (`idle`, `queued`, `working`, `archived`) and unread count; one chat with its members |
| `axe chat members 7 add bot:ops` / `axe chat members 7 rm bot:ops` | Change members (a chat keeps at most two) |
| `axe chat set 7 --title Ops --bot-wake all` / `axe chat archive 7` | Rename, change who wakes, archive (`--undo` unarchives; history is kept); a bot may rename and archive/unarchive its own owner direct chat and its threads |
| `axe chat prune` | List threads nobody wrote in (opened, no message, no bot context); `--apply` deletes them (owner only), `--json` |

## Text files

Use `axe chat send 7 --text-file notes.md` to send the contents as the message.
To attach the file, use `axe chat send 7 'Meeting notes' --file notes.md`.
Bots and task runs must add a line of text when the only attachments are
`.md`, `.markdown` or `.txt` files passed with `--file` (any case).

## Long messages

A bot's text to the owner has at most 700 characters. `axe chat send` and
`axe chat edit` refuse a longer one, send nothing and tell the bot to shorten
it. With `--long` it goes out: for when you asked for detail. Messages between
bots, your own messages and attached files have no such limit
(`check_length` in `crates/axe/src/cli.rs`).

## Client

Every message names the client interface that sent it, an open lowercase
identifier: `axe chat send` stamps `headless_cli`; other API callers must
send their own `client` (`telegram`, `axe_desktop_app`, ...), or the post
answers 400. A client may also send its build version as `client_version`
(optional, printable ASCII, at most 64 bytes): `axe chat send` sends its
`axe --version`, Axe Desktop its app version, the portal the server's.
`axe chat log` and a bot's wake lines show them as `via <client> [<version>]`
(`[message #812 via axe_desktop_app 0.13.0-edge.166.d06044f 15:40Z] ...`;
a client that sends no version, such as an older one, reads
`via headless_cli`; Telegram messages read `via telegram`), and one protocol
line tells the bot to use it to pick the channel that reaches the sender.
Nothing routes on it: the bot decides.

## How bots wake

A message wakes each bot member the chat's `bot_wake` policy names: `all`
(the default) or `mention` (`@name` or a reply to that bot's message; the
default of group chats from before schema 52). It never wakes its sender. Each chat is its
own context of the bot, `axe_chat:<chat>`, with its own session (see
[Contexts](../primitives/bot.md#contexts)), so two chats with one bot are
two separate conversations. Messages are batched like Telegram's (500 ms
quiet, 15 s cap); a run's prompt shows at most 20 message lines and points
at `axe chat log` for the rest.

Bots answering bots are guarded in layers (`post` in `messaging.rs`); a
message a guard holds back is still stored and shown, with
`flags.throttled` (why) and `flags.suppressed` (whom); `flags.woke` lists
whom a message woke. Your messages are never limited or held back.
`flags.run` on a bot's message is the bot run that wrote it, taken from the
run's own token; a reader who may not read runs does not get it.

1. A bot never wakes itself.
2. A bot's message from a run that a message in the chat woke is one hop
   deeper than that message; from the fourth hop a message wakes nobody
   (`flags.hop_capped`). Your messages are hop 0, and a bot's message that
   nothing in the chat caused (a run woken by Telegram, a schedule, a
   task) starts a new chain, so a chat of bots alone is never capped for
   good (`Chain` in `messaging.rs`).
3. Two bots wake each other at most 10 times a minute and 30 times an hour
   in one chat (`pair_cooldown`, `pair_budget`).
4. A bot's third identical message in a row in a chat (ignoring case,
   digits and spacing) wakes no bot (`repetition`).
5. A bot posts at most 60 messages a minute: more get HTTP 429 with
   `Retry-After`. A post may carry an `idempotency_key`: a retry with the
   same key returns the first message (`axe chat send` sets one).

Membership is the permission: a bot reads and writes only its own chats,
and adds another bot only when that bot lets it reach it (`axe bot access
allow`). A member that leaves a chat, or is taken out, leaves its threads too:
it no longer reads them, and no message there wakes it. The chat's queued
messages for it are dropped. What else was bound to the chat or a thread (a
schedule, a watch, its own `axe bot wake`) is kept and runs in the bot's
`background` context while the bot is not in there. Adding it to the chat again
does not bring back the old threads: add it to each one (`axe chat members
<thread> add bot:ops`). In its own direct chat with you and threads rooted there, a bot may
also rename (`axe chat set <id> --title ...`) and archive or unarchive
(`axe chat archive <id>`, `--undo`) regardless of who opened the chat or
thread; changing `bot_wake` policy, changing members, and managing bot-to-bot
or other bots' chats remain restricted. Both bots of a chat must reach each other (they wake each other):
creating one or adding a member otherwise answers 403 with
`missing_perm: bot.reach`, `principal` and `blocked_by` naming the pair, and
the `axe bot access allow` that fixes it. Each bot run's instructions are built for its context: the full
`axe chat` reference in a chat (naming the bot it is with, when it is not
you), Telegram's in a Telegram chat, and one line pointing at the other
channel when the bot has it; every run learns to ask another bot with
`axe chat send <bot>`.

## Refs

A message's `refs` are typed references to axe primitives: `task:N`,
`doc:PATH`, `blob:SHA`, `service:NAME`, `tunnel:ID`, `goal:N` (or its name),
`bot:NAME`, `chat:ID`, `routine:N`, `run:task/N` or `run:bot/N` (a task's or a
bot's run) and `widget:ID` (a store widget,
`widgets/ID/manifest.json`; see [Store widgets](desktop.md#store-widgets)).
They come from `--ref` (checked; a bad
one is refused) and from the text: `kind:id` words and portal or blob links
(`/tasks/N`, `/routines/N`, `/d/PATH`, `/b/SHA`, ...; a link to a widget's
manifest, `/d/widgets/ID/manifest.json`, is `widget:ID`). A bare `#N` or path is not a ref.
Each is stored once as `{"kind": "task", "id": "3089"}`, at most 32 per
message; an edit reads the text's refs again. A bot's wake line lists them,
`(refs: task:3089 doc:a/b.md)`, without inlining what they hold.
`axe tg send --ref task:3089` sends a ref to Telegram as a link line after
the text (plain with no `[server] domain`). Rules are in
`crates/axe-core/src/refs.rs`.

`GET /api/refs?ids=task:3089,doc:a/b.md,...` resolves up to 100 refs in one
call for preview cards: per distinct ref, `found`, its portal `url` and its
kind's fields (`meta` in `refs.rs`), or
`found: false` with an `error` (a widget not in the store is not found).
A widget's `url` (and its Telegram link) is its manifest's doc page: the
portal is read only and never runs a widget. A chat resolves only for its members and the
owner.

Axe Desktop shows them as chips and cards ([Desktop](desktop.md)).

## API

`GET/POST /api/chats` (`?bot=`, `?archived=1`; with none of `q`, `kind`,
`limit` and `cursor`, every chat by latest message; with any of them, one page
of the chats the caller is a member of, then the ones it only reads (the
owner's view of a bot-to-bot chat), each by last activity (`updated_at`,
newest first; a rename does not count as activity), optionally restricted to `kind=direct` or `kind=thread`
(capability `chat_kind_filter`; invalid values return 400), of at most `limit`
chats (default 50, 1 to 200) whose title, bot member or (a thread's) parent
title contains `q` (ASCII letters match either case), and `next`: the `cursor`
of the following page, or `null` on the last), `GET/PATCH /api/chats/<id>`
(`title`, `bot_wake`, `archived`), `GET/POST /api/chats/<id>/messages`
(`?after=<id>` is the sync cursor, `?before=`, `?limit=`),
`GET /api/chats/<id>/find` (`?q=`, `?before=`; [Find text in a chat](#find-text-in-a-chat)),
`GET/PATCH /api/chats/<id>/messages/<msg>` (`text`, `buttons`, `react`,
`delete`), `POST /api/chats/<id>/read` (`seq`),
`GET/POST /api/chats/<id>/members`, `DELETE /api/chats/<id>/members/<principal>`,
`POST /api/chats/pair` (`with`: a bot) for the caller's chat with that
bot, created on first use, `POST /api/chats/<id>/messages/<msg>/thread`,
`POST /api/chats/<id>/threads` (atomic root message + thread + thread-only wake;
[Threads](#threads)) and `POST /api/chats/<id>/messages/<msg>/press`
(`data`, `client`, `idempotency_key`, and `client_version` on servers
naming the `client_version` capability): a press of one of the message's
buttons, stored as a `button` message replying to it (text: the button's
data, `flags.press`: `message`, `data`, `label`) that wakes the chat's bots
like a Telegram button press; members only, 400 for a button the message
does not have.
An attachment is a voice note when it is Opus in Ogg or WebM (what a browser's
`MediaRecorder` records): type `audio/ogg` or `audio/webm`, with `opus` in the
type or a name that starts with `voice`. The node transcribes it like a
Telegram one and stores `flags.transcript` on the message, which the socket
sends again as `message_updated`. Any other audio file reaches the bot as a
plain attachment (`is_voice_note` in `crates/axe-core/src/voice.rs`).
Attachments are blobs uploaded first (`POST /api/blobs`); a message carries
their `sha256`, `name`, `mime` and `size`. Routes are in
`crates/axe-service/src/chat_ops.rs`.

### Find text in a chat

`GET /api/chats/<id>/find?q=<text>` (capability `chat_find`) names the messages
of one chat that show a text, newest first, for whoever may read the chat:
`{"matches":[{"id":812,"count":2}],"next":790}`. `count` is how often the text
is in the message. Upper and lower case are the same, and every character counts
as itself: `%`, `_` and `*` are not patterns. It looks at what a message shows:
the text without its Markdown marks, link addresses, formulas and diagrams, the
transcript of a voice note and the label of a pressed button. Threads are chats
of their own and are not included.

One call reads at most 20,000 messages, about 8 MiB of text or for about five
seconds, and returns at most 2,000 messages. When there is more, `next` is the `before` of the following
page, also when this page has no match; it is `null` at the start of the chat.
`q` has 1 to 1,000 characters and not only spaces; anything else is a 400.

## Live WebSocket

`GET /api/chat/ws?after=<msg_id>` (yours, or a bot's credential; protocol
2) is one stream of every chat the caller sees: all of them for you, its
own for a bot. It sends `{"type":"hello","protocol":N,"capabilities":[...],
"server_version":"...","principal":"owner","last":N}` first, then each
visible message after `<msg_id>` as
`{"type":"message","chat_id":C,"message":{...}}`, then
`{"type":"ready","last":N}`, then live frames, each naming its `chat_id`
(a thread's also `parent_chat_id` and `root_message_id`): new messages,
`message_updated`, `message_deleted`, `read_cursor_updated` (also a bot's, as
its run takes messages),
`context_state_changed` (a bot's `status` in the chat moved: a message
queued it, its run started or ended; re-read the chat), `chat_changed`,
`thread_created` (with the
`thread` chat and its `root_message_id`) and `chat_removed` when the caller
stops seeing a chat (the socket stays). Passing `?topics=1` (advertised as
capability `chat_ws_topics`, requiring `stats.read` like `GET /api/stream`)
also multiplexes `{"type":"topics_changed","seq":N,"topics":[...]}` frames
onto the socket so clients such as Axe Desktop can refresh bots, nodes,
runtimes and forms on demand instead of polling; sockets without `?topics=1`
never receive them. With `&node_samples=1` (capability `node_samples_topic`)
CPU and memory samples are named `node_samples` instead of `node`. Without `after` it starts from the
newest message. Message ids are global, so messages come once each, in id
order, with no gaps. A client that falls behind is closed with code
`4000`: reconnect with `after=` the last id you got and reload the chat
list. One whose credential stops working (revoked, expired) is closed with
`4004`. A socket can also die with no close at all (a laptop sleep, a
network change): ping it and reconnect with `after=` when nothing (no frame,
ping or pong) arrives for a while (Desktop: a ping every 15 s, dead after
45 s). `?chat=<id>` (the protocol 1 per-chat socket) is a 400. Same pings
and limits as the change stream ([API](../reference/api.md)); the hub is
`crates/axe-server/src/server/chat_hub.rs`, the cursor `Feed` in
`messaging.rs`.

## Desktop remote control

Bot runs can drive a connected Axe Desktop
([Driving a client](../primitives/bot.md#driving-a-client)). If the owner takes over a
driving bot (`⌘.` or **Take over**), Desktop posts a short message
(`Took over the window from <bot>`) into that bot's chat through the normal
send path so the bot sees it on its next wake.
