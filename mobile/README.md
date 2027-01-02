# Axe for iPhone and Android

Connects to an Axe server with a pairing link or an address and API key,
shows Desktop's chat list, reads a chat live and sends messages. It opens and
starts threads, replies to a message, lists all threads of a chat and the runs
of its bot, presses a bot's buttons and opens what a message links to.
Drafts, replies and messages that were not sent are kept on the phone
(`src/writing.ts`). A press that is tried again is still one press
(`src/presses.ts`). What a message says and offers comes from
`packages/client-core/src/messages.ts`, for Desktop too.

Expo SDK 58, React Native 0.88.2 and `expo-router`, with no Expo cloud service.
It has its own `npm install`: React Native needs one exact React version, which
is not the one the other apps use. The shared packages are read from source
(`metro.config.js`, `tsconfig.json`): the connection and the list's rules from
`packages/client-core`, live data from `packages/data-hub`, which runs in the
app's own process (`src/session.ts`).

```sh
npm ci
npm run typecheck
npm test                 # unit and whole-app screen tests, on a server the shared models play,
                         # and the app's connection, data and message box beside them (needs
                         # rustc and `rustup target add wasm32-unknown-unknown`)
npm run e2e              # one story with a real axe (AXE_BIN, or a debug build of this checkout):
                         # what is so, what the phone was told and what it shows, step by step
npm run bundle           # what CI bundles, iOS and Android
engine/hermes.sh /tmp/hermes && npm run engine -- /tmp/hermes
```

The last line builds the JavaScript engine that React Native ships and runs the
shared packages in it (`engine/`). CI runs all of these on a pull request that
touches `mobile/` or a shared package; the story runs with Desktop's end-to-end
suite, which builds an axe.

## Run it on a phone or emulator

```sh
npx expo run:android     # needs the Android SDK
npx expo run:ios         # needs a Mac with Xcode
```

Both write a native project (`android/`, `ios/`) from `app.config.ts`; neither
is committed. The default is **Axe Edge** (`io.axeos.mobile.edge`);
`AXE_MOBILE_VARIANT=stable` makes **Axe** (`io.axeos.mobile`).

## Sealed forms in chat

Tap **Fill form** on a card or a pasted form link. The sheet keeps unfinished
answers in memory until the form closes or you disconnect. It never adds them
to message drafts or the offline queue. On the first form from a node, compare its fingerprint with
`axe runtimes list` on your computer. The phone saves it per server in
SecureStore only when you send. A failed save stops the reply. Verify a changed fingerprint with the node operator.

The app passes the shared sealing code a small Hermes adapter backed by
Noble and Expo Crypto’s OS random bytes. Only the sealed reply reaches the
data hub. The engine check covers P-256, and the loopback story checks all
five field types against a real node.

## Connect from a link

On a computer signed in as the owner, run `axe token pair`. Open the link on
the phone, or copy it and tap **Paste pairing link**. Check the address before
tapping **Connect**. Axe opens `axe-desktop://` links and Axe Edge opens
`axe-desktop-edge://` links. Either can paste both. A link works once, for ten
minutes. Anyone who gets it can use it for an owner key, including another app
that opens that kind of link. If in doubt, paste it in the app yourself.

The router hands the link to `src/pairing.ts` before navigation. Desktop and
the phone share the link and request in `packages/client-core/src/pairing.ts`.
The phone checks the address as below, asks before contacting it and keeps
only the address and key in SecureStore. To change servers, disconnect first.

Or run `axe token create --label phone` and enter the address and key. Use an
address the phone can reach. An Android emulator reaches the computer it runs
on at `10.0.2.2`.

## Test builds and pictures from CI

`.github/workflows/mobile.yml` builds Axe Edge for both phones when `main`
changes it, and for any branch by hand:

```sh
gh workflow run mobile.yml --ref <branch>
gh run download <run id>
```

Each run keeps an APK that installs on a phone, an app for the iPhone simulator
(`xcrun simctl install booted "Axe Edge.app"`), and pictures of the main
screens, light and dark. `screens/screens.sh` takes the same pictures here: it
installs the app and follows `screens/flow.yaml` on the made-up server of the
tests. A new screen gets its steps there.

The version is the next minor's, as for Axe Edge on the Mac, and the build
number is the run's (`app.config.ts`). The iPhone app is not signed, and the APK
has a public test key: neither is for a store.

## Wide windows

At 640 points between the safe edges a thread fits beside its chat. At 1,000
the Bots list stays on the left too. Drag a divider to move it, double-tap to
reset it, or adjust **Bots list width** or **Thread width** with a screen reader.
The phone keeps the list width in points and the thread's share of the rest.

Links and search open `/chat/[id]`. For a thread, `parent` names its chat even
before the list arrives, or `root` names the message where a new thread will
start. When panes fit side by side, choosing in one changes the current page's
params, including on the home page. The list, chat and thread each have their
own place in `src/panes.tsx`. Back and the edge swipe close the thread first,
then leave the chat, even after folding. Earlier choices in the same pane are
skipped. On a narrow phone a new choice still pushes a page.

`modules/fold/` reports a reserved division on iOS 27.1 and later and a
separating or occluding fold on Android. No divider moves over it.

On iPhone Duo, Search moves below the vertical status items. In a conversation
Threads sits above Search and opens the parent chat’s thread list. The dot
marks unread replies and VoiceOver reads the count. The fold view reports the
lowest system item in the strip. If a call or recording leaves too little room,
Search returns to the list or header.

## Bots

The home screen lists the bots. Holding one opens its menu; its page
(`src/app/bot/[name].tsx`, `src/item/bot.tsx`) opens from there and from its name
in a chat. What a bot's page says, which actions a menu has and what a change
would stop come from `packages/client-core` (`bot-manage.ts`, `bots.ts`,
`cost.ts`, `runtime-rows.ts`), for Desktop too. The changes themselves are
data-hub's; `src/bots.ts` asks before those that stop something and says why one
did not go through. Nothing is kept to be sent later: without a connection an
action is off. An action the key may not do is off with the reason, and one the
server does not know is not shown.

## A bot without a chat

A bot has one main chat. The chat list and search also list the bots that have
none yet. For one of those, `src/app/chat/[id].tsx` shows an empty chat and asks
the server for the real one with the first message; the server gives the chat it
has, so no second one is made.

## Rename and unarchive

Hold a thread in the list or tap its title when it is open to rename or archive
it. The archive button beside Search opens **Archived**, with chats and threads
from all bots. Hold a row there or tap the title after opening it to unarchive
it. A single chat's **All threads** still has **Include archived**.

While Archived is open, the phone asks for archived conversations in the same
live list as the rest (`chats.summary` with `archived: true`). The hub's
`updateChat` changes the lists and open chat together. If the server refuses,
the old title or state stays and the phone shows the error.

## A thread from the message box

The button at the left of the message box makes its text the first message of a
new thread; typing `/thread ` does the same. The server posts the message, opens
the thread and wakes the bot only there, in one step. Until that has worked the
text stays in the box with one key, so trying again never makes a second thread
(`src/writing.ts`). Where a thread can start, and the command, are Desktop's
rules, in `packages/client-core/src/commands.ts`.

## Photos, files and pastes

**+** in the message box opens the systems' own pickers (`src/pick.ts`): they run
outside the app and hand over what was chosen, so Axe never asks for the photo
library. The first thing they show is the newest photos; a row of them in the app's
own sheet would need that permission. `modules/attach/` takes pictures and long
texts pasted into the field, which React Native's text field does not.

`src/attachments.ts` copies each file into the app's own folder and uploads it from
there, so it can go again, also after a restart. The copy is deleted once its
message is sent or it is taken out. `src/photo.ts` takes the place and all else a
camera notes out of a JPEG, PNG or WebP without touching the picture; other photos
are drawn anew as JPEG. The limits and what holds a message back are Desktop's
(`packages/client-core/src/attachments.ts`).

The tests' made-up server keeps what is uploaded, and `screens.sh` fails when a
picture that reached it still says where it was taken.

## Hardware keyboard

Command+Return on iPhone and iPad and Ctrl+Enter on Android press **Send** or
**Save** in the focused message box. Return alone adds a line. The view around
the box (`modules/send-command/`) checks for unfinished text from the input
method and leaves it in place. The button and the shortcut share the action in
`src/ui/composer.tsx`.

## Dictation

The microphone in the message box writes down what is said, at the cursor, while
it is said (`src/dictation.ts`, `src/ui/dictation.tsx`). The words go into the
draft as they come, so a call, the lock screen or leaving the chat ends the
recording and loses nothing. **Stop** leaves them as text, **Send** waits for the
last words and sends the text, **✕** drops them. How words join the text and what
the box says meanwhile are Desktop's, in `packages/client-core/src/dictation.ts`.

`modules/dictation/` has the phone's own recognizer and no way to a speech
service. On iOS 26 or later, `SpeechAnalyzer` takes the microphone's audio
in memory and gives back words as they change (`ios/LiveSpeech.swift`).
`ios/SpeechModels.swift` prefers an installed `SpeechTranscriber`, then an
installed `DictationTranscriber`. Only **Download** asks Apple's
`AssetInventory` for a model. **Release** gives up this app's reservation.
Earlier iOS requires an on-device recognizer and sets that rule on each
request. Android uses its on-device recognizer from Android 12 on and can
list and fetch languages from Android 13 on.

On an Apple silicon Mac with macOS 26 or later and English and Taiwan
Mandarin installed, run `screens/speech.sh`. It streams speech made by `say`
through the same converter and recognizers and prints the number of live
updates and the final words. It downloads nothing. Try downloads, cancellation,
retry and release on an iPhone. With the network off, check the microphone,
a call, locking the phone and switching chats while speaking.

The tests use a stand-in for the recognizer (`src/test/setup.tsx`). An Android
emulator with Google's services has the real one, once it has fetched its
language, and takes speech over gRPC (`emulator -grpc <port>`, `injectAudio`). A
simulator has none.

## Search

Search on the chat list and in a chat's header is Desktop's ⌘K as a page
(`src/app/search.tsx`, `src/search.ts`): the same questions to the server,
filters, prefixes, order and words, from `packages/client-core`
(`cmdk-filters.ts`, `cmdk-items.ts`). Both apps test them on one sample
(`cmdk-sample.ts`). It lists only what the app can open: under Widgets the
built-in ones it draws, then those bots made, with who made each.

## Overviews

An overview opens from search or a link in a sheet, and full screen from a
pin above the chats (`src/tiles/`, `src/pins.ts`, [Pins](../docs/user/reference/api.md#pins)).
Tasks, Fleet, Runs and Services are described once in `packages/client-core`
(`widgets.ts`): what to read, the filters and the blocks to draw.
`src/item/widget.tsx` reads that live while the sheet is in sight, and
`src/item/blocks.tsx` has one native component for each type of block. A block
type without one does not compile, nor does a widget with its own view on
Desktop that `src/links.ts` neither shows nor calls "desktop-only". Both apps
test the blocks on one sample (`widget-sample.ts`): the same words and the same
things to press.

Pulse, Goals, Attention and Cost & Usage have their own views. The last three
use the same blocks for their tiles and pages (`src/tiles/overviews.tsx`), with
the daily chart in `src/tiles/cost.tsx`. Desktop and the phone share the queue,
budget and cost rules in `packages/client-core` (`overviews.ts`, `cost.ts`).
Opening a goal reads its ten latest progress entries. A link such as
`[Spend](widget:axe.cost)` opens the built-in view even on a phone that does
not run widgets from the store.

## Pulse

The page adds to the tile’s live work a bot filter, each node’s runtimes and
quota windows, 14 days of activity, services and routines. Tap a day for its
numbers, a task to open it or a routine for its latest task. The phone and
Desktop read daily and hourly totals with the same code in
`packages/client-core/src/pulse-stats.ts`. Only the page reads history.
The dots stop when the graph leaves the screen, when the connection drops or
when Reduce Motion is on.

## Widgets bots make

A widget from the store runs as it does on Desktop: the same bundle, manifest
rules, page, messages and limits, from `packages/client-core`
(`widget-contract.ts`, `widget-sandbox.ts`, `widget-page.ts`, `widget-guard.ts`,
`widget-session.ts`). `src/item/store-widget.tsx` loads it, gives it data from
`data-hub` while it is in sight, and opens an item for a tap.

Its tile never runs that code. It draws the doc the manifest names in `glance`
([What a widget shows in its tile](../docs/user/guides/desktop.md#what-a-widget-shows-in-its-tile)),
read as untrusted by `packages/client-core/src/glance.ts` and drawn by
`src/tiles/glance.tsx` with the parts the built-in tiles have.

The page is in sight only once it is drawn: the phone looks at the pixels of the
web view (`onDrawn`), since WebKit reports a page's text before it paints it.
The sheet grows with the page's height, which the phone measures too.

A page can also never start: iOS now and then holds WebKit's processes for
minutes, and WebKit has no limit for that. One that shows nothing in its time is
loaded again by itself, then the sheet says so with a Reload button and still
opens the widget when it comes. On Android the page has a second script
(`FRESH`) without which web views before 138 can give a screen reader an empty
page.

It is somebody else's code, so its page is closed by the phone itself, in
`modules/closed-web-view/`: a WKWebView or Android WebView with no network, no
way to another page or window, no functions of the phone, storage that ends with
it, and one text channel to the app with a limit. A tap is seen by the phone,
not told by the page. Where a web view cannot hold all of that (before iOS 17, or
an Android WebView without scripts at document start) the widget is not run.
`src/item/widget-page.ts` adds what the phone's page needs on top of Desktop's.

`packages/client-core/breakout/` is a widget that tries to get out in about a
hundred ways. It runs in Desktop's tests and in every run of `mobile.yml` on
both phones (`screens/breakout.yaml`). The run fails when one attempt works,
when the listener outside hears anything, or when the phone looks up a name;
`breakout.txt` beside the pictures lists each attempt. A new way out gets an
attempt there first.

`EXPO_PUBLIC_STORE_WIDGETS=off` at build time makes an app without them: each is
offered on Desktop instead.

## Reading a doc

A doc opens from a link, search or a pin. **Contents** lists its Markdown
headings, beside the text when there is room. **History** opens a version in
place. **Current version** follows the latest again. **More → Share** hands
the system a file with the stored text of the version in sight, frontmatter
and all.

**Comments** reads the threads live. Tap a quote to find it, or **Choose a
passage** to comment on a block of Markdown. How quotes are matched and how
to read and change a thread come from Desktop, in `packages/client-core`
(`doc-comments.ts`, `server-link.ts`). The phone maps the words back to its own
blocks in `src/item/passages.ts`. A write needs a connection and is never queued.

## What a link opens

A ref or link in a message opens in one sheet over the chat (`src/app/open.tsx`,
`src/item/`): a task and its runs, a doc, a run, a picture or another file. A
link inside it opens on top, with Back. `src/links.ts` decides what a link is,
by Desktop's rules in `packages/client-core`; a web address opens in the
system's browser sheet. A kind this version does not show says so and offers
the link.

A stored HTML page opens in a web view of its own (`src/item/page.tsx`). No
script runs in it, it has no bridge to the app, no origin, no cookies and no
key. It may load styles, pictures, fonts and media over HTTP and HTTPS, as in
Desktop (`packages/client-core/src/html-csp.ts`), and nothing else: no request,
frame or form. It cannot go to another page; a link in it opens only when
tapped. iOS also refuses plain HTTP there.

## Addresses

HTTPS is tried first, for every address. Plain HTTP works only for a `.local`
name, a name without a dot or a private IP address, and only after the switch
for that address (`src/address.ts`, `src/probe.ts`).
