---
title: "Axe (macOS)"
description: "Install, verify, operate, update and cleanly remove Axe on Apple Silicon Macs."
---

Axe (the macOS desktop app, Apple Silicon, macOS 13.0+) is an Electron app that wraps the
chat companion, manages saved server profiles, bundles `axe` inside the app bundle,
and runs a profile's local `axe server` and `axe node` as per-user `launchd`
agents (`desktop/`). The web Portal stays the control plane in your browser.

Use the checklist below on a Mac — step by step, in order. Each step notes what
you should see so a person or an agent can verify the install end to end.

## 1. Download and install the DMG

Builds live on [GitHub Releases](https://github.com/popodidi/axe/releases),
in the same releases as Axe Core (the `axe` binary), as two apps that install
side by side (`desktop/electron-builder.yml`, `desktop/electron-builder.edge.yml`,
`.github/workflows/build-desktop.yml`):

| App | GitHub release | Asset | Installs as |
|---|---|---|---|
| **Axe** (tested releases) | `vX.Y.Z` release (`Axe vX.Y.Z`) | `Axe-Desktop-X.Y.Z-arm64.dmg` | `/Applications/Axe.app` |
| **Axe Edge** (builds of `main`) | the `edge` prerelease (`Axe edge`) | `Axe-Edge-<version>-arm64.dmg` | `/Applications/Axe Edge.app` |

Each app keeps its own data (`~/Library/Application Support/Axe Desktop` and
`.../Axe Edge`), Keychain item, `launchd` agents (`io.axe-os.*` and
`io.axe-os.edge.*`), local server port (`8790` and `8791`) and pairing link
scheme (`axe-desktop://` and `axe-desktop-edge://`); `desktop/src/main/app-identity.ts`
lists them. Run folders are in `~/.axe/runs`, apart for each app
([Where run folders are](#where-run-folders-are)).

1. Download the `.dmg` of the app you want (or both).
2. Open the `.dmg` and drag the app into `/Applications`. A newer Axe replaces
   the old one in place, keeping profiles, settings and Keychain credentials.
   Axe was called `Axe Desktop.app` before: drag in `Axe.app`, open it once
   (it keeps the same profiles, settings and keys and moves its local
   daemons to the new app), then delete `Axe Desktop.app`. An `Axe Desktop.app`
   you keep also goes on updating.
3. Eject the mounted disk image.

**What you should see:** **Axe** (and **Axe Edge**) appear in `/Applications`,
each with its bundled binary at `<app>/Contents/Resources/bin/axe`; Axe Edge's
icon is the dark one with the **EDGE** pill.

**First launch of Axe Edge:** if an Axe on this Mac was set to the Edge update
channel, Axe Edge asks **Import profiles from Axe?** **Import** copies its
remote profiles (server URL, name and workspaces; API keys are re-entered,
local profiles stay with Axe) and settings; **Start Fresh** skips it. It asks
once (`desktop/src/main/edge-import.ts`). An imported profile has no key yet:
the chat panel reads **Sign in to `<host>`** with **Add API Key** (opens
Settings to paste one), or open a pairing link from `axe token pair` (see
[Connect from a link](#5b-a-local-node-on-a-remote-server); the
`axe-desktop-edge://` scheme opens it in Axe Edge).

## 2. First open

Axe from v0.17 and current Axe Edge builds are signed with a Developer ID and
notarized by Apple: double-click the app and, if macOS asks whether to open an
app downloaded from the internet, choose **Open**.

An earlier build is unsigned, and macOS Gatekeeper blocks its first launch:

1. In Finder, right-click (or Control-click) **Axe** in `/Applications`
   and choose **Open**, then confirm **Open** in the dialog.
2. If macOS still blocks it without an **Open** button, open **System Settings**
   → **Privacy & Security**, scroll to the Security section, and click
   **Open Anyway** next to the Axe notice, then authenticate.

**What you should see:** a template icon appears in the macOS menu bar and the
window asks you to **Connect your AI account**
(`desktop/src/renderer/components/first-run.tsx`).

## 3. First run

Three steps come before the first message: which AI account your bots use,
signing in to it, and your first bot. Meanwhile Axe starts on this Mac: a local
`axe server` (on the app's local server port, see
[Install](#1-download-and-install-the-dmg)) and a local `axe node` under
`launchd`, saved as the profile **This Mac**
(`desktop/src/main/profile/first-run.ts`), each in its own directory under the
app's data folder, `profiles/<id>/`.

1. **Connect your AI account:** choose **Claude** or **ChatGPT**, or **More**
   for **Google** and **Another provider** (OpenRouter and others, with an API
   key). What the account needs is downloaded the first time, with its
   progress.
2. **Sign in:** **Open sign-in page** opens the provider's page. It
   either gives a code to paste into Axe or asks for the code Axe shows. For
   Claude and ChatGPT, **Use an API key instead** takes a key. An account that
   is signed in already skips this step. [Settings → Runtimes](#runtimes) uses
   the same login later.
3. **Make your first bot:** a name (**scout** is suggested) and, if you like,
   what it is for. [Settings → Bots](#bots) has the same form for the next one.

Nothing else needs to be installed. Only work with git repositories needs
`git`, which macOS gets with Apple's command line developer tools: a task with
a repository says so on a Mac without them.

**Create bot** then opens its chat in **Full** with **Start with one thing on
your list**: give the bot something you were going to do today, and say how
you'd like to see the result. Four buttons help:

- **Product** and **Launch** put an example in the message box: fixing a bug and
  opening the preview, or drafting a launch post. Change the words in brackets,
  then send it yourself.
- **Show me around** starts [the tour](#the-tour): a few minutes to one real
  result about your own work.
- **Work on a folder** lets you pick a folder on this Mac and puts its path in
  the message box, in place of an example's **[project folder]**.

This hint stays until your first message. The list of bots opens by itself
once you have a second chat, and **Turn on notifications** is offered after the
first answer ([Notifications](#5d-notifications)). To change the bot, click its
name at the top of the chat, then **Settings**; **Rename…** there keeps its
chats, tasks and routines. Work runs while this Mac is awake and
Axe is running; on [Axe Cloud](https://cloud.axe-os.io) or your own server it
goes on while the Mac sleeps.

Quitting midway resumes where you were. A profile you had before stays as it
is and never shows these screens.

**If something fails,** the screen says why, with **Try again**:

- **Axe could not start on this Mac:** often another program uses its port.
  **Show log** shows the server's or node's log in the Finder.
- **The download stopped:** check the connection. **Choose another account**
  goes back.
- **That did not work:** the provider refused the code or key. Codes expire
  after a few minutes; **Try again** gives a new one.

**If an `axe` server already runs on this Mac** (it answers `/healthz` on that
port), Axe uses it, says so in one line, and never stops or restarts it.
**Change** leads to another server. If it has bots, their chats open at once.

#### The tour

**Show me around**, or `/onboard` in your chat with any bot at any time, opens
a thread named **Getting started** and takes four steps. Every step can be
declined, and the tour goes on:

1. **What are you working on?** Name a code project (on this Mac you pick its
   folder), a topic to research or something else. The bot writes one page
   about it, as a doc under `getting-started/`. A code project is only read.
2. **The result:** when the page is ready, **Show it** opens it on the canvas,
   beside the chat.
3. **A task:** on your yes the bot starts one for the next useful step, which
   goes on in the background, on the AI account the bot itself uses. When the
   task waits or could not start, the tour says so.
4. **A routine:** on your yes the bot looks at your work again every morning
   at 9:00.

Then you may give the bot another name, and a menu leads to the shortcuts,
another bot, Telegram, [Axe Cloud](https://cloud.axe-os.io) and Settings.

**While the tour runs, that bot may control this window** without asking
([Remote control](#5e-remote-control)), for example to show you the task it
started. Pressing the button that starts the tour, which says so, or sending
`/onboard` allows it. Screenshots are not included. The permission ends with the fourth step, with **Stop tour**, when
you take over (**⌘.**), when you leave the thread, when you quit Axe, and after
an hour at the latest. It changes nothing in **Settings → Remote Control**, and
with Remote control off there is none.

A stopped tour keeps its place: **Continue** in its thread, **Show me around**
or `/onboard` goes on there. After **End tour** or **Done**, `/onboard` starts a
new one. The steps, buttons and menu come with the app and need no AI. When the
bot is slow, stops without an answer, has no AI account that works or the
connection is gone, the tour says which, and **Go on without it** moves on.

### Axe Cloud or your own server

**Use Axe Cloud or your own server**, at the bottom of the first screen,
connects to Axe somewhere else instead:

- **Axe Cloud** needs neither an address nor a key: **Open Axe Cloud**, open
  your instance and click **Connect Axe Desktop**, then **Connect Axe**,
  **Create link** and **Open in Axe**. Axe asks once and connects (see
  [Connect from a link](#5b-a-local-node-on-a-remote-server)). A link opened
  before the app was set up skips these screens.
- **Your own server:** enter **Address** and **API key** (from
  `axe token create`), or skip both with a pairing link (`axe token pair`). Axe
  tests the server before it saves anything. Keys are encrypted via Electron
  `safeStorage` (the macOS Keychain) and stay in the main process. Check **Let
  its bots use this Mac too** to also run a local node, which enrolls itself
  (see [Step 5b](#5b-a-local-node-on-a-remote-server)).

The address may be `https://` or plain `http://` on any host, for example a
server whose `[server] domain` is a name that resolves to a private address
(a wildcard-DNS name such as `10-0-0-5.nip.io`). Plain `http://` to a host
that is not this Mac or on a LAN shows a note under the field that the API key
and all traffic travel unencrypted; Connect still works. A LAN host is a private
address, a name without a dot, or a name ending in `.local`, `.lan`, `.internal`
or `.home.arpa`.

A connected server that has no bot yet shows the same steps inside its chat.
They happen on one node: on Axe Cloud your hosted node, not this Mac.

**+ New Profile** in the profile menu adds another profile later
(`desktop/src/renderer/components/profile-setup.tsx`): **This Mac (Local)**, or
**Remote Server** with an optional **Node key** for its local node.

**What you should see:**
- The profile menu in the top-right of the chrome strip shows the active
  profile name with an active indicator (`desktop/src/renderer/components/profile-switcher.tsx`).
- For **This Mac**, opening **Settings** from the profile menu shows
  **Connection** → **Server** → **Status**: **Running** (or **Running (started
  outside Desktop, which never stops it)** if attached to an external server),
  and **Nodes** → this Mac → **Status**: **Connected** with its count of active runs.
- A **Remote Server** on your local network (for example `http://axe.lan` or
  `http://192.168.1.20`): macOS 15 and later asks once whether **Axe**
  may find and connect to devices on your local network. Click **Allow**; it
  is listed under **System Settings** → **Privacy & Security** → **Local
  Network**. macOS asks each app on its own: **Axe Edge** needs its own
  **Allow** even when Axe has it. If Connect still fails, the message names
  the reason after the host, for example **Can't reach axe.lan
  (net::ERR_ADDRESS_UNREACHABLE)** (blocked by Local Network privacy: the
  connection banner, Connect and pairing then add **macOS refused a local
  network connection: allow Axe in System Settings → Privacy & Security →
  Local Network**, naming Axe Edge in Axe Edge;
  `desktop/src/main/local-network.ts`) or **(net::ERR_NAME_NOT_RESOLVED)**
  (the name does not resolve on this Mac).
- With bots but no chat, Axe opens the chat (one bot) or shows a bot picker
  (`desktop/src/renderer/components/hud.tsx`).
- Pi, added later under [Settings → Runtimes](#runtimes), needs
  [Node.js](https://nodejs.org) on its node, which macOS does not come with.
- Messages, docs, task specifications and run transcripts render Markdown
  like the portal, from the same renderer: Mermaid diagrams, KaTeX math,
  callouts and highlighted code ([Docs store](../concepts/docs-store.md)).
- A message's [refs](axe-chat.md#refs) show what they point at, read in one
  batch from the server (`desktop/src/renderer/components/message-view.tsx`):
  a ref the text names (`task:42`) becomes an inline chip with its state dot,
  id and title; the others sit under the text as one or two compact cards,
  or as chips past two (the first four, then **+N more**). Hover a chip for
  a moment to see its preview (owner, state, labels, description); a ref the
  server cannot find shows dashed and does nothing on click.
- Type `@` in the main chat or thread composer to open the caret-anchored
  inline primitive picker (`desktop/src/renderer/components/mention-editor.tsx`,
  `mention-picker.tsx`) backed by `GET /api/search` (shared metadata-only
  normalized substring search for bots, tasks, docs, and blobs, including
  two-character CJK substring matching); store widgets are listed beside
  them by title and id from the `widgets/` docs. Narrow types inline with `@bot:`,
  `@task:`, `@doc:`, `@blob:` or `@widget:`. Press **Enter** or **Tab** to insert an atomic
  inline pill without sending, or **Esc** to close the picker leaving raw text
  intact. Plain email addresses (`alice@example.com`) and `@` followed by a
  space never open the picker. Drafts persist only canonical `kind:id`
  identities and revalidate labels live under current permissions. Click an inline
  mention pill in the unsent composer (or **Tab** to focus it and press **Enter**
  or **Space**) to inspect the referenced task, doc, or blob in the shared
  **Preview Modal** without sending the message, deleting the pill, leaving
  Full-area chat, or losing your draft. **⌘** and **⌘⇧** work on pills too (see
  [the click rule](#open-an-item-the-click-rule)). Missing or denied refs show
  dashed and do nothing on click.
- Type `/` at the start of the main chat or thread composer for the commands.
  `/cancel` (or `/stop`) stops the bot's current run in this chat, or in the
  thread when you type it there; the bot's runs in other chats and threads and
  the tasks it queued go on. It posts nothing and wakes no one, and a line
  under the composer says **Run cancelled** or **Nothing is running here**. The
  message the run was on does not start again; messages that were waiting run
  next.
- The line above the composer is the bot's status
  (`desktop/src/renderer/components/bot-status.tsx`). While it works, the line
  shows the current step and the time so far; click it to open that run live,
  by [the click rule](#open-an-item-the-click-rule). When the bot is idle,
  hover or focus the line for **Last run** and click it to open that run. A
  thread shows its own run, and with several bots at work each has its own
  line. In the run view, the arrows go to this chat's older and newer runs. A
  pane or tab opened from a chat moves on to the chat's next run when one
  starts, unless you went back to an older one; the preview stays on its run.
  A bot's message has **View run** in its **More actions** menu, which opens
  the run that wrote it; messages from before the server recorded it do not.
- Hover a message for its actions. **Reply** answers it in the same chat:
  the composer shows **Replying to** the sender with the message's first
  line (**×** or **Esc** cancels), and the sent message carries a one-line
  quote of the original (`reply_to`, as `axe chat send --reply-to` sends).
  Clicking a quote scrolls to the original, loading older history if
  needed, and marks it; a deleted original shows **Message deleted**.
  **Reply in thread** opens a [thread](axe-chat.md#threads) off the message
  instead (`desktop/src/renderer/components/reply-quote.tsx`). On a message
  without replies it is a draft: the message and an empty composer, with
  nothing stored. Your first send creates the thread with that message;
  closing the draft leaves no thread. A thread opened earlier and never
  written in shows as none (`desktop/src/renderer/components/chat-surface.tsx`).
  In **Full**, a wide chat shows the thread beside the main chat; the
  thread bar's **Focus thread** button (maximize, next to archive and close)
  gives the thread the whole chat area as one rounded card, with the main
  chat kept as it was underneath (draft, scroll and selection). **Show main
  chat** (the same button), **Esc** or closing the thread returns to the
  side-by-side layout. Opening another thread, also one of another bot, keeps
  the focus; opening a chat shows that chat. The card grows over the main chat
  and shrinks back smoothly (`desktop/src/renderer/thread-focus-motion.ts`; at once under
  reduced motion). In **Side** the thread already replaces the main chat,
  so it has no focus button.
- Very long sent messages — including tall attachment and image galleries
  as well as prose (both yours and a bot's, in main chats and threads) —
  render behind a viewport-responsive preview height with a soft bottom fade
  and a **Show more** / **Show less** toggle
  (`desktop/src/renderer/components/message-view.tsx`). Sealed forms, ref
  cards, and bot decision buttons stay visible and reachable below the
  preview, **Copy** always copies the full original text, full images remain
  accessible after expanding and in the Preview Modal, and expanding or collapsing
  keeps your scroll position steady without jumping to the end of the chat.
  Expansion stays open across incidental updates (such as late image loads,
  reactions, or edits) and resets when switching chats.
- Attach files in the main chat or thread composer by pasting,
  dragging and dropping, or clicking **+** (`desktop/src/renderer/components/composer.tsx`).
  Image attachments appear as pills with a local thumbnail: click the thumbnail
  or filename (or press **Enter**/**Space** while focused) to inspect a larger
  preview in the shared Preview Modal before sending (once uploaded, **⌘** and
  **⌘⇧** open it on the canvas instead). **Esc**, backdrop
  click, or **Close** dismisses the preview and returns focus to the pill while
  keeping your draft and attachments intact; **×** removes the attachment
  without opening the preview.
  Non-image attachments show their filename and remove button. Unsent
  attachments — including uploaded files, images, in-progress or failed uploads
  (with **Retry**), and pasted-text cards — stay attached to their chat or
  thread across chat, thread, view (Full, Side, Hidden, Canvas), and profile
  switches without leaking between contexts, and are cleared only on successful
  send or explicit removal (`desktop/src/renderer/draft-store.ts`). Across an
  app refresh or restart, already-uploaded attachment references persist
  alongside draft text in the local draft store (`drafts.json`, mode `0600`) and
  restore their image previews from the server; unfinished or failed local file
  uploads remain session-only and are not kept as raw files on disk.
- Pasting long plain text (4,000 characters or more in the pasted payload)
  converts it into a compact UTF-8 `.txt` attachment card instead of flooding
  the composer, keeping your existing draft, selection, and other attachments
  intact (`packages/client-core/src/attachments.ts`). The card shows a
  short title from the first meaningful line, **×** to remove it, and **Show in
  text field** to move the exact original text back into the composer at the
  current caret or selection (removing the pending card without reconverting).
  Short pastes and ordinary typing stay inline; pasting images or files never
  double-ingests plain-text alternatives.
- Clicking a ref, link or attachment follows
  [the click rule](#open-an-item-the-click-rule), here as everywhere in Axe.
  A `widget:<id>` ref (or a pasted link to its manifest,
  `/d/widgets/<id>/manifest.json`) is a pill, never a live render in the
  message (see [Store widgets](#store-widgets)).
- The chat stays live after the Mac sleeps, the screen locks or the network
  changes: Desktop pings the server every 15 s and reconnects when nothing
  comes back for 45 s, at once on wake, unlock or window focus, then fetches
  what it missed (`desktop/src/main/client/client-bridge.ts`). A message you
  send shows as soon as the server accepts it, even before the reconnect.
- Selecting **Control Plane** in **⌘K** search opens the active
  profile's Control Plane directly in an embedded `axe.browser` canvas pane,
  automatically signed in from the active Desktop profile without manual token
  entry (reusing/focusing an existing Control Plane pane on repeated activation,
  or opening in a new canvas tab with **⌘⇧↵** / **⌘⇧-click**). A link to one
  portal page previews it, signed in the same way. Main establishes the server-minted `HttpOnly`
  session cookie (`axe_read` over HTTP, `__Host-axe_read` over HTTPS) via
  `POST /api/session` inside the profile's isolated browser partition
  (`persist:axe-browser-<profile>`), strictly scoped to the active server's
  exact canonical origin (`scheme://host[:port]`) and never exposed to URLs,
  browser history, renderer JS, third-party pages, cross-origin subframes, or
  other ports on the same host. Existing sign-in panes recover automatically
  on reload or via the pane's **Sign in with profile** action, and session
  cookies are cleared/revoked on profile removal or credential change.
  Clicking **Open Portal in Browser ↗** from the menu bar (or **Open in
  Browser ↗** in a browser pane toolbar) still opens the portal in your system
  browser, the other route to [What to set up next](progressive-setup.md).

#### Open an item: the click rule

The same shortcuts work in chat, canvas panes, overviews, **⌘K**,
store widgets, links a web page sends to a new window, and notifications
(`desktop/src/renderer/link-router.ts`).

| Input | Opens |
|---|---|
| Click or **Enter** | the **Preview Modal** by default, or your browser for external web links if you choose it below |
| **⌘-click** or **⌘↵** (**Ctrl** on Linux/Windows) | a canvas pane |
| **⌘⇧-click** or **⌘⇧↵** (**Ctrl+Shift**) | a new canvas tab |
| **⌥-click** or **⌥↵** (**Alt**) on a web URL or tunnel | the other destination for external links, or your default browser for server URLs and tunnels |

- In **Settings → General → Open web links in**, choose **Axe** (the default)
  or **Default browser**. The choice takes effect immediately across profiles.
  With **Default browser**, clicking an external HTTPS link or pressing **Enter**
  leaves the canvas, chat and any open preview alone. **⌥** previews it in Axe.
  External HTTP links still preview in Axe. Links to the connected server,
  blobs and Axe refs keep their usual behavior.
- **Items** are docs, tasks, blobs, tunnels, widgets, `http:`/`https:` links,
  attachments, and `routine:`, `goal:` and `service:` refs (their Control Plane
  page, signed in). A `chat:` or `bot:` ref opens in the main chat instead of
  the modal, shown again if it was hidden.
- **In the modal**, **Open in pane** and **New tab** move the item to the
  canvas as you left it (a task keeps its tab and selected run). A link that opens in Axe
  replaces the preview. **Esc**, **×** or a click outside closes only the
  modal and gives the keyboard back to where you were.
- **Panes** fill an empty canvas, else split beside the pane you came from in a
  BSP/Fibonacci spiral (**right** from a single pane or a vertical split,
  **bottom** from a horizontal one). Opening a pane or tab from **Full** chat
  switches to **Side** and keeps your conversation, draft and scroll position.
- **⌥** wins over **⌘** and **⇧**.
  `doc:`, `task:`, `run:`, `blob:`, `chat:`, `bot:` and `widget:` refs ignore it. Axe
  hands over any `https:` URL, but `http:` only for the connected server (a
  toast says so when it refuses).
- **Inside a web page**, links work as the page wrote them. One that asks for a
  new window previews, and **⌘-click** opens it in a pane; the page cannot tell
  Axe about **⌘⇧**, so that previews too.
- **Right-click a link**, chip or row for **Open** (what a click does), **Open
  in canvas** (what **⌘-click** does), **Open in browser** and **Copy link**: in
  chat, docs, canvas panes and the pages of a browser pane. The copy is the
  address as it was written; a ref such as `doc:` or `task:` copies its portal
  address. A link in a store widget has **Copy link** only.
- **Right-click a picture** for **Open**, **Open in canvas**, **Copy image**,
  **Save image as…** and **Copy link**, and a file, video or audio for the same
  with **Save as…**: in chat, the preview, docs, blob panes and web pages. The
  copy is the picture at its full size, however small it shows; of an animated
  one it is the first frame. A saved file has the original bytes. The preview
  and a pane leave out opening what they already show. A picture inside a link
  opens and copies the link. If a copy or save fails, Axe says why.
- **Right-click a message** for the actions of its hover buttons: **Reply**,
  **Reply in thread** and **Copy text**, and on your own **Edit** and
  **Delete…**, which asks first. A code block adds **Copy code** at the top. A
  read-only chat has only the copies.
- **Right-click a chat or thread** in the sidebar or under the chat's name for
  **Open**. A chat with one bot also has what its **···** menu has:
  **Settings**, **Pause…** or **Resume**, **Stop run…**, **Rename…** and
  **Archive…** ([Bots](#bots)). A thread
  in the sidebar has **Rename**, in place, and **Archive**, where its row has
  those buttons.
  The title of the open chat and the header of an open thread have the same.
- **Right-click a canvas tab** for **Rename** and **Close**, and **a pane's
  header** for **Split right**, **Split down**, **Zoom** (**Restore split
  layout** once zoomed), **Open in new window**, where the pane can, and
  **Close**. A saved canvas layout has **Open** and **Delete…**.
- **Pin to phone**, in the same menu of a pane's header, puts a built-in
  overview such as **Pulse** or **Tasks**, a store widget or a doc on the home
  screen of the phone app; **Unpin from phone** takes it off. The server keeps
  one list for all your phones and tablets, and `axe pin` changes it too. The
  items are missing on a server without pins, and in a pane that
  shows one task, run, chat, file or web page.
  On iPhone and Android, open **Goals**, **Cost & Usage** or **Attention** from
  a pin, a link in a message or **Search**. Tap a goal for its intent, weekly
  budget and recent progress. In **Cost & Usage**, pick **Model**, **Runtime**
  or **Bot** and tap a daily bar for the amount. The chart scrolls sideways.
  **Attention** lists all escalated tasks and the unrated cards from the
  selected period. Both spend and cards have **24h**, **7d** and **30d**.
  The daily chart is there for **7d** and **30d**.
- **Right-click a row in ⌘K** for the menu of what it opens.
- **Right-click text:** selected text has **Copy** and, on a Mac, **Look up**,
  the system's dictionary. Text fields have **Cut**, **Copy**, **Paste** and
  **Select all**; the Terminal has **Copy** and **Paste**.
- **Spelling:** on a Mac, the message box and other fields for prose underline
  a misspelled word, and a right-click on it offers corrections. macOS checks
  it, with the languages of your system settings; Axe downloads no dictionary
  and sends no text. Addresses, keys and code are never checked.
- **Right-click an empty place of a web page** for **Back** and **Forward**,
  where there is somewhere to go, and **Reload**.
- The most specific thing under the pointer decides: a picture, link or
  selected text in a message has its own menu. **Shift+F10** opens the menu of
  what has the focus, where the system has that key.
- **Long links** open up to 8,192 characters. For a longer one, or one with a
  user name or password in it, Axe says why it does not open it and offers
  **Copy link**. A page that did not load has **Copy link** too, and the
  address field always holds the full address.
- **Places you asked for** are not items and open where you asked: a pick for a
  split (**⌘D**, **⌘⇧D**, pane split buttons) or a new tab (**⌘T**), the
  overviews, store widgets and Control Plane chosen in **⌘K**, and what a bot
  opens with [`axe rc`](#5e-remote-control).

#### The Control Plane in a pane

A runtime sign-in in the Control Plane seals its code or key through
Desktop, so it needs no form page even on a plain `http` server, which gives
the page no WebCrypto
([Runtimes from the portal](runtimes-from-the-portal.md)). Each browser
pane loads a small preload (`desktop/src/preload/browser-pane.ts`) that asks
Main whether the page may seal; only the main frame of the connected
server's Control Plane origin gets `window.axeDesktop.seal`, and Main checks
the sender again on every call (`desktop/src/main/pane-seal.ts`). Main
verifies the form's signed spec and seals the values with the same code as
the first run (`desktop/src/shared/sealing.ts`); only the sealed reply goes
back to the page, which sends it to the server. Other pages get nothing.

### Keep a widget on another display

In the header of an overview such as Pulse or Runs, or a widget from the
store, choose **Open in new window**. You can also Tab to the button and
press Enter. Drag the window to the other display and use the green window
button to enter full screen. You can keep working in the main window or
close it on macOS. Links you click in the widget open in the main window,
which comes forward or opens again.

The canvas keeps its copy. Both views share the pane’s settings and live
data. **⌘W** in the widget window closes just that window. Closing the
source pane also closes its window. Browser, chat, document, blob and
individual task panes stay in the main window.

Leave the widget window open when you quit to restore it with that profile,
including its size, display and full-screen setting. If the display is
disconnected, the window opens on an available display.

### The window: chrome, workspace and companion

The window has three layers (`desktop/src/renderer/app.tsx`):

- **Chrome:** the strip across the top (it drags the window) owns all window
  and layout controls: the **Sidebar toggle** (in Full area mode) and **Search
  (⌘K)** after the traffic lights (or aligned left with the normal small inset
  while in native macOS fullscreen, where the traffic lights reveal from the
  top edge); on the right, the profile menu,
  the **Theme** toggle (switches light/dark appearance
  directly), and the simplified chat layout controls: **Side / Full-area
  chat** (**⌘⇧B** / **Ctrl+Shift+B**) and **Hide / Show chat**
  (**⌘B** / **Ctrl+B**; hides chat completely from either Side or Full mode and
  restores your last expanded mode when shown).
  Inner conversation headers hold only conversation and thread actions.
- **Workspace (Canvas):** the inset card under the strip (`desktop/src/renderer/canvas/`).
  When empty it shows the dot canvas; when populated it renders a recursive
  binary split-tree of the built-in widgets (`WIDGETS` in
  `packages/client-core/src/widgets.ts`) and those from the store, backed by the
  shared Main-hosted data hub (`@axe-os/data-hub`):
  - **Out of sight, no traffic:** a pane in a background tab (or behind a
    zoomed one), and every view of a hidden or minimized window, loads nothing
    while hidden and keeps its last data, drafts, scroll and selection. When
    shown it catches up with at most one load per view. Generated widgets
    follow the same rule. Unread counts and notifications stay live. A window
    merely covered by another app still counts as shown.
  - **Document comments** work as in the portal, on the same threads
    ([Docs store](../concepts/docs-store.md)). **Comments** is beside **Info**,
    or above the doc in narrow panes and reading mode.
  - **HTML pages:** an HTML doc, also one in a folder or an older version, and
    an HTML blob open as the rendered page, in a pane and in the preview, as
    on the web portal (`HtmlDoc` in `packages/ui`). **Source** shows a doc's
    markup in the code viewer. The page keeps its own colours and animations;
    its scripts, forms and nested frames never run, and it reaches neither the
    app nor your sign-in. Main serves it from its own origin (`axe-html:`) with its
    own CSP. Its links follow [the click rule](#open-an-item-the-click-rule),
    and app shortcuts work with focus in the page. In a narrow pane
    **Contents** and **Details** fold above the page. A new version of an open
    doc shows in place. A blob over 16 MiB has no preview.
  - **Viewers, browser/POC panes & preserved chat:** `axe.doc` (with
    the left `Contents` rail on wide panes and a collapsible `Contents`
    disclosure on narrow panes for Markdown and HTML docs, plus `Info | Comments`,
    version history, and a per-pane **Enter / Exit reading mode** toggle in the
    pane header that slides away the metadata/history rail, collapses
    `Contents`, and expands the document body across the freed pane width while
    preserving scroll position, text selection, and prior rail state on exit;
    recognized source/config files such as Python, TypeScript/JavaScript, Rust,
    Shell, JSON, YAML, and TOML render in a read-only monospaced code
    viewer with light/dark syntax colors, a quiet line-number gutter excluded
    from selection, language cue, optional line wrap, bounded highlighting on
    large files, and exact source copy without line numbers or active
    execution, while unknown text files fall back to whitespace-preserving
    plain text; Markdown docs and task specifications resolve canonical
    `blob:<sha256>` image references—alongside relative or active-server
    (including its `b.<host>` / `b-<host>` blob host) `/api/blobs/<sha256>` and
    `/b/<sha256>` URLs—through Main's authenticated
    profile-scoped `axe-blob://` protocol without expiring links, route clicks
    to `axe.blob`, reject browser object URLs and unsafe schemes, draw each by
    its stored type (an image inline, video and audio with native controls and
    seeking, any other file as a row that opens its preview), and say what is
    wrong, beside the alt text, when a blob is missing or cannot be shown),
    `axe.blob` (image fit/actual, video and audio players, text previews and
    rendered HTML), and
    `axe.task` (`Spec | Artifacts | Events | Runs`, where **Runs** lists actual
    runs with status, duration, and runtime/model and opens one in the run
    view of `axe.run`) keep the source content read-only. `axe.run` shows one
    run of a task or of a bot (`{"source": "task" | "bot", "runId": N}`), live
    or finished: what started it, then its messages and steps in order, one
    line each (click one for its input and output), with filters and **Details**
    (runtime, cost and tokens when it ends, prompts). It keeps to the newest
    step until you scroll up, reads the log only while it is open and never
    controls the run. `axe.chat`
    wraps the existing chat surface with sending preserved. `axe.browser` hosts
    the authenticated Control Plane, ordinary websites, and `tunnel:` POCs in
    Main-managed isolated `WebContentsView`s (`persist:axe-browser-<profile>`,
    zero hub/privileged IPC in external web pages, and a plain Chrome user agent
    for the bundled Chromium without Axe or Electron tokens; the Control Plane alone may
    seal a sign-in through Desktop, [below](#the-control-plane-in-a-pane)) with a unified single-row
    pane header combining back/forward/reload (stop while loading), a quiet
    unfocused address display (HTTPS/HTTP indicator, clear domain, dimmer
    clipped path) that reveals the full editable URL on focus (**⌘L** /
    **Ctrl+L** from the page focuses and selects it, as in a web browser;
    **Enter** navigates and **Esc** restores it, each handing the keyboard back
    to the page), keyboard per-pane zoom (**⌘+** / **⌘=**,
    **⌘-**, **⌘0**; **Ctrl** on Linux/Windows, `50%–200%` without zooming the
    rest of the app), origin-scoped Control Plane session handoff with sign-in
    recovery, read-only tunnel metadata/expiry states, host-controlled
    scheme/popup policy (routing safe new-window targets into sibling canvas
    panes), an **Open in Browser ↗** escape button alongside the shared pane
    controls (collapsing secondary split/zoom actions into an overflow menu at
    narrow widths), and automatic modal/overlay occlusion hiding so dialogs,
    ⌘K, and RC consent are never obscured (the page steps aside only while a
    dialog or menu actually covers the canvas, and reloads in place after a
    profile **Retry** or reconnect). App shortcuts work while a web page (the
    Control Plane included) or a generated widget has focus: **⌘K**,
    **⌘B**, **⌘⇧B**, **⌘T**, **⌘W**, **⌘1**–**⌘9**, **⌘.**, **⌘,**,
    **⌘⌥←/→/↑/↓** and **⌘⌃←/→/↑/↓** (**Ctrl** on Linux/Windows) act on the
    app and never reach the page, and **⌘F** opens Axe's
    [find](#find-in-a-pane-or-a-preview) (while it is open, **⌘G**, **⌘⇧G** and
    **Esc** are find's too). Every other key is the page's, including
    **⌘D**, **⌘[** / **⌘]** and **⌘⇧Z**, which the app leaves to a focused
    page as it does to a text field.
  - **Terminal** (`axe.terminal`, **Terminal** in **⌘K**): your own shell on
    this computer or on a node. **Local** needs no server and no network. Only
    your choice starts a shell, so a pane that an agent opens, a preview and a
    restored canvas wait for your click.
    - The list has your nodes below **Local**, with why one takes no shell now
      (offline, too old, or turned off there). This computer shows once, as
      **Local**, also when it is a node. A click on the name in the pane's
      header switches to another one, which ends the shell that runs.
    - A [node's shell](../primitives/tunnel.md#a-shell-on-a-node) needs your
      own API key and a server with node shells. It also ends when the
      connection is lost or it is idle for 30 minutes: use `tmux` on the node
      to keep work going.
    - **Owner access** lets `axe` commands in the node's shell you start next
      act as you, as [`axe shell --owner`](../primitives/tunnel.md#a-shell-on-a-node)
      does. The header shows **Owner** meanwhile. It is off each time, after
      **Reconnect** too, and only you can turn it on.
    - The shell goes on while its pane is in another tab, moves, or is in a
      window of its own. Closing the pane or quitting Axe ends it, with what
      runs in it. When it ended, its output stays readable above
      **Reconnect**, which starts a new shell, and **Switch source**. After Axe restarts, the pane
      shows **Session ended**, without the old output.
    - On macOS every **Ctrl** key goes to the shell, and **⌘** shortcuts to
      Axe (**⌘C** and **⌘V** copy and paste). On Linux the shell gets **Ctrl**
      too: **Ctrl+Shift+C** and **Ctrl+Shift+V** copy and paste,
      **Ctrl+Shift+X** leaves the terminal, and **Ctrl+.** stays Axe's.
      A link follows [the click rule](#open-an-item-the-click-rule).
    - An agent cannot type into a terminal or read its text. It sees one only
      in a screenshot, which [asks you as for any pane](#5e-remote-control).
      What a terminal shows is in no log.
  - **Read-only overviews**, opened
    from **⌘K** (**Tasks**, **Cost & Usage**, **Runs**, **Attention**,
    **Services**, **Fleet**, **Goals**, **Pulse**) or
    with `workspace.pane.open`:
    - `axe.tasks` is the task board: counts of in-progress, escalated,
      waiting (including blocked) and pending tasks, a filter row (**Active**,
      **Escalated**, **Done**, **All**, owner, label, a search over `#id`,
      title, owner and labels, and sort by recently updated, newest or task
      id) and a dense list showing each task's state as an icon and text tone.
      It updates live as tasks change and shows the newest 200 matches with a
      count of the rest. The header names the scope
      (`Active · atlas · axe-os`) and counts escalated tasks.
    - `axe.cost` shows estimated spend for the last **24h**, **7d** or
      **30d** (`GET /api/stats/cost`): the total with runs, tasks done and
      cost per task, a daily bar series (7d and 30d, a tooltip per day), and
      a breakdown by **Model**, **Runtime** or **Bot** (the bot with the tasks
      it owns), top rows plus *Other*. Runs with no recorded usage are
      counted, not guessed.
    - `axe.runs` merges task runs (`GET /api/runs`) and bot runs
      (`GET /api/bot-runs`), the latest 100 of both together, newest start
      first:
      counts of running runs (in tasks, in bots) and recent failures, a
      filter row (**All**, **Running**, **Failed**; task and bot runs, task
      runs or bot runs) and a list with each run's task (`#id` and title) or
      bot and context (`Background`, `Chat 12`, `Telegram`), its outcome as a
      dot and text tone (running, done, failed, interrupted when the node
      stopped or reconciled it), runtime, duration and start; a running run
      also shows what it is doing. It updates live as runs start, report and
      end. Each row opens its run in `axe.run`.
    - `axe.attention` lists what waits on you: every escalated task with
      what it asked and its category from its latest escalation
      (`GET /api/asks`), decisions and approvals first, then the longest
      waiting; and the cards bots sent in the last **24h**, **7d** or **30d**
      that are not rated yet. Counts of escalated tasks, decisions, cards and
      the oldest escalation sit on top, and the header counts escalated tasks.
      A card about a task opens the task; a card with no task opens the chat
      with its bot.
    - `axe.services` lists every service (`GET /api/services`): counts of
      running, scheduled, failing (crash looping, restarting, could not
      start, or a failed scheduled run) and stopped services, a filter row
      (**All**, **Long-running**, **Scheduled**, **Failing**; one node), and
      each service's owner, state as a dot and text tone, node and uptime,
      next restart or next run, with its schedule or last exit below.
      Clicking a service opens the last 100 lines of its log below it
      (`GET /api/services/<name>/logs`, read on its node); clicking again
      closes it. The view never carries a service's env, command or paths.
    - `axe.fleet` shows each node (`GET /api/nodes`) as a card: online,
      draining or offline, its version, CPU, memory and disk now as quiet
      bars (amber past 85%) and the task runs, bot runs and services on it,
      from its latest sample (`GET /api/node/metrics?node=`); then the
      runtimes of every node (`GET /api/runtimes?node=`), grouped by node when
      there are several, with their login and health (ready, rate limited,
      needs login, failing) and the last failure. A node that is offline or
      does not answer says so in its own group. Counts of nodes online, runs,
      ready runtimes and those needing a look sit on top. It only shows: a
      click on a node or a runtime opens it in [Settings](#nodes).
    - `axe.goals` has two tabs. **Goals** (`GET /api/goals`): open goals
      (or **All**), active ones first, with their state, intent, bots and
      this week's spend against the budget; an active goal with no next
      action reads *Idle*, and spend past the budget reads in the alert tone.
      Clicking a goal opens its intent, owner, bots, labels, deadline and
      budget in full below it. **Routines** (`GET /api/routines`): each
      routine's schedule, the title of the task it creates and when it fires
      next (paused and, under **All**, archived ones too); clicking one opens
      the task its latest firing created. The view never carries a
      routine's task spec or pre-check command.
    - On iPhone and Android, open **Pulse** from a pin, a link or Search.
      Pick a bot to see its work, activity over the last 14 days, services
      and routines. Tap a day for its numbers, a task to open it or a routine
      to see its latest task. Under **Runtimes** each model’s limit appears
      below the account quota. While the phone reconnects it marks the last
      known work and stops the dots. Reduce Motion keeps them still.
    - `axe.pulse` is the whole instance on one page. **Live work** draws a
      moving dot for every live run between its bot and its node, with one
      dot per task around them in the same state colors as in chat: queued
      and blocked work beside its bot, escalated work and what was done in
      the last three hours beside its node (**No node** holds escalated work
      that was never placed or whose node was removed). Hover a dot for its
      name and what it waits on; click it, or a row in the task list, to open
      the task.
      Below are the nodes with their load, every node's runtimes with their
      quota (a column per node when there are several; the ready and running
      counts cover the nodes that are online and answered), 14 days of spend,
      completed tasks and your attention (or runs started) by hour, then
      tasks, services and routines. The bot menu narrows the page
      to one bot. The dots hold still under reduced motion.
    - Rows open by [the click rule](#open-an-item-the-click-rule): a click
      previews. **⌘-click** opens the task or run in a pane beside the view, and
      the next **⌘-click** reuses that pane.
    - Filters, range and breakdown are pane config, so they persist with the
      workspace and an RC `workspace.pane.open` can set them
      (`config: {"filter": "escalated"}`, `config: {"range": "30d"}`,
      `config: {"filter": "failed", "source": "task"}`,
      `config: {"since": "30d"}`, `config: {"filter": "failing", "node": "vm"}`,
      `config: {"tab": "routines", "filter": "all"}`,
      `config: {"bot": "atlas", "lens": "runs"}`).
  - **Pane interactions & persistence:** drag split gutters to resize (double-click
    for 50/50), drag pane headers to swap, **⌘D** / **⌘⇧D** (or the pane header
    split buttons) to open global **⌘K** search and place the chosen resource to
    the right or below that pane without cloning or advancing the automatic split
    counter, **⌘⌥←/→/↑/↓** or **⌘[** / **⌘]** for focus, **⌘⌃←/→/↑/↓** for
    5% keyboard resize, **⌘⇧Z** for non-destructive **canvas-only** pane zoom
    (keeping Side Chat visible; opening a link or split result restores the split
    layout), **⌘T** (or **File → New Tab** / **+**) to open global **⌘K**
    search in new-tab mode: the result you pick opens in a new canvas tab
    (revealing the canvas alongside chat if Full-area chat hid it), and
    dismissing the search (**Esc** or a click outside) creates no tab; and
    **⌘W** (or **File → Close Pane**) to close the active canvas pane. A canvas
    tab is never left empty beside other tabs: closing a tab's last pane (by
    you or by an agent) closes the tab and selects its neighbor, as in a
    browser, while the only open tab stays as an empty canvas with its hints;
    empty tabs beside others are also dropped when a saved workspace loads.
    None of this closes or hides Axe (also when a browser or generated
    widget view is focused, while respecting open modals and focused text
    inputs; UI view only, preserving underlying resources). Each canvas tab owns
    its own independent split-pane tree, focus, zoom, and preserved widget
    state (inactive native browser and generated views hide without reloading).
    The tab rail hides automatically when only one tab is open (reclaiming the
    full space for the canvas) and appears as soon as a second tab is created;
    when visible it defaults to the **top** edge and can be placed on any of the
    four edges (**top**, **left**, **right**, **bottom**), persisted per
    profile; **left** and **right** rails collapse into a compact icon rail with
    tooltips and an expand control, and tabs can be renamed inline (double-click
    or **F2**) or closed explicitly with unsaved-work guards. Drag a tab along
    the rail to reorder it (a thin line marks where it lands; **Esc** cancels),
    or press **⌥↑** / **⌥↓** (**Alt+Up** / **Alt+Down**; **⌥←** / **⌥→** also
    on a top or bottom rail) on the focused tab; the order persists with the
    tabs and the tab numbers follow it. **⌘1**–**⌘8**
    (**Ctrl+1**–**Ctrl+8**) select the first to eighth tab and **⌘9**
    (**Ctrl+9**) the last tab, as in a browser (a number beyond the open tab
    count does nothing; a tab's tooltip shows its shortcut); they work from the
    composer and from focused browser or generated widget panes, and reveal
    the canvas alongside chat if Full-area chat hid it. Use **⌘⇧W**
    (**File → Close Window**) or the window close button to hide/close the
    window, and **⌘Q** to quit. When the active tab canvas
    is empty (including after closing the last pane, and outside Full-area chat),
    quiet centered shortcut hints teach **⌘K** (**Ctrl+K**) — *Search* on the
    first row, with **⌘B** (**Ctrl+B**) — *Show / hide chat* and **⌘⇧B**
    (**Ctrl+Shift+B**) — *Side / full chat* side by side on the second row. Hints stay visible when chat is hidden on an empty canvas and never
    overlay populated panes. Narrow windows switch to a focused reading pane
    with top switcher pills. Tabs, rail placement/collapse, layouts, widget
    configs, and bounded pane UI state
    persist per profile.
- **Companion:** the chat, one surface in three presentation states that glide
  smoothly, in and out (hiding from Full glides the whole Full chat out, the
  show played backwards) (`desktop/src/renderer/hud-store.ts`, `companion-motion.ts`,
  `shared/shortcuts.ts`):

| Form | What it is | Get there |
|---|---|---|
| **Side** | the chat docked full height on the companion side; the workspace makes room | **⌘B** (**Ctrl+B**) or **Show chat** from Hidden when Side was last active (focuses composer); **⌘⇧B** (**Ctrl+Shift+B**) or **Side chat** from Full; opening a canvas pane or tab from Full (e.g., **⌘-clicking** a link or ref) |
| **Full** | the padded rounded full-area chat inset below the title bar with an animated left chat sidebar; a new profile starts here | **⌘⇧B** (**Ctrl+Shift+B**) or **Full-area chat** from Side or Hidden; **⌘B** (**Ctrl+B**) or **Show chat** from Hidden when Full was last active |
| **Hidden** | chat truly hidden with no floating HUD bar, canvas gutter, or hit region; preserves active chat, thread, unsent draft, attachments, scroll position, `lastExpanded`, and side width | **⌘B** (**Ctrl+B**) or **Hide chat** from Side or Full |

- **Reload and relaunch:** a reload (**⌘R**) or quitting and reopening Axe
  brings each profile back as you left it: the chat's form (Side, Full or
  Hidden, and which one **⌘B** reopens), the open chat and thread (and
  whether it is focused), the Full chat list collapsed or not, the canvas (tabs, active tab, splits and their
  sizes, the item in each pane), the Settings section shown last, the side
  and sidebar widths, and unsent drafts. Open layers (⌘K, a preview, a
  popover, a reply, a recording, remote control prompts) start closed. A
  chat, thread or pane that no longer exists is left out; the rest of the
  layout stays.

- In **Full** mode,
  the left sidebar, **Bots**, displays two-line chat rows with two-letter monogram
  tiles (a paused bot says **Paused**; **+** makes a [new bot](#bots), and
  **···** on a row, shown while you point at it, has the bot's menu), honest status/thread subtitles, and a bounded inline thread sublayer
  (up to four threads beneath an expanded chat, sorted unread-first then by
  last active time (a new message, not a rename) without promoting an
  already-read selected thread; unread
  dots mark unread threads separately from the raised selection pill). Opening
  an unread thread marks it read and clears its unread indicator immediately
  while holding its sidebar row in place until you navigate away, then smoothly
  animates rows into their updated unread-first/activity order in both the
  inline list and the full thread-list page (instant under reduced motion).
  Chat rows, expanded bot groups, and visible thread rows animate smoothly into
  their new positions when unread or activity updates change their order
  (instant under reduced motion). Clicking another
  bot smoothly animates bot-section expansion and collapse (instant under
  reduced motion). Clicking **All N threads · Filter…** pushes a full-sidebar
  thread browser page in from the right (with Back / **Esc** sliding it right
  out and restoring root scroll position, expanded state, and focus) for
  cursor-paged search and optional archived threads. The page, its filter
  text and archived toggle stay put when you switch to Side and back (**⌘⇧B**
  or the top-bar button) or hide and show chat (**⌘B**); only Back or **Esc**
  returns the sidebar to its home list. Drag the sidebar's right
  edge (or focus the separator and use arrow, Home, or End keys; double-click
  to reset) to adjust the sidebar width from 200 to 420 px (clamped to the
  window); the width is saved per profile and shared by both sidebar pages.
  Clicking the chat title opens an anchored local switcher (**Side**: bots,
  recent threads, the open bot's menu and a **Global search… ⌘K** footer;
  **Full**: a scoped thread switcher for the active chat, with the same menu). The sidebar slides open and closed smoothly
  (docked on wide windows, overlay drawer on narrow windows; instant under
  reduced motion), preserving scroll position and returning focus to the toggle
  button on close. Docked, drag the side's inner edge (or focus it and use the
  arrow keys) to set its width from 320 to 560 px; the width is saved with the
  profile.
- **Esc** closes only the topmost thing: the Preview Modal, ⌘K, a voice recording,
  a local title popover, a pushed sidebar thread page, a narrow chat-list
  drawer, a reply quote, a focused thread (back beside the main chat), the
  thread, and then **Full** (returning to **Side**
  chat rather than hiding chat). Docked (**Side**) or **Hidden**, Esc never
  hides chat. Below ⌘K and the other layers, Esc goes only to what has focus:
  pressed in a canvas pane (a web page, its address bar, or any other pane) it
  stays with that pane and never changes the chat; click into the chat to use
  it there.
- **⌘K** opens global search, always centered across the full window (whether the
  companion is full-area, docked left/right, hidden, or resized) over a scrim;
  selecting a normal chat, thread, or bot reveals chat when hidden (while canvas
  `axe.chat` panes stay independent), and blocking app dialogs stay above it.
  - **Enter** or a click on a task, doc, blob or URL previews it, and **⌘↵** and
    **⌘⇧↵** put any result on the canvas
    ([the click rule](#open-an-item-the-click-rule)); the footer shows what each
    key does for the selected result.
  - Type any text to search bots, threads, chats, tasks, docs, blobs, store
    widgets, **Control Plane**, and the **Tasks**, **Cost & Usage**,
    **Runs**, **Attention**, **Services**, **Fleet**, **Goals** and **Pulse** overviews
    (typing `tasks`, `board`, `cost`, `usage`, `runs`, `activity`,
    `attention`, `escalations`, `asks`, `services`, `cron`, `fleet`, `nodes`,
    `runtimes`, `goals` or `routines` offers them; choosing one focuses the one already open in the tab, else opens it
    beside the focused pane, or in a new tab with **⌘⇧↵** / **⌘⇧-click**)
    together (backed by permission-scoped `GET /api/chats` and `GET /api/search`
    metadata-only search, including `#<id>` task lookups, and the `widgets/`
    doc listing), or pick a filter from the quiet filter row below the input
    (**Bots**, **Threads**, **Tasks**, plus **More** for **Docs**, **Blobs**
    and **Widgets**) or type a leading prefix (case-insensitive, singular
    or plural):
    - `bot:` / `bots:` lists bot/direct chats (including bots with no chat yet).
    - `thread:` / `threads:` lists threads and searches thread titles and
      parent-bot context.
    - `task:` / `tasks:` lists tasks (including `#<id>` lookup).
    - `doc:` / `docs:` lists docs.
    - `blob:` / `blobs:` lists blobs.
    - `widget:` / `widgets:` lists the overviews, marked **Built-in**, then the store widgets (see
      [Store widgets](#store-widgets) below) by title and id; picking
      one mounts it in a canvas pane (**⌘⇧↵** for a new tab).
  - Selecting a suggestion or typing a recognized prefix at filter position
    commits an atomic filter pill ahead of an independent free-text query;
    selecting another filter replaces the active pill. Press **Backspace** at
    the start of the query (or click **×**) to remove the filter pill in one
    press while keeping your query text intact. URLs (`https://…`), colons
    inside ordinary text (`error: timeout`), mid-query tokens, and unknown
    prefixes stay searchable literal text, and combined prefixes (such as
    `bot: thread:foo`) apply only the first scope while keeping the remainder
    literally.
  - Paste or type an explicit `http://` / `https://` URL (including local
    hostnames, ports, paths, queries, and fragments) or an unambiguous bare
    domain (such as `example.com/docs` or `localhost:3000/app`) in unfiltered
    **⌘K** to get a **Web page** result instead of *No matches*. It opens like
    any item, and nothing loads while you type.
    Unsupported or dangerous schemes (`javascript:`, `file:`, `data:`, etc.)
    are rejected and never navigate.
  - Filters and global resources paginate through the server
    (`GET /api/chats?kind=direct|thread` and `GET /api/search?cursor=…`; older
    servers without `/api/search` keep chat search working and note the missing
    resource search honestly).
  - Opening **⌘K** from a pane's split button or **⌘D** / **⌘⇧D** attaches a
    one-shot split placement intent for that pane and direction; choosing a
    resource splits that pane directly, while **Esc**, clicking away, failing,
    switching workspaces, or running a shell command (such as **Take over**)
    clears the intent without altering the layout.
  - Type `settings`, or the name of a section such as `voice`, `remote
    control` or `notification rules`, to open [Settings](#settings) there.
  - Type what you want to do, such as `undo`, `theme`, `sidebar`, `layouts` or
    `updates`, to run that command, or the name of a saved
    [layout](#canvas-layouts-and-undo) to open it.
- **⌘F** (**Ctrl+F**) finds text [in the pane or preview you are in](#find-in-a-pane-or-a-preview).
- **⌘,** (**Ctrl+,**) opens [Settings](#settings).
- **⌘.** takes control back from a bot driving the window
  ([Remote control](#5e-remote-control)).
- With **Reduce motion** on in macOS, forms change at once.

### Find in a pane or a preview

**⌘F** (**Ctrl+F** on Linux/Windows) searches the focused doc, task, run,
chat, thread, overview, text file, HTML page, web page, terminal or store
widget, or the preview when one is open.
Its header turns into the find field, with your last search there selected.

- Every match is marked, the current one more strongly, and the field says
  where you are, such as *3 of 14*. Upper and lower case count as the same.
- **Enter** or **⌘G** goes to the next match and **⇧Enter** or **⌘⇧G** to the
  previous one; past the last match it starts again at the first.
- **Esc** or **Done** closes find, takes every mark away and leaves you at the
  match.
- A match inside a closed step of a run, a goal or a **+N more** list opens it.
- In a doc, find searches the doc's own text, not its contents list, details or
  comments. In a run it searches the steps that are loaded.
- Each pane keeps its own search, so find can be open in two panes at once.
- In web pages and store widgets the marks have the browser's own colors.

In a chat or a thread, find covers the whole history, also the messages that are
not loaded:

- It starts at the newest match. **Enter**, **⌘G** and **↑** go to the older
  one, **⇧Enter**, **⌘⇧G** and **↓** to the newer one. An older message is loaded
  when you reach it, and a long message opens at its match.
- It searches what messages show: their text, voice transcripts and the buttons
  you pressed, not file names, formulas, diagrams or replied-to quotes.
- A chat's find leaves out its threads. Each thread has its own.
- While a match is current, new messages do not move the chat.
- *recent only* beside the count means that older messages could not be
  searched, for example because the server is older than the app.

In a terminal, find covers the screen and the scrollback:

- It starts on the screen; with no match there, at the closest one above.
- New output is counted as it arrives. The match you are at stays in view.
- The shell gets nothing of what you type in the field. On a Mac **Ctrl+F** still
  goes to the shell; on Linux/Windows, where **Ctrl+F** is the shell's too, press
  **Ctrl+Shift+F** in the terminal.

An HTML page kept in the store is searched as you see it, or as code under
**Source**. In a stored folder, find does not search the HTML pages in it: open
the page itself.

To find an item by its name anywhere, use **⌘K**.

### Canvas layouts and undo

- **Undo canvas change** and **Redo canvas change** in **⌘K** take back and
  repeat what happened to the canvas: panes and tabs opened, closed, moved or
  resized, by you or by a bot (up to 50 steps, until Axe restarts).
- **Canvas layouts…**, in **⌘K** and in the tab rail's menu, keeps the canvas
  with its tabs, panes and sizes under a name (up to 30 for each profile, on
  this Mac). Opening one replaces what is on the canvas; **Undo canvas change**
  brings that back. With a name that exists, **Save** becomes **Replace**.

### Settings

Open **Settings** with **⌘,** (**Ctrl+,** on Linux/Windows), from **Axe** →
**Settings…** in the macOS menu bar, or from the profile menu in the chrome
strip (**Profile** → **Settings**)
(`desktop/src/renderer/components/settings-dialog.tsx`). It opens on the section
shown last, also when the window was closed or a web page or widget has focus.
**⌘K** finds each section by name. The left rail has two groups:

| Group | Sections | Saves |
|---|---|---|
| **Profile** (per server): the profile picker names the profile shown, **Local** or **Remote**, **Active** or **Idle** | **Connection** (profile name; a local server's directory, listen address and status, or a remote server's URL, API key and **Test Connection**; **Reset…** for the paired Telegram account; **Delete Profile…**); **Bots** (applied at once; see [Bots](#bots)); **Nodes** (this Mac's own node first; applied at once; see [Nodes](#nodes)); **Runtimes** (applied at once; see [Runtimes](#runtimes)); **Routing** (applied at once; see [Routing](#routing)); **Notification Rules** (applied at once; see [Step 5d](#5d-notifications)) | Connection with **Discard** / **Save** or **Save & Reconnect**; the others at once |
| **Axe** (this Mac) | **General** (theme — **System**, **Dark** or **Light**; the title-bar theme icon switches light/dark directly; **App icon**, see [App icon](#app-icon); **Open web links in**, see [the click rule](#open-an-item-the-click-rule); and **Companion side**, left or right, saved with the active profile), **Remote Control** (see [Step 5e](#5e-remote-control)), **Voice** (voice input's model, microphone and language; see [Step 5c](#5c-voice-input)), **Notifications** (see [Step 5d](#5d-notifications)), **CLI** (see [Step 4](#4-install-axe-in-path)), **Privacy** (see [Step 6c](#6c-privacy-and-problem-reports)), **Updates** (see [Step 6](#6-updates-and-check-for-updates)) | At once |

The header of a Profile section holds **Copy Shell Env** and **Open Portal ↗**
for the profile shown. Picking another profile in the rail only shows its
settings: it stays **Idle** until you click **Switch to this profile** (or
switch from the profile menu or the menu bar), and **Open Portal ↗** works for the
active profile only. Picking another profile or closing Settings with unsaved
edits asks **Discard unsaved changes?** first.

#### Bots

**Settings → Bots** shows the profile's [bots](../primitives/bot.md) in the order
of the sidebar, with what each does now and the runtime it uses
(`desktop/src/renderer/components/bots-settings.tsx`). A click on one opens its
page: its goals, services, next routine and cost this week on top, then what it
runs on and what it is. Every change applies at once, on the server.

| Action | What it does | Asks first |
|---|---|---|
| **New bot** | A name, what it is for, a runtime and a node. Its chat opens when it is made. When no runtime is ready, the page offers to log one in | No |
| **Pause…** | Ends its run. It answers nothing until **Resume**; what comes in waits. Its services and running tasks go on | Yes |
| **Stop run…** | Ends what it is doing now. A new message starts it again | Yes |
| **Runtime**, **Backup** | What it thinks with, and what stands in when that cannot work. A new runtime starts a fresh session. Not while it works | On its page |
| **Nodes** | Where it lives, and where else it may work. Taking a node away or moving names the runs, services and files that end or stay behind | When something stops |
| **Identity**, **Conduct** | Who it is, and the rules it keeps to. What you write stays until you save or discard it | No |
| **Labels**, **Repos**, **Long runs** | What it is about, the code its runs get, and when a long run is reminded to hand the work to a task | No |
| **Telegram** | Connects a Telegram bot with its token, pairs your phone with a link or a code to scan, replaces the token, turns it off or disconnects it ([Telegram](telegram.md)) | To turn off or disconnect |
| **Rename…** | Its chats, tasks and routines stay with it. Not while it works | In its dialog |
| **Reset session…** | It forgets what it has in mind; notes, chats and history stay. This cannot be undone | Yes |
| **Archive…** | Stops it, drops what waits for it and hides it from the lists. If it owns open work, you pick the bot that takes it over and keeps it | Yes |

**Archived**, the last line, lists the archived bots; **Bring back** turns one on
again.

If a bot changed its own identity or conduct while you were writing, Axe shows
the text as it is now and does not save over it: **Use that one** or **Keep
mine**. A Telegram token goes to your server only, which seals it. Axe does not
show or keep it.

**⌘K** finds each bot's page by its name with a word such as `settings`,
`runtime` or `telegram`, and `new bot`. Without a connection the last data stays,
with its age, and every action is off; nothing is saved up for later. What your
key may not do is off, with the reason, and what the server does not have is not
shown. A bot can open these pages with `axe rc`, but only you can press the
actions.

#### Nodes

**Settings → Nodes** shows the computers the profile's bots work on
(`desktop/src/renderer/components/nodes-settings.tsx`): this Mac first, with the
switch that turns its [node](../concepts/architecture.md) on and off, then the others with
their state and load. A click on one opens its page: its load on top, then its
bots, runtimes, services, speech-to-text model, labels, log, version and key.
This Mac's page also has its key, its folder and why it is not connected. A
click on a node in the **Fleet** widget opens the same page, and a click on a
runtime there opens it under [Runtimes](#runtimes).

| Action | What it does | Asks first |
|---|---|---|
| **Add node** | Shows one command to run on the other computer, with a code that works once and for 10 minutes, and waits until that computer is there. Without a name, the first new node counts as that computer; **Not this one** keeps waiting. The code is gone when you leave the page | No |
| The switch of this Mac | On: this Mac works for the profile's server. Off: what runs finishes, its services stop, and it stays enrolled unless you check **Also remove** | To turn it off |
| **Drain** | No new task and no scheduled service run starts there. What runs finishes, and its bots go on answering. **Also stop its services** stops those too, until you undrain it | Yes |
| **Undrain** | It takes new work again, and starts the services that Drain stopped | No |
| **Speech-to-text** | The model it reads voice messages with. One it lacks is downloaded there, with its progress; **Cancel** stops that, and **Remove** deletes one that is not in use. A node that is offline takes your choice for when it is back | No |
| **Labels** | Words for your own overview, such as `gpu` or `room=lab` | No |
| **Move bots…** | Moves every bot that lives there to another node. It checks first and moves none unless all can go. Their sessions start over and their tunnels there close. The services of a bot with one node move along; a bot that may work on more nodes keeps only the new one, and its services stop until they are set up again. Axe names each before you confirm. If the node is offline and may still run one of them, that is the first thing it says, and the button is **Move anyway** ([why](../primitives/service.md#moving-a-service-off-a-node-that-is-away)) | Yes |
| **Change key…** | A new key, shown once. You choose how long the old ones still work. A node that joined with a code made its own key, which stays | Yes |
| **Fix stuck runs…** | For a node that broke: ends the runs it left open, and their tasks come to you. It needs a reason, and the server refuses it while the node is there | Yes |
| **Remove…** | Takes away its access. While bots live only there or runs are open, only **Remove it anyway** with a reason does it, and Axe names the bots that stop. A service it ran starts on another node once it stopped there, or after at most 60 seconds. This Mac is removed by the app itself, which also forgets its key here, and only once no bot lives only there | Yes |

Dictation in this app does not use a node's model: it has its own, under
**Voice** ([Step 5c](#5c-voice-input)).

**⌘K** finds each node by its name, each thing on its page (`logs workshop`),
`add node`, and `local node` or `speech to text` for this Mac. Without a
connection the last data stays, with its age, and every action is off; nothing
is saved up for later. What your key may not do is off, with the reason, and
what the server does not have is not shown. A bot can open these pages with
`axe rc`, but only you can press the actions.

#### Runtimes

**Settings → Runtimes** shows every [runtime](../concepts/runtimes.md) of the
profile's server, on all its nodes, and manages them without the Control Plane
(`desktop/src/renderer/components/runtimes-settings.tsx`). A runtime that needs
a login stops every bot on it, so what is broken comes first, under **To fix**,
with the one button that fixes it: **Log in**, **Switch 2 bots…**, **Retry**,
**Check** or **Install**. The **···** menu has the rest.

| Action | What it does | Asks first |
|---|---|---|
| **Add runtime** | Adds a tool on a node, installs its program if it is missing, and logs it in. It can be cancelled until the login is done | No |
| **Log in**, **Log in again…** | Opens the provider's page with a code, or takes an API key or token | No |
| **Check** | Tests the login now. A failed check puts the runtime under **To fix** with the reason | No |
| **Retry now** | Uses a runtime again before its limit is over | No |
| **Switch bots…** | Moves bots to another working runtime on the same node. They start over with a fresh session, which the page says before you press the button. A bot that is working now is left out | On its page |
| **Upgrade** | Upgrades the program for every runtime of that tool on the node. Running work goes on | No |
| **Rename…** | Changes only how it is shown | No |
| **Remove…** | Deletes its login. The question names the bots that stop. Refused while work runs on it | Yes |

A key or token is encrypted on this Mac so that only the node can open it; the
page shows the key it is locked to, and asks you first if that key changed
since the last time. Nothing you type is stored, and it is gone when you leave
the page.

A click on a runtime shows its limits, who uses it, its version and its last
error. **⌘K** finds each runtime by name, and with `log in`, `switch bots` or
`add runtime` the page for it. **Pulse**, the notice above the chat and runtime
notifications lead here too.

Without a connection the last list stays, with its age, and every action is
off; nothing is saved up for later. With a key that may not change runtimes the
actions are off and the page says so. An action the server does not have is not
shown. A bot can open these pages with `axe rc`, but only you can press the
actions.

#### Routing

**Settings → Routing** shows which runtime does which work and which one takes
over (`desktop/src/renderer/components/routing-settings.tsx`): the
[rules](../concepts/runtimes.md) for tasks, in the order the server applies them,
then each bot with its runtime and backup. The first line that fits a task
decides, so **Everything else** is last. Without a rule for it, a task starts on
any Claude and then on what its bot runs on. A line says so when nothing in it is
ready, no node has it, or another rule always comes first.

| Action | What it does | Asks first |
|---|---|---|
| **Add rule** | For tasks with a label, on a repo, of a bot or of a goal, for a kind of work, or for everything else: the runtime that does it, and the fallbacks in order. Only runtimes your nodes have are offered. The page warns when a bot's tasks would be left without a runtime that is ready, and names the rules the new one goes before | No |
| **Change…** | Puts a rule with other runtimes in the place of this one. Work is never without a rule in between | No |
| **Remove…** | The question says what takes over. What runs now goes on, and a started task keeps the runtime it began on | Yes |
| A bot's line | Its **Runtime** and **Backup**, the same page as under [Bots](#bots), and what the server tries for it, in order, with the reason. When runs on one channel have a rule of their own, you can look at each channel | On its page |
| **Check a task** | Finds a task by number or title and shows what the server tries for it, in order, and which rule decides: the same as `axe rule explain` | No |

A rule with several conditions, a model, an effort or a node, one for a channel,
and one that a bot made are shown whole. Axe only removes those; to change one
use [`axe rule`](../concepts/runtimes.md).

**⌘K** finds `add rule`, `check a task`, and a bot's page by its name with
`routing`. Without a connection the last rules stay, with their age, and every
action is off; nothing is saved up for later. What your key may not do is off,
with the reason, and what the server does not have is not shown. A bot can open
these pages with `axe rc`, but only you can press the actions.

#### App icon

**Settings → General → App icon** picks the icon in the Dock and **⌘Tab**:
**Light**, **Dark**, or **Auto**, which follows macOS's own light or dark
appearance, also when **Theme** is set to the other one. It changes at once and
stays after a restart. Until you choose, Axe is light and Axe Edge is dark; Axe
Edge has its **EDGE** label in both.

While Axe is not running, the Dock shows the icon it was installed with, and
Finder always does: changing that one would break the app's code signature.

## 4. Install axe in PATH

Desktop links its bundled `Contents/Resources/bin/axe` into `/usr/local/bin/axe`
first, falling back to `~/.local/bin/axe` when `/usr/local/bin` is not writable
(`desktop/src/main/cli/cli-installer.ts`). Desktop never edits shell profiles:
if `~/.local/bin` is not on your login shell's `PATH`, it displays the
`export PATH=…` line with a **Copy** button.

- The first run does not ask about it: bots run Axe's own `axe` without it.
  **Copy Shell Env** offers it when a terminal has no `axe` yet (**Install
  it…**).
- Open **Settings** from the profile menu →
  **CLI** (`desktop/src/renderer/components/cli-path.tsx`):
  - Click **Install axe in PATH** when no link is installed.
  - If your own `axe` is active, click **Use Desktop's axe…** and confirm
    **Use Desktop's axe** to move your existing `/usr/local/bin/axe` or
    `~/.local/bin/axe` to `axe.bak` and link Desktop's binary.
  - If the app moved or was replaced, click **Repair** in the title bar or
    **Repair Link** in Settings.
  - Click **Copy Shell Env** in the header of a **Profile** section of
    Settings to copy `export AXE_SERVER=…`, `AXE_CONFIG=…`, and
    `AXE_TOKEN_FILE=…` for the profile shown (`desktop/src/main/cli/shell-env.ts`;
    the key is written to a `0600` file, never copied to the clipboard).

Verify in a new terminal:

```sh
which axe
readlink "$(which axe)"
axe --version
axe upgrade
```

**What you should see:**
- **Settings** → **CLI** → **CLI PATH** shows **Desktop's axe** with
  the symlink path, and the menu bar shows `CLI: /usr/local/bin/axe` (or
  `CLI: ~/.local/bin/axe`).
- `readlink "$(which axe)"` points to
  `/Applications/Axe.app/Contents/Resources/bin/axe`.
- The `axe` on your `PATH` is Axe's. Axe Edge links it only while Axe is not
  installed; with Axe installed, Axe Edge's **CLI PATH** says Axe owns it, and
  there is no `axe-edge` command. Each app's local node puts its own bundled
  `axe` first on every agent run's `PATH`.
- `axe --version` prints the bundled binary's version and commit.
- `axe upgrade` leaves the binary untouched and exits 1 with
  "Error: axe is managed by Axe; update via Axe → Check for
  Updates" (`crates/axe/src/upgrade.rs`).

## 5. Menu bar tray and launchd daemons

Closing the Desktop window hides it; the menu bar item stays active
(`desktop/src/main/tray/tray-menu.ts`, `desktop/src/main/supervisor/launchctl-supervisor.ts`).

Click the Axe icon in the macOS menu bar: the Axe mark, solid when
connected, dimmed when not, and dimmed with a dot when something failed
(`desktop/src/main/tray/tray-icon.ts`).

**What you should see in the menu:**
- Status header: `Axe OS — <profile> · Connected` (or `Connecting…`,
  `Offline`, `Switching…`, `Failed`).
- `Server: Local 127.0.0.1:8790 · v…` (or `External …` / `Remote …`).
- `Local Node: Running` (or `Running · N active runs`, `Stopped`, `Off`).
- `CLI: /usr/local/bin/axe` (or `~/.local/bin/axe`, `Manual …`, `Not in PATH`).
- Navigation: **Open Axe**, **Open Portal in Browser ↗**,
  **Switch Profile…** (switching stops the previous profile's daemons before
  starting the next; only one profile is active at a time).
- Daemon controls (when Desktop manages a local server or node):
  - **Restart Local Daemons**
  - **Stop Local Daemons**
  - **View Logs** → **Server Log** / **Local Node Log**
- Quit actions:
  - **Quit Axe** (`⌘Q`): quits the Electron app while leaving the `launchd`
    daemons running.
  - **Quit Axe & Stop Local Daemons**: stops and unloads the `launchd`
    agents before quitting.

If a local node has active runs when you switch profiles, restart, stop, or
quit-and-stop, Desktop asks before stopping (`desktop/src/main/index.ts`):
**Drain & Switch** / **Drain & Restart** / **Drain & Stop** / **Drain & Quit**
(sends `SIGUSR1` so active runs finish first), the corresponding **Force …**
action, or **Cancel**.

Verify `launchd` state from a terminal:

```sh
ls -la ~/Library/LaunchAgents/io.axe-os.*.plist
launchctl print "gui/$(id -u)/io.axe-os.server" | head -n 20
launchctl print "gui/$(id -u)/io.axe-os.node" | head -n 20
```

**What you should see:**
- While running: `io.axe-os.server.plist` and `io.axe-os.node.plist` exist in
  `~/Library/LaunchAgents/`, and `launchctl print` reports `state = running`
  with a live `pid`.
- After clicking **Stop Local Daemons** in the menu bar: the menu shows
  `Local Node: Stopped` (and `Server: Local … · Stopped`), the plists are
  removed, and `launchctl print` reports the service is not found. Clicking
  **Restart Local Daemons** brings them back to `Running`.
- After **Quit Axe** (`⌘Q`): the app exits, the menu bar icon disappears,
  and `launchctl print` still shows the daemons running; relaunching Axe
  adopts them without restarting.

## 5b. A local node on a remote server

A remote profile with **Also run a local node on this Mac** enrolls this Mac
as a node of that server before the node first starts
(`desktop/src/main/node/node-enroller.ts`): Desktop gets a 10-minute join code
with the profile's API key and runs the bundled `axe node join` for it, so the
node makes its own Ed25519 key on this Mac and the server pins it. The key is
kept encrypted with the other keys (`safeStorage`, the macOS Keychain); the
node reads its working copy, `profiles/<id>/node/node-identity.json` (`0600`).
The node asks for this Mac's host name; when the server already has a node of
that name, it enrolls as `<name>-2` (then `-3`, …): an existing node is never
taken over. The server pins this Mac by its hardware UUID (`macos:<UUID>`),
which stays the same on every network; a node that joined when the pin was
the host name moves to the UUID at its next connect. Each start first asks
the server whether it still has the node: once it was removed there (`axe node
rm`, **Nodes** in the portal), Desktop joins this Mac again as a new node
(names are never reused, so it gets the next suffix). The node itself
authenticates by its own key only: it needs no API key or `AXE_TOKEN`.

Turning the node off (the switch of this Mac in **Settings** → **Nodes**) asks
**Stop local node `<name>`?**: **Drain & stop** lets its runs finish, stops it
and keeps it enrolled, so its bots wait for it and turning it on again uses
the same node. Check **Also remove `<name>` from the server and revoke its
key** to remove it on the server instead (not while a bot lives only there:
move it first). Deleting the profile offers the same choice. Only one
profile is active at a time: switching to another profile stops this node.

**Connect from a link:** `axe token pair` on the server's owner CLI (or
**Nodes** > **Connect Axe** in the portal) prints a one-time
`axe-desktop://connect?server=<url>&pair=<pairing code>` link: open it on
the Mac (change the scheme to `axe-desktop-edge://` to open it in Axe Edge). It opens **Connect to `<host>`?** in Desktop; **Connect**
trades the pairing code for this Mac's own API key (`POST
/api/tokens/pairing/redeem`, [API](../reference/api.md#credentials-and-permissions)),
stores it like a typed key, creates a remote profile for that server and,
with **Let agents run on this Mac** checked, enrolls this Mac as a node with
that key (the same choice as **Also run a local node on this Mac** in
**Settings** → **Nodes** → this Mac). No key is typed. The code works once and only for 10 minutes;
when it is used, expired or the server is older, the dialog says so and
asks for an API key instead (`axe token create`). The key appears in
`axe token list` as `Axe (<host name>)`; revoke it there to unpair.
An older link with `code=<join code>` (Axe Cloud's Console) enrolls the
node with that code and asks for the API key when the server needs one.
Any page or message can hold such a link, so for every one the dialog
shows the full address and asks you to connect only if you know and trust
that host, and **Let agents run on this Mac** starts unchecked: check it if
this Mac should do that server's work. The dialog says **an Axe Cloud
instance** only for an instance's own address (`https://<id>.axe-os.app`);
any other, including an instance's tunnel and blob hosts and plain `http://`,
is noted as **Not the address of an Axe Cloud instance**.

**On iPhone and Android**, open the link in Axe, or use **Paste pairing
link** in Axe or Axe Edge. To open it in Axe Edge, change the scheme to
`axe-desktop-edge://`. Check the address before tapping **Connect**. The
phone tries HTTPS first and asks
before using plain HTTP on a local network. If you already have a server,
disconnect first. The new key appears in `axe token list` as `Axe on phone`.

Keep the link private. Another app can register the same scheme and, if it
gets the link first, trade it for an owner key. If you are unsure which app
will open it, paste it directly in Axe.

**What you should see:** **Settings** → **Nodes** → this Mac shows **Node name**
(with **auto-suffixed** when it got a suffix), **Key**
`ed25519:xxxx…xxxx (Keychain)` and **Status** `Connected · N active runs`;
the node is listed by `axe node list` on the server.

**Local Network access:** a server on your LAN (`http://<host>.lan`,
`192.168.x.x`) needs macOS's Local Network permission (macOS 15+), which
applies to `launchd` agents too. Desktop runs the node under its own
executable (`node/launch-node.cjs`, `ELECTRON_RUN_AS_NODE`) and names the app
in the agent's plist (`AssociatedBundleIdentifiers`), so the node uses the
permission **Axe** has under **System Settings** → **Privacy & Security** →
**Local Network** (`desktop/src/main/supervisor/launchctl-supervisor.ts`).

**When the node cannot start or connect:** **Status** reads
`Failed to start`, with the node's exit status and the error it gave below
it. A node whose key the server no longer takes reads
`unauthorized: the server does not take node <name>'s own key (…): the node
was removed there or its key revoked: join this host again`; **Retry**
joins it again. A node whose `node-identity.json` is gone and that has no
API key reads `unauthorized: this node has no identity file (…) and no API
key`; **Retry** puts the file back from the Keychain. A node that
cannot reach its server keeps trying (every 1 s, doubling up to 30 s) and
reads `Not connected`, with the reason below it. For `No route to host (os
error 65)` the reason adds where to allow the app in Local Network
(`desktop/src/main/local-network.ts`). The banner's **Copy** puts the
error on the clipboard. The node writes whatever stops it to its own log,
`profiles/<id>/node/log/node.log`, as an `ERROR` line ending
`stopped: <cause>`, and exits non-zero. Each failed try to reach
the server is a `WARN` line ending
`server unreachable, retrying in Ns: <cause>`. What the node prints before its log opens (a config it cannot
read) is in `launchd.log` beside it. Desktop unloads a node that does not
stay up, so `launchctl print` then reports no `io.axe-os.node` service.

**When the server is newer than this Desktop:** the bundled `axe` never
replaces itself inside the app (`crates/axe-node/src/self_upgrade.rs`). When
the server needs a newer protocol than the local node speaks (HTTP 426), the
node pauses and a card says **Update Axe required (426)**; its
**Update Axe** button checks, downloads or installs the Desktop
update, and the menu bar shows `Local node paused: <host> needs protocol N — update Axe`.

### Where run folders are

A local node's run folders (one per task and bot, with the git worktrees they
work in) are in `~/.axe/runs/<app>/<profile>/`: `stable` for Axe, `edge` for
Axe Edge, and the profile's id, the name of its folder in `profiles/`. For
example `~/.axe/runs/edge/this-mac/bot-ops`. The path has no spaces, which
some tools an agent runs cannot take, and is short, since macOS limits a Unix
socket's path to about 104 characters. The folder is hidden: in the Finder,
press **⌘⇧.** to show it. Everything else of the profile stays under the app's
data folder, repo clones included.

- **An app from before this** kept them in `profiles/<id>/node/worktrees/.runs`.
  After the update each bot's folder moves by itself just before the bot's next
  run, with uncommitted changes and scratch files, once no run or service uses
  it. While a service of the bot runs, the folder stays: run `axe service stop
  <name>`, let the bot run once, then `axe service start <name>`. Task folders
  do not move: an unfinished task finishes where it started, and the node
  cleans both places. See [Run workspaces](../concepts/run-workspaces.md).
- **After the move** files that hold the old absolute path need a fix by hand:
  recreate a Python virtual environment, edit a script or a service's `--cwd`
  or command. An agent session that does not resume at the new path starts
  fresh after two failed runs, with the bot's notes.
- **Another place:** set `run_root` under `[worktrees]` in
  `profiles/<id>/node/config.toml` and restart the node
  (menu bar, **Restart Local Daemons**). It wins
  over the default; Desktop never edits that file.
- **Undo**, always before you install an older Axe (it looks only in the old
  place): set `run_root` to the old path and restart the node. Each bot's
  folder moves back before its next run, so let every bot run once; tasks
  that started in the new place finish there, so let those finish too.

  ```toml
  [worktrees]
  run_root = "/Users/me/Library/Application Support/Axe Desktop/profiles/this-mac/node/worktrees/.runs"
  ```

An app started on another data folder (`AXE_DESKTOP_USER_DATA`) uses
`~/.axe/runs/<app>-<hash of that folder>/`.

## 5c. Voice input

The microphone button in the chat composer (or holding **⌥Space** in the
field) dictates a message. With Parakeet the words appear in the message box
while you speak (`desktop/src/renderer/components/composer.tsx`, `voice.tsx`).

1. Click the microphone. The first time, macOS asks to allow the
   microphone for Axe. With no speech model on this Mac yet,
   **Choose a speech model** opens instead: pick one and click
   **Download & use** (progress and **Cancel**); nothing downloads before
   that.
2. While it records, the message box has a red edge, and a level meter,
   **✕**, **Stop** and **Send** take the microphone's place. What you typed
   stays, and you can go on typing. The words you say follow it in gray
   italics: they may still change, and are not saved or sent yet.
3. End it with a button or a key:

| | Button | Key |
|---|---|---|
| Stop: the words become normal text to edit | **Stop** | **⌥Space** again, or release it if you held it |
| Send: finish the text and send the message | **Send** | **Enter** |
| Cancel: drop the words | **✕** | **Esc** |

**What you should see:**
- After **Stop** or **Send**, a short wait for the final text: the recording is
  transcribed once more as a whole, which corrects words. If that takes too
  long, as with a long recording on a busy Mac, the text already on screen is
  finished instead. **Send** pressed during this wait still sends.
- **Send** posts what you typed and what you said as one text message, never
  audio. If nothing was heard or the transcription failed, nothing is sent and
  your typed text stays; words already on screen are then kept as text.
- **✕** or **Esc** leaves only what you typed, also during this wait.
- Opening another chat or closing the window stops the microphone and drops
  the words.
- Another model than Parakeet shows no words while you speak: they come after
  **Stop** or **Send**.
- A recording under one second shows **Too short to transcribe** and one
  with no sound shows **No sound from the microphone**; neither is
  transcribed. A recording with no speech adds nothing.
- A recording stops by itself, as with **Stop**, just before five minutes;
  Axe says so 30 seconds ahead.
- The chevron beside the microphone opens **Voice input options**: the
  **Model** (the ones on this Mac; **Manage models…** opens Settings →
  **Voice**), the **Microphone** (System default or a connected input) and
  the **Language** (Detect automatically, English, 中文, 粵語, 日本語, 한국어;
  with Parakeet, English in place of automatic).
  The choice is remembered. An unplugged microphone falls back to the
  system default, with a note.

Transcription runs the bundled `axe transcribe --model ID` on this Mac
(`desktop/src/main/voice/transcriber.ts`), or for Parakeet a helper inside the
app (`tools/parakeet`, `desktop/src/main/voice/parakeet.ts`) that gets the
audio while you speak, in memory only, keeps the model loaded and ends after
five minutes without a recording. The audio never leaves the Mac, and only the
text you send is posted.

**Parakeet v2** is the default on Apple silicon with macOS 14 or later; on
macOS 13 it is SenseVoice-Small.

- It downloads (464 MB) only when you agree. If you dictate with another model
  and never picked one, Axe asks once, at your next recording: **Download**
  fetches it while your model works on, **Not now** is remembered. A model you
  picked stays.
- It understands English only. For 中文, 粵語, 日本語 or 한국어, choose the
  language: SenseVoice-Small then transcribes, and Axe offers its download if
  it is missing. Choosing **English** goes back to Parakeet. No other language
  is sent to Parakeet, but it cannot tell when you speak one: it writes wrong
  English.
- Credit: [Parakeet TDT 0.6B v2](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v2)
  by NVIDIA, converted to Core ML by
  [Fluid Inference](https://huggingface.co/FluidInference/parakeet-tdt-0.6b-v2-coreml),
  under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Axe runs it
  unchanged with [FluidAudio](https://github.com/FluidInference/FluidAudio)
  (Apache 2.0). [Silero VAD](https://github.com/snakers4/silero-vad) (MIT)
  finds the pauses between sentences.

**Speech models.** Settings → **Voice** lists only the models this Mac
supports (`axe stt list --local`; Parakeet on macOS 14 and later, Apple's
on-device speech on macOS 26 and later), each with its tradeoff and download size: **Download** fetches it
with a progress bar and **Cancel**, the radio picks the one voice input
uses, and **Remove** deletes one not in use
(`VoiceModels` in `desktop/src/renderer/components/speech-models.tsx`). Left on
**Automatic**, voice input uses the default once it is on this Mac, until
then a model that already is. It does not follow a node's model. Models live in `~/.cache/axe/stt`, shared
with a node on this Mac, so nothing downloads twice.

The model a node reads its bots' voice messages with is set under
[Settings → Nodes](#nodes).

## 5d. Notifications

Desktop shows the owner's notifications as macOS banners, a Dock badge and
unread rows in the menu bar, also while the window is hidden (**⌘⇧W** or the
window close button); it
stops at **⌘Q**. The owner's subscriptions and
[server notice setting](../concepts/notifications.md#server-notices) decide
which notifications reach Desktop. Desktop presents them (`desktop/src/main/notify/notification-center.ts`).

1. After a bot's first answer, or with the first task, Axe offers **Turn on
   notifications**: in **Full** as a strip under the chat's header, else as a
   card at the top center of the window, above web pages and store widgets,
   which keep running under it (`desktop/src/renderer/components/notify-offer.tsx`).
   It waits while [the tour](#the-tour) runs. **Enable
   notifications** subscribes the owner to escalated tasks, bot replies and
   mentions, and failed services and routines
   (`desktop/src/main/notify/offer.ts`), then shows one banner, which makes
   macOS ask to allow notifications. **Not now** hides the offer on this Mac.
2. A banner per chat collects a burst of messages (2.5 seconds) into one.
   None shows for the chat the focused window is showing, or while muted.
3. Clicking a banner shows the window. A chat banner opens that chat (a
   thread over its parent). A task, service or routine opens in the Preview
   Modal. A runtime status notice opens **Settings → Runtimes**, a
   node one **Nodes**. If the window is closed, still loading or reconnecting,
   the item opens once it can. Clicking marks the notification read on the
   server and cancels any pending Telegram fallback.

**What you should see:**
- The Dock icon and the menu bar item carry the unread count; the menu
  lists the newest (`Escalated · task #12`, `Unread · atlas (2)`). Picking one
  opens it as its banner would.
- **Mute This Mac** in the menu bar silences banners for an hour or until
  08:00 tomorrow; the count still updates.
- Reading a chat in the window marks its notifications read only while the
  window has focus: a message that arrives while you are away stays unread.

Two Settings sections change them
(`desktop/src/renderer/components/notification-settings.tsx`):

- **Profile → Notification Rules**, on the active profile's server (shared
  with every Mac and `axe subscription`): **Every chat** (All, @ Mentions or
  Off), **Bot-to-bot chats**, a Default, All, @ or Mute per bot, the work
  switches (**Escalations and decisions**, **Done tasks**, **New tasks**,
  **Service failures**, **Routine failures**), other rules listed as they are, and
  **Delivery**: **Axe** and the **Telegram fallback** (the bot that
  sends and how long a notification waits unread first). **Server notices**
  go immediately to **Axe Desktop**, **Telegram** (the default) or **Both**.
  Choose **Axe Desktop** to receive them without a Telegram bot. Open a
  runtime warning to log in or retry in **Settings → Runtimes**.
- **Axe → Notifications**, this Mac only: **Open System Settings ↗**
  (allow, banner style, Focus), **Sound** (Silent or Subtle), **Quiet when
  viewing the chat**, **Show message preview**, **Dock and menu bar unread
  count**, and **Mute this Mac**.

A bot can change both with `axe rc` once you allow it: see
[Notification settings](#notification-settings-over-remote-control).

## 5e. Remote control

`axe rc` reads and changes the Desktop window from a terminal, on any
machine signed in to the same server as the owner. Desktop registers with
its server as a remote-control client when it connects (a server with
capability `rc`); the server only relays each call to it, and Desktop
validates and applies it (`desktop/src/main/rc/rc-host.ts`). Nothing is
queued: with Desktop closed or disconnected, a call fails at once with
`rc_offline`.

```sh
axe rc list                                  # connected clients: name, id, version
axe rc show                                  # what it supports, with the current state
axe rc set companion.form=side companion.width=420
axe rc set companion.form=full --if-rev 3    # optimistic revision check
axe rc do search.open
axe rc do settings.open section=rules          # Settings on Notification Rules
axe rc set settings.rules.telegram=false      # a notification setting
axe rc run 'set companion.form=side' 'do workspace.pane.open widget=axe.pulse' 'wait @2.paneId'
axe rc ask 'Which side for the chat?' --buttons "Left=left,Leave it=no" --on left='set companion.side=left' --at chat
axe rc do ui.highlight at=message-box caption="Write to me here"
axe rc do chat.open chat=12 message=340       # a chat or thread, at a message
axe rc end                                   # end the active remote-control lease
axe rc watch                                 # stream snapshot, coalesced patches and lease events
axe rc watch companion.form --json           # NDJSON stream for one path
```

| Path or action | Values | What it does |
|---|---|---|
| `companion.form` | `hidden`, `full`, `side` | the companion's form, as the keys get there (`view`); any other value is rejected with `rc_invalid` |
| `companion.side` | `left`, `right` | the docking side, saved with the profile (`settings`) |
| `companion.width` | 320 to 560 | the docked width in px, saved with the profile (`view`) |
| `companion.messages` | read-only, owner-only | visible chat/thread ids (`private`) |
| `settings.theme` | `system`, `dark`, `light` | color theme (`settings`) |
| `settings.appIcon` | `light`, `dark`, `auto` | the Dock icon on this Mac (`settings`) |
| `settings.open` (action) | `section`: `connection`, `bots`, `nodes`, `runtimes`, `routing`, `rules`, `general`, `remote`, `voice`, `notifications`, `cli`, `privacy`, `updates`; `node` and `speech` still open this Mac's page in `nodes` and its speech-to-text model | opens Settings on that section, or moves an open one there with its unsaved edits kept (`view`) |
| `settings.close` (action) | none | closes Settings; refused with `rc_unavailable` while you have unsaved edits there (`view`) |
| `settings.rules.*`, `settings.notifications.*` | see [Notification settings](#notification-settings-over-remote-control) | the controls of **Notification Rules** and **Notifications** (`settings`) |
| `profile.active` | read-only | active profile name (`view`) |
| `rc.leases` | read-only | active per-run bot leases (`view`) |
| `window.fullScreen` | `true` \| `false` | full screen; the answer comes when the window is there (`view`) |
| `window.size` | `{"width": …, "height": …}` | the window's size in px, at least 560 × 480 and at most the screen; refused with `rc_unavailable` in full screen (`view`) |
| `sidebar.open`, `sidebar.width` | `true` \| `false`; px | the chat list of the full chat; opening it needs `companion.form=full` (`view`) |
| `chat.threadFocus`, `chat.threadWidth` | `true` \| `false`; px | whether the open thread takes the whole full chat, and its width beside it (`view`) |
| `search.open` (action) | optional `query`, `filter` (`bot`, `thread`, `task`, `doc`, `blob`, `widget`) | opens ⌘K search, with that text and filter filled in (`view`) |
| `ui.preview` (action) | `target`: `doc:<path>`, `task:<id>`, `run:task/<n>` or `run:bot/<n>`, `blob:<sha256>`, `widget:<id>`, `tunnel:<id>` or a web address | previews that item, as a click on it does (`view`) |
| `ui.back` (action) | none | closes the topmost layer, as Esc does: Settings, a preview, search, the open thread, the full chat. Leaves unsaved Settings, a voice message, a reply and a new thread of yours alone (`view`) |
| `ui.controls` (action) | none | lists the small buttons on screen that `ui.click` can click: command, label, pane and whether each is on (`view`) |
| `ui.click` (action) | `command`, optional `pane`, `label` | clicks one of them, such as a section of a pane, **Retry** or **Show more** (`view`) |
| `settings.voice.model` | `auto` or an installed model's id | the speech model of [voice input](#5c-voice-input) (`settings`) |
| `settings.voice.language`, `settings.voice.microphone` | a language; `default` or a microphone's name | what voice input expects and records with (`settings`) |
| `settings.voice.models` | read-only | the speech models this Mac can use, and which are installed (`settings`) |
| `settings.voice.download` (action) | `model`, optional `stop` | downloads a speech model, or stops the download; removing one is yours (`settings`) |
| `settings.updates` | read-only | this app's version, and whether a newer one is out (`settings`) |
| `settings.updates.check` (action) | none | looks for an update now; it never downloads or installs one (`settings`) |
| `chat.open` (action) | `chat`, optional `message` | shows that chat, or thread (its own id is enough), and scrolls to the message (`view`) |
| `chat.draft` (action) | `text` (≤ 8000 chars) | puts text in the open chat's message box for you to send; refused with `rc_draft_taken` while you have something there (`view`) |
| `ui.highlight` (action) | `at`: `search`, `chat`, `chat-title`, `chat-list`, `message-box`, `thread`, `chat-layout`, `chat-hide`, `profile`, `theme`, `canvas` or `pane:<paneId>`; optional `caption` (≤ 120 chars), `seconds` (1 to 30, default 8) | a ring around that control with the caption beside it, until the time is up or you use it; refused with `rc_occluded` when it is not on screen (`view`) |
| `ui.toast` (action) | `text` (≤ 200 chars) | shows a short status toast (`view`) |
| `workspace.layout` | read-only | workspace tabs (`tabs`, `activeTabId`, `tabRail`) plus active tab split tree, pane summaries (browser URL query/fragment redacted), focus, zoom, and readiness (`view`) |
| `workspace.focus` | `paneId` or `null` | focused canvas pane in the active tab (`view`) |
| `workspace.zoom` | `paneId` or `null` | canvas-only zoomed pane in the active tab (`view`) |
| `workspace.tabRail.placement` | `top`, `left`, `right`, `bottom` | canvas tab rail edge placement, persisted per profile (`view`) |
| `workspace.tabRail.collapsed` | `true` \| `false` | collapsed icon-rail state for left/right vertical tab rails (`view`) |
| `workspace.tab.create` (action) | optional `title`, `activate` | creates a fresh blank canvas workspace tab for the agent to fill; closing its last pane closes it again, and a new-tab pick or restart drops it if still empty (`view`) |
| `workspace.tab.select` (action) | `tabId` | switches to an existing canvas workspace tab (`view`) |
| `workspace.tab.rename` (action) | `tabId`, `title` (string or `null`) | renames a tab or resets to its auto-derived title (`view`) |
| `workspace.tab.move` (action) | `tabId`, `index` (0 is the first) | moves a tab to that place in the row (`view`) |
| `workspace.undo`, `workspace.redo` (actions) | none | takes the last canvas change back, whoever made it, or makes it again (`view`) |
| `workspace.layouts` | read-only | the saved [canvas layouts](#canvas-layouts-and-undo), newest first (`view`) |
| `workspace.layouts.save`, `workspace.layouts.open` (actions) | `name` | saves the canvas under a new name, or opens a saved one. Replacing and deleting a layout are yours (`view`) |
| `workspace.tab.close` (action) | optional `tabId` | closes a canvas workspace tab (UI view only; retains a blank tab if last; never deletes resources) (`view`) |
| `workspace.pane.open` (action) | `widget`, optional `manifest`, `targetPaneId`, `position`, `ratio`, `bindings`, `config`, `focus`, `waitReady` | mounts a bundled `axe.*` preset (including `axe.terminal`, which only you can start a shell in, and the overviews `axe.tasks`, `axe.cost`, `axe.runs`, `axe.attention`, `axe.services`, `axe.fleet`, `axe.goals` and `axe.pulse`, which take no bindings) or store-hosted `canvas.widget.v1` generated widget in the active tab; default `position=auto` fills an empty tab or alternates BSP splits (right → bottom → right → bottom…) from the target/focused pane (`view`) |
| `workspace.pane.split` (action) | `position`, `widget`, optional `targetPaneId`, `manifest`, `ratio`, `bindings`, `config`, `focus` | splits a canvas pane in the active tab in a chosen direction (`view`) |
| `workspace.pane.resize` (action) | `ratio` (0.15–0.85) with `splitId` or `paneId`+`axis` | resizes a canvas split in the active tab (`view`) |
| `workspace.pane.move` (action) | `paneId`, `targetPaneId` | swaps two mounted canvas panes in the active tab (`view`) |
| `workspace.pane.navigate` (action) | `paneId` + resource binding or browser `action` | navigates a pane or browser history (`view`) |
| `workspace.pane.configure` (action) | `paneId`, `mode` (`patch`\|`replace`), optional `ifConfigRev`, `config`, `bindings`, `uiState`, `manifest`, `version` | live-updates config/bindings, sets what the pane shows (`uiState`, such as its filters), or remounts when the version or the manifest's bundle (`entry.ref`) changes, so republishing a bundle at the same semver hot-remounts the pane. `version` alone re-reads a store pane's own manifest and mounts it with its bundle; `rc_invalid`, with nothing changed, when the store has another version (the message names it), and for any other version of a bundled widget. Every pane of the widget moves to the new version together; returns `applied` (`live`\|`remount`) and the pane's `entryRef`; rolls back on invalid config (`view`) |
| `workspace.pane.inspect` (action) | `paneId` | read-only inspection of manifest metadata, `configRev`, authorized capabilities, and readiness; store (Tier-2) panes add sandbox diagnostics: `status` (`loading`, `ready`, `error`, `crashed`, or `unmounted` when no sandbox runs for the pane), `error` (load or runtime error text), `entryRef` (the running `blob:<sha256>` bundle) `blockedEvents` (the newest 10 blocked network, navigation, popup or capability attempts) and `dataPaused`: why the widget gets no data for now, or `null`. It is `window_hidden` (Axe's window is hidden or minimized), `pane_hidden` (its tab is not shown, or another pane is zoomed) or `covered` (a dialog or menu is over it). A widget that waits for its first data stays `loading` until it is seen (`view`) |
| `workspace.pane.window` (action) | `paneId` | opens the pane's widget in a window of its own (`view`) |
| `workspace.pane.close` (action) | `paneId` | closes the pane UI view only (never deletes server resources) (`view`) |
| `workspace.batch` (action) | `ops` (1–8 workspace pane/tab/rail ops, `$0`..`$7` back-references), `atomic` | applies a bounded batch atomically as a single Undo entry (`view`) |
| `workspace.screenshot` (action) | `target` (`app`\|`canvas`\|`companion`\|`pane:<id>`), `format`, `scale`, `maxWidth`, `maxHeight`, `waitReady` | captures a composite screenshot (main + child views) of the active visible tab to a private `axe blob` with sealed-form masking (returns `rc_occluded` for panes in inactive tabs); requires a separate explicit `screenshot` grant (`view`, `screenshot`) |

- **Every answer ends with the window as it is now:** the chat's form and the
  open chat, the canvas tab, its panes with id, widget and readiness, and what
  has the focus. With `--json` it is `window`, beside `changed` (what the call
  did, in words) and `rev`. An answer to a request you allowed **once** leaves
  it out: you allowed that request, not a look at the window. Page and tab
  titles are never in it, and a web pane shows only its site.
- **A pane opened under the full chat makes room.** When a bot opens a pane
  while the chat fills the window, the chat goes to the side, as with your own
  ⌘-click, and **Undo** brings it back. A command that sets `companion.form`
  itself keeps what it set.
- With several Macs connected, name one: `axe rc show --client NAME` (its
  name or id from `axe rc list`, or `$AXE_RC_CLIENT`).
- A value Desktop's schema refuses fails with `rc_invalid` and the allowed
  values; an unknown path with `rc_unknown` and the nearest names; an unknown
  `widget` with `rc_invalid` and the ids of the bundled widgets.
- **A bot can ask you something in the window.** `axe rc ask` shows a small
  card with the bot's name, up to four buttons and an optional text field, next
  to what it is about (`--at`) or in the corner away from the chat. The command
  waits, so the bot goes on with your answer in the same run.
  - **×** or Esc closes it, and the bot is told. A bot has one question at a
    time.
  - After a minute without an answer the question moves to the chat as a normal
    message with the same buttons; a press there wakes the bot. While you type
    in its text field it waits up to 30 seconds longer. Only one answer counts.
  - A button can carry steps (`--on`). They are checked against the bot's
    permission before you see the question, and Axe runs them when you press.
    With **Allow once**, or when the permission is gone by then, they do not
    run. A press in the chat never runs them. When the connection is lost as
    you press, Axe changes nothing and says so: the question is then in the
    chat.
  - Take over, **Stop**, **Revoke** and Remote control off close the question.
- **Some things are always yours**, whatever you allow: see
  [What a bot can and cannot do](#what-a-bot-can-and-cannot-do) (`desktop/src/shared/commands.ts`, and
  `RC_OWNER_ONLY` in `desktop/src/shared/rc.ts`).
- **Owner calls** apply immediately without a lease (no window frame,
  attribution line only) and pause any active bot driver. Task runs and
  non-run credentials are refused with `rc_denied`.
- **Bot consent scopes and local settings:** when a bot run calls `axe rc`
  without an active run or per-bot grant, Desktop validates the request first
  and opens a consent dialog with three scopes (plus **Don't allow**), waiting
  up to `--consent-timeout` (default 60 s, max 120 s; `--no-wait` returns
  `rc_consent_pending` immediately):
  - **Allow once** — executes that exact request (bound to verb, path, and
    payload) once in the same live run without creating a run lease; the next
    request prompts again. A one-time `show` does not authorize later reads or
    writes, and a one-time `watch` covers only that read-only stream.
  - **Allow this run** — grants all window and settings controls, except
    screenshots, for that bot run without repeat prompts until it ends.
  - **Always allow `<bot>`** — grants the same supported window and settings
    controls for that bot across runs on this Mac until revoked.
  - **The tour** — see [The tour](#the-tour).
  **Settings → Remote Control** has a master **Allow remote control** on/off
  switch (turning it on does not automatically grant permission to bots; turning
  it off ends all active control and pending requests) and the
  **Always-allowed bots** list, which carries the exact same permission as
  **Always allow**; clicking **Revoke** immediately ends active control and
  invalidates pending requests for that bot. Unanswered prompts expire cleanly
  with `rc_consent_timeout` without incrementing the refusal counter; three
  consecutive refusals mute that bot's prompts until re-enabled in Settings.
  `private` reads (`companion.messages`) stay owner-only (a bot's
  `axe rc show companion` answers without them) and `data` entries are never
  bot-writable.
- **An always-allowed bot starts with the window in its prompt:** when a run
  of such a bot starts, the server asks Desktop for the summary above and puts
  it into the prompt. Nobody is asked and no frame shows. Any other bot,
  except the one giving [the tour](#the-tour), gets nothing, and a Desktop that does not answer within 0.3 s
  is left out.
- **Watching/driving indicator, pause, takeover and undo:** one blue ring
  around the whole window says that a bot is there, the same in every layout.
  While a bot looks, the ring is thin and a neutral `<bot> · Watching` pill
  (**Stop**, full detail in tooltip) is centered in the title bar. The ring
  fades 4 s after the last look; the pill stays as long as the bot may look.
  While a bot changes things, the ring is thicker and solid, and the pill has
  its last change, such as `atlas moved the chat to the right`, with **Undo**,
  `⌘.` and **Take over** (`<bot> · Driving` before the first change). The pill
  is the only line about remote control and stays in the title bar, so it
  covers no title or button; hover it for the whole text. A change you make
  yourself with `axe rc`, or allow once, shows there for 10 s. The pane or docked chat that changed also
  flashes once (not under reduced motion). While you work, the ring is dim and
  the pill says `<bot> · Paused`. Any owner pointer/keyboard input outside the
  pill/consent modal (or owner CLI write) pauses the bot driver (`rc_user_active` with `retry_after_ms`)
  until 2 s after the last input or **Resume**. Pressing **⌘.**, clicking **Take
  over**/**Stop**, or choosing **Take over** in ⌘K ends the lease
  permanently for that run, posts a short notice in the bot's chat, and
  offers **Undo all** for 10 s (preserving any path you edited afterward).
  Leases and pending prompts also clear immediately when the bot run ends,
  on disconnect, after 2 min without an rc call, when
  **Settings → Remote Control** is turned Off, or when Desktop restarts. A bot
  that ends its own lease with `axe rc end` may take control again later in
  the same run, with the permission you gave that run.
- Each call waits up to 5 s (`--timeout`, at most 30 s) for Desktop to execute
  after consent; with the window closed it fails with `rc_unavailable`.
- **Separate screenshot grant & sealed-form masking:** `workspace.screenshot`
  requires its own explicit consent prompt (**Allow once**, **Allow screenshots
  this run**, or **Always allow screenshots for `<bot>`**, revocable in
  **Settings → Remote Control**). A layout-only `Allow this run` or `Always
  allow` grant never implicitly permits screenshots. Visible sealed forms and
  password inputs are painted with an opaque redaction mask before encoding
  (or fail closed with `rc_redacted_blocked`), occluded targets fail with
  `rc_occluded`, and images (capped at 8 MiB) are uploaded directly to the
  private `axe blob` store.
- **Generated canvas widgets (`canvas.widget.v1`):** store-hosted
  widgets (a manifest doc such as `doc:widgets/<id>/manifest.json`
  referencing an immutable `blob:<sha256>` entry; see
  [Store widgets](#store-widgets)) run in isolated out-of-process `WebContentsView`s on
  ephemeral partitions with strict all-channel CSP, outbound network/navigation
  blocking, and a host-authorized read-only `MessagePort` Shared Data Hub
  bridge. Desktop enforces host-owned trust tiers and rejects forged `axe.*`
  or `bundled` identities from store manifests.
  - **Views a widget may read** (`TIER2_ALLOWED_VIEW_KINDS` in
    `packages/client-core/src/widget-sandbox.ts`): stats, tasks, docs, blob
    metadata, tunnels, bots, nodes, runtimes and, from the operations
    views, `services.list` (a summary without env, command or paths),
    `node.metrics`, `goals.list` and `routines.list` (a summary without the
    task spec or pre-check). Chats, forms, speech-to-text, service log tails
    (`service.logs`) and every write stay out of reach.
  - **Runtime and attention data:** `runtimes.list` takes an optional
    `node` (a node id from `nodes.list`; without it, the server's default
    node) and gives each runtime
    its `quota` (`window` such as `five_hour` or `seven_day`,
    `utilization` 0-1, `resets_at`, `status`, `group`; `null` when its
    harness reported none), `in_use` (live runs) and `until` (when an
    unhealthy runtime is expected back), as `runtimesFrom` in
    `packages/api-types/src/index.ts` reads them. The node keeps one
    account window per runtime. Pulse shows that bar first, then the optional
    `model_limits` array from Claude. Each entry has `model` (family name),
    `utilization` (share used, 0–1 or null), `resets_at` (Unix seconds or
    null) and `held` (only this family is out until the reset). A runtime
    can be healthy with a held model. Older nodes omit the array. `stats.attention` takes `since`, `until`,
    `bot`, `stepDays`, `tz` and `heatmapDays` (sent as `step_days`, `tz`
    and `heatmap_days`), so a widget can ask for the same day x hour
    `heatmap` the control plane's Attention tab draws
    ([Attention](../concepts/routines-bots-goals.md)).
  - **Opening items:** `host.openResource(ref)` opens a doc, task, blob, chat
    or web address only right after you click or press a key in the widget
    (within a second, one item per press), in a pane, a preview and a window
    of its own. Call it from the `click` or `keydown` handler. A call on load,
    on a timer or from an event the widget made itself opens nothing and is
    listed in `blockedEvents` as `link`.
  - **Quiet styles:** the sandbox page loads
    `axe-widget://sandbox/tokens.css`, Desktop's own Quiet tokens
    (`SANDBOX_TOKENS_CSS` in `packages/tokens`) keyed on
    `<html data-theme>`, so a widget styled with `var(--surface-2)`,
    `var(--text-primary)`, `var(--text-secondary)`, `var(--border-color)`,
    `var(--radius-md)`, `var(--space-1)` or `var(--accent-teal)` matches the
    canvas in light and dark without shipping its own CSS; the body sits on
    the pane surface with tabular numerals, and `var(--card-bg)` with
    `var(--card-radius)` gives a rounded card that reads against it in both
    themes.
  - **Live dev loop:** `axe widget dev DIR` does this on every save
    (see [From the CLI](#from-the-cli)). By hand: upload a new bundle blob,
    point the manifest doc's `entry.ref` at it (no semver bump needed), then
    `axe rc do workspace.pane.configure paneId=<id> manifest=doc:<path>`:
    the pane remounts in place, keeping its `paneId`, split, config, bindings
    and UI state. `workspace.pane.inspect` then reports `status`, `error` and
    `blockedEvents` for the new bundle.
  - **Pane header:** a store pane has a **Reload** (↻) button that re-reads
    its manifest doc and remounts the sandbox. When the manifest doc in the
    store moves to a different bundle or version than the one on screen, a
    quiet **Update available** pill appears beside it; clicking it reloads.
    The pane never swaps itself mid-read, except through
    `workspace.pane.configure` (`desktop/src/renderer/canvas/presets/generated-widget-pane.tsx`).

### What a bot can and cannot do

A bot can do everything else in the window with your permission, with the
paths and actions above. These it cannot:

| Only you | Why |
|---|---|
| Send, reply, react, start a thread, attach a file, press a message's button | it speaks as you |
| Sign in to a page, fill in a password or a sealed form | passwords and sealed forms |
| Allow, pause or stop a bot, answer its question, take [the tour](#the-tour) | remote control's own permissions |
| Settings → Privacy, reporting a problem | privacy choices |
| Delete a message, a speech model or a layout, or replace a layout | deleting |
| Download or install an update, install the `axe` command | installing software |
| Make a bot or change one: pause, stop, reset, move, rename or archive it, its runtime, texts, labels, repos and Telegram | it changes who works for you; a bot has its own `axe` commands for that, with its own rights |
| Add, install, log in, check, retry, upgrade, rename or remove a runtime, move its bots | a runtime carries your logins, and every bot on it depends on it |
| Add, drain, change or remove a node; add, change or remove a routing rule | it changes where and on what your bots work |
| Start a shell in a **Terminal** pane, choose where it runs | a shell acts as you |
| Choose where web links open | it opens links outside Axe |
| Switch, add or delete a profile; server address, keys, the local node, first run | who and what this Mac connects to |
| Record with the microphone, copy to the clipboard, let macOS show notifications | they reach past the window |
| Open something in another app, or the Portal signed in as you | they leave Axe |
| Rename or archive a chat, start a chat with a bot | it changes the server; a bot has its own `axe` commands for that, with its own rights |
| Close the window | it is where you see what a bot does |

### Many steps in one command

`axe rc run` takes a list of steps, in order, across the whole app. Each step
is a command without `axe rc`, in quotes:

```sh
axe rc run \
  'set companion.form=side companion.side=left' \
  'do workspace.pane.open widget=axe.pulse' \
  'do workspace.pane.split widget=axe.tasks position=right targetPaneId=@2.paneId' \
  'wait @3.paneId timeout=5' \
  'set workspace.focus=@3.paneId'
```

| Step | What it does |
|---|---|
| `set PATH=VALUE…` | as `axe rc set` |
| `do ACTION KEY=VALUE…` | as `axe rc do` |
| `show PATH…` | the current values, without the manifest |
| `wait PANE [timeout=SECONDS]` | waits until that pane is ready (default 5 s, at most 20 s) |

- `@N.field` as a whole value is that field of step N's result, such as
  `@2.paneId`; a later step can use it, also inside a JSON object. Write a
  value with spaces in double quotes.
- `--file FILE` (`-`: stdin) reads the steps as JSON instead:
  `[{"set": {"companion.form": "side"}}, {"do": "workspace.pane.open", "args": {"widget": "axe.pulse"}}, {"wait": "@2.paneId", "timeout_ms": 5000}]`.
- The whole list is checked before step 1: a step with an unknown path, a
  value its schema refuses or a reference to a later step fails the command
  with nothing changed.
- The first step that fails ends the run. What the steps before it changed
  stays, the error names the step and its reason, and the command exits 1:
  `step 3 of 5 (wait pane_2) failed: rc_not_ready: …; steps 1-2 were done and stay`.
  The window's summary is printed too, so the caller can go on from there.
- A `wait` fails with `rc_not_ready` when its time is up, or at once when the
  pane shows an error.
- At most 20 steps, in 15 s together (`--timeout`, at most 30 s); the time you
  take to answer a prompt does not count.
- Every step passes the same checks as a single command. Under **Allow once**
  Desktop asks for each step, numbered; pausing, **Take over** and **Stop**
  end the run at that step.
- You see each step as it happens: the line in the title bar counts
  them, such as **3 of 5**. After the run it says how many changes were made,
  and **Undo** reverts all of them.
- `workspace.batch` is the one to use when canvas changes must all happen or
  none.
- An Axe from before this command refuses it at once with `rc_unsupported`,
  and `axe rc run` says so when the server is the older one.

### Notification settings over remote control

A bot you allow can change what notifies you, so it can also turn your
notifications off. **Allow once** covers one such change; **Allow this run** and
**Always allow** cover them without asking again. The line in the title bar names each
setting with its new value and has **Undo**.

| Path | Values | Control in Settings |
|---|---|---|
| `settings.rules.chats` | `all`, `mentions`, `mute` | **Every chat** (`mute` is **Off**) |
| `settings.rules.botChats` | `true`, `false` | **Bot-to-bot chats** |
| `settings.rules.bots` | `{"<bot>":"default"}`, or `all`, `mentions`, `mute` | the row of each bot; a change names only the bots it changes |
| `settings.rules.escalations`, `.doneTasks`, `.newTasks`, `.serviceFailures`, `.routineFailures` | `true`, `false` | the **Work** switches |
| `settings.rules.axe` | `true`, `false` | **Delivery → Axe** |
| `settings.rules.telegram` | `true`, `false` | **Telegram fallback** |
| `settings.rules.telegramBot` | a bot's name | **Send through** |
| `settings.rules.serverNotices` | `desktop`, `telegram`, `both` | **Server notices** |
| `settings.rules.telegramDelay` | `0`, `300`, `900`, `3600` (seconds) | **When** |
| `settings.notifications.sound` | `silent`, `subtle` | **Sound** |
| `settings.notifications.quietWhenViewing`, `.preview`, `.badge` | `true`, `false` | **Quiet when viewing the chat**, **Show message preview**, **Dock and menu bar unread count** |
| `settings.notifications.mute` | `hour`, `tomorrow`, `off`; reads as `off` or the time it ends | **Mute this Mac** |

```sh
axe rc show settings.rules
axe rc set 'settings.rules.bots={"ci":"mentions"}'
axe rc set settings.rules.telegram=true settings.rules.telegramDelay=900
axe rc set settings.notifications.mute=hour
```

- `settings.rules.*` changes the active profile's server, so every Mac and
  `axe subscription` see it; rules and events the section does not show stay.
  `settings.notifications.*` changes this Mac only.
- An open section follows at once. An unknown bot or a value outside the table
  is refused with `rc_invalid`, and nothing in that call is applied.

### Store widgets

A widget saved for everyone on the instance lives in the store as two
things: its bundle, an immutable blob (`axe blob add bundle.js`), and its manifest doc at
`widgets/<id>/manifest.json` whose `entry.ref` is `blob:<sha256>` and
whose `id` matches the folder (`axe doc set widgets/<id>/manifest.json manifest.json`).
There is no widget registry or table on the server: the docs and blobs
carry the same permission as any other doc (`doc.rw`, `blob.rw`), so the
owner, bots and task runs can all publish, read and iterate on them, and
`axe doc log` keeps every version (`packages/client-core/src/store-widgets.ts`).

- **Discovery:** Desktop lists `GET /api/docs?prefix=widgets` through its
  data hub (`docs.list`, refreshed whenever the server reports a docs
  change), reads each `widgets/<id>/manifest.json` and keeps the valid
  `canvas.widget.v1` store manifests; they show in **⌘K** under the
  **Widgets** filter and in unfiltered search
  (`desktop/src/renderer/canvas/store-widgets.ts`).
- **Opening:** picking one in **⌘K**, **⌘-clicking** a `widget:<id>` or
  `doc:widgets/<id>/manifest.json` ref, or **Open in pane** / **New tab**
  in the Preview Modal mounts the widget itself. A plain click on a
  `widget:<id>` ref previews the live widget in the Preview Modal (in the same
  sandbox as a pane, destroyed when the modal closes); on a
  `doc:widgets/<id>/manifest.json` ref it previews the manifest doc, and
  other docs in the folder open as docs. The pane keeps the ref as its manifest, so **Reload** and
  **Update available** follow later saves (`desktop/src/renderer/link-router.ts`).
- **In chat:** bots and the owner post `widget:<id>` (or paste a link to
  `/d/widgets/<id>/manifest.json`); the message stores it as a typed ref
  ([refs](axe-chat.md#refs)), checked against the store when it resolves,
  and Desktop shows it as a pill. Telegram and the portal get a plain link
  to the manifest's doc page.
- **Removal:** `axe doc rm widgets/<id>` takes the manifest out of the
  store (its history stays). An open pane then hides the widget and
  shows a calm **Removed** state with no actions; it comes back by itself
  if the manifest returns. Desktop stops saving that widget with the
  workspace, so on the next start the pane is dropped and its split
  collapses onto its neighbour, keeping the rest of the layout. Bundle
  blobs are immutable and stay.

#### From the CLI

`axe widget` wraps those steps (`crates/axe/src/widget.rs`):

```sh
axe widget init ops-pulse          # manifest.json + index.js starter
axe widget dev ops-pulse           # publish, open a pane, remount on save
axe widget publish ops-pulse -m "first cut"
axe widget list
axe widget rm ops-pulse
```

- `axe widget init DIR` writes a starter `manifest.json` (a store
  `canvas.widget.v1`; `--id`, default the folder name, and `--title`) and
  `index.js`: a read-only list of active tasks styled only with the
  sandbox's Quiet tokens. It never overwrites.
- `axe widget pack DIR` needs no server. It runs `--build CMD` in the
  folder first when given (any bundler, such as
  `esbuild src/main.ts --bundle --format=esm --outfile=index.js`), then
  checks the entry (`--entry`, default `index.js`) is one self-contained ES
  module with no imports (the sandbox has no network) of at most 2 MiB, and
  the manifest passes Desktop's store checks, and writes `bundle.js` and the
  manifest with `entry.ref` stamped as `blob:<sha256>` to `--out` (default
  `dist`).
- `axe widget publish DIR` packs, uploads the bundle (`POST /api/blobs`)
  and writes `widgets/<id>/manifest.json` (`-m` for the change message);
  it prints the `doc:` ref to hand to a pane; in a chat, post `widget:<id>`.
- `axe widget dev DIR` publishes, then opens the widget in a canvas
  pane through remote control (`workspace.pane.open`; `--pane ID` reloads
  that pane instead), watches the folder (polling every `--interval` ms;
  the output folder, `node_modules` and dot folders are skipped) and on each
  change publishes and remounts the pane in place
  (`workspace.pane.configure`), printing the pane's status and any error or
  blocked request from `workspace.pane.inspect`. A failed build or pack is
  printed and the watch goes on. It needs Axe Desktop connected for remote
  control (`--client` with several); a task run is refused remote control,
  so it publishes and hands over the ref instead.
- `axe widget list` shows each `widgets/<id>/manifest.json` with its
  version, bundle and title, flagging an invalid one; `axe widget rm ID`
  is `axe doc rm widgets/<id>`.

#### What a widget's page cannot do

The page has no network of any kind, WebRTC included, and cannot make a
browser look up a name or connect early. So some elements do not exist in it:
`link`, `meta`, `base`, `object`, `embed` and every kind of frame. An
`innerHTML` or `createElement` that asks for one gets an inert element
(`<x-link>`); `document.write` and `XSLTProcessor` are gone, and so is parsing
XML with a `DOCTYPE`. Styles go in a `<style>` element, and pictures in
`data:` URLs. The rules are in `packages/client-core/src/widget-guard.ts`.

#### A widget on the phone

The phone app opens the same widgets, from the same published bundle and with
the same limits: from a chat or search in a sheet, from a pin over the whole
screen. A widget made for Desktop works there; to make it a good one:

- **Narrow screens.** A phone is 360 to 430 px wide, less than most panes. Lay
  the widget out with flexible widths, and set `sizing.minWidth` in the
  manifest to the width it really needs. On a narrower screen the page keeps
  that width and moves sideways under the finger, so 320 fits every phone.
- **Turning.** `host.onResize` reports the new size when the phone turns, as it
  does when a pane is dragged. Draw a chart again there.
- **No hover and no right click.** What shows only while a pointer rests on
  something cannot be reached. Put values beside the bars, or show them on a
  tap, and make what is tapped at least 44 px high.
- **Scrolling.** The page scrolls as a whole. A part with its own scrollbar
  fights with the sheet for the finger.
- **Text size.** The `--text-*` and `--lh-*` tokens grow with the text size set
  on the phone, up to twice; sizes in `px` do not. Give rows room to grow.
- **Theme.** The colour tokens follow the phone's light or dark setting.
- **Opening things.** `host.openResource` opens one item for one tap, as a click
  does on Desktop, and nothing without one. A web page must be `https`, and the
  phone shows its address and asks before it opens. A link (`<a href>`) goes
  nowhere by itself: call `openResource` when it is tapped.
- **Out of sight.** A widget behind another pin or an opened item gets no new
  data, and `host.onVisibilityChange` says so. Closing it ends its page.
- **Not there:** the clipboard, files, camera, location, full screen, and what
  a pane has of its own: its bindings and settings. A widget whose
  `bindingsSchema` has `required` fields opens on Desktop only.

On the phone a widget that sends more than 600 messages at once, or keeps
sending more than 100 a second, is stopped, with a way to start it again.

#### What a widget shows in its tile

Pinned to the phone's home screen, a widget has a tile: its icon and name, or
live content when its manifest names a **glance**, a small JSON doc in the
store that the bot keeps up to date. The phone never runs the widget for its
tile; it reads the glance doc while the home screen is in sight, and draws it
again a moment after each change. An older app or Desktop ignores the field.

```sh
axe widget init sales
```

Add the path of the doc — and optionally the tile sizes the widget supports — to `sales/manifest.json`:

```json
"glance": "widgets/sales/glance.json",
"tileSizes": ["1x1", "2x1", "2x2", "3x1", "3x2"]
```

`tileSizes` is optional. When present, it must be a non-empty list of unique grid sizes from `"1x1"`, `"2x1"`, `"2x2"`, `"3x1"`, and `"3x2"`. When omitted, the phone infers supported sizes from the glance doc.

Write the doc itself, `glance.json`:

```json
{
  "updated_at": "2026-12-28T09:00:00Z",
  "stale_after": "2h",
  "blocks": [
    {
      "type": "stats",
      "items": [
        { "label": "+12% this week", "value": "$4,820", "trend": [310, 420, 380, 520, 460, 640] },
        { "label": "schools paid", "value": 31 },
        { "label": "average", "value": "$156" }
      ]
    },
    {
      "type": "list",
      "rows": [
        { "title": "Northfield School", "state": "paid", "tone": "ok" },
        { "title": "Oak Lane Primary", "state": "3 days late", "tone": "warn" }
      ]
    }
  ]
}
```

Store it, publish the widget, and on the phone open the widget and choose
**Pin to home** in its menu, or **Pin** on the home screen:

```sh
axe doc set widgets/sales/glance.json glance.json
axe widget publish sales
```

From then on each `axe doc set` of the glance doc changes the tile. `axe widget
publish` and `axe widget list` say what a tile cannot show of the doc as it is
now, such as `blocks[1] is left out: rows[0]: title must be words`.

| Field | What it is |
|---|---|
| `updated_at` | When the numbers were true, as RFC 3339 with a time zone |
| `stale_after` | Optional: `"90m"`, `"2h"`, `"7d"`. After that long the tile shows its age in amber, such as **2h old** |
| `blocks` | Default blocks to show, the most important first (optional when `sizes` is provided) |
| `sizes` | Optional per-size block lists keyed by any subset of `"1x1"`, `"2x1"`, `"2x2"`, `"3x1"`, `"3x2"`. A size entry overrides `blocks` for that size; `blocks` is the fallback |

| Block `type` | Fields |
|---|---|
| `stats` | `items`, up to 4: `value` (a number or words), `label`, optional `tone`, and optional `trend`, two numbers or more, drawn as a line (the last 60) |
| `bars` | `items`, up to 6: `label`, `percent` from 0 to 100, optional `text` in place of the percent, optional `high: true` for a warning colour |
| `list` | `rows`, up to 10: `title`, optional `state` and `tone` |
| `text` | `text`, up to 4 lines of it |
| `notice` | `text`, with a mark in its `tone` (`warn` when it has none) |
| `log` | `text`; the last lines that fit |
| `picture` | `light` and `dark`, each with an `image` (`blob:<sha256>`) and an `alt` that says in words what it shows |

- `tone` is `ok`, `warn`, `failed` or `idle`.
- **Sizes.** Five tile sizes are supported on the 3-column grid: `1x1` (`small`),
  `2x1`, `2x2`, `3x1` (`wide`), and `3x2` (`large`). The person chooses a size by
  holding the tile. A widget may declare the sizes it supports with `tileSizes` in
  `manifest.json`, and may tailor each size's layout with `sizes` in `glance.json`
  (providing `blocks` alone, `sizes` alone, or both). Without `tileSizes` or
  `sizes`, 2-row sizes (`2x2`, `3x2`) are offered only when they show more than
  their 1-row counterparts (`2x1`, `3x1`). `axe widget publish` and `axe widget
  list` validate `sizes` entries and report any declared `tileSizes` entry that
  has no content in the glance doc. A tile draws as many whole blocks as fit,
  from the first on, and larger text on the phone leaves room for fewer:
  - `1x1` (`small`): 1 column, 1 row — room for one hero stat, one bar, or a few words.
  - `2x1`: 2 columns, 1 row — up to 2 stats side by side, 1 hero stat with a side sparkline, or compact bars/rows.
  - `2x2`: 2 columns, 2 rows — up to 2 stats side by side with a trend, picture, or rows/bars below.
  - `3x1` (`wide`): 3 columns, 1 row — up to 4 stats side by side, or a hero stat with a side sparkline/picture.
  - `3x2` (`large`): 3 columns, 2 rows — up to 4 stats side by side with a trend, picture, or rows/bars below.
- **Pictures** are for `2x1`, `2x2`, `3x1` (`wide`) and `3x2` (`large`); `1x1` (`small`) shows the next block. Draw one for
  the light and one for the dark look, about 1100 by 480 pixels for Large,
  store each with `axe blob add heat-dark.png`, and use the `sha256` it prints. PNG or
  JPEG, at most 1 MiB and 2000 pixels on a side, and not animated.
- **Limits.** A doc has at most 16 KiB total and at most 8 blocks per list (`blocks` or each `sizes` entry). Long words are cut. It holds
  plain text only: HTML and Markdown show as they are written, and a web address
  is never loaded.
- A block with a mistake in it, or of a type the app does not know, is left out
  and the next one is shown. When the doc is missing, not JSON, too large or has
  no valid `updated_at`, the tile shows the widget's icon and name.
- Write the doc only when something changed. Each write that changes it is a new version.

The rules are in `packages/client-core/src/glance.ts`.

## 6. Updates and Check for Updates

The app is the channel: **Axe** follows `v*` releases and **Axe Edge**
builds of `main` (`edge`); Settings has no channel switch
(`desktop/src/main/updater/update-service.ts`). `AXE_DESKTOP_CHANNEL=beta|edge`
picks the channel of a development run only.

Edge builds now ship as Axe Edge, so an Axe set to the Edge channel by an
earlier build follows releases. Until Axe Edge has run on this Mac, Axe
says so instead of **Up to date** (see below); Axe keeps that earlier
choice in its `settings.json`, so Axe Edge still offers to import its
profiles.

Axe offers only a release inside the active profile's server range: a
release server publishes `desktop_compat` (`min`, `max`: Axe versions
`>= min` and `< max`) on `GET /api/version`; an edge (`sha-<commit>`) or
older server publishes none and bounds nothing
(`desktop/src/shared/desktop-compat.ts`). Switching profiles decides again
from the release list already fetched, and from the one a check it
interrupted still brings. Axe Edge ignores ranges.

Axe asks our server (`telemetry.axe-os.io`) for the newest version first, also
with telemetry off, and GitHub for the release itself:
[Update checks](../../../telemetry/README.md#update-checks) says what the
request holds and what is counted. When our server does not answer, Axe asks
GitHub alone.

1. Open **Settings** from the profile menu → **Updates**
   (`desktop/src/renderer/components/update-settings.tsx`).
2. Click **Check Now**, choose **Axe** → **Check for Updates…** in the
   macOS application menu (directly below **About**), or click **Check for
   Updates (Beta)…** / **Check for Updates (Edge)…** in the menu bar. Both menu
   items use the same update check, bring the window forward if hidden, and open
   **Settings** → **Updates** to show progress and results.

**What you should see:**
- **Settings** → **Updates** → **Status** transitions through **Checking…** to
  one of:
  - **Up to date** when you are on the newest build for that channel.
  - **Edge builds now ship as Axe Edge** in Axe set to the Edge channel by
    an earlier build, when nothing newer is on releases and Axe Edge has a
    newer build: **Download Axe Edge ↗** in Settings (also in the menu bar,
    with no badge or banner) opens its `.dmg`. Install it beside Axe; its first
    launch offers to import your profiles. It shows until Axe Edge has run.
  - **Update available**, on an unsigned build (before v0.17: install the newer `.dmg` once by
    hand, and later updates install themselves), with a **Download DMG ↗** button in Settings, an
    **Update available (v…)** — **Download DMG ↗** pill in the title bar, a `•`
    badge beside the menu bar icon, and **Update Available (v…) — Download DMG ↗**
    in the menu bar. Clicking it opens the `.dmg` download in your browser.
  - **Update ready** on a signed build, which downloads
    the update in the background, with
    **Restart to install** in Settings and the banner, and
    **Update Ready (v…) — Restart to Install** in the menu bar.
  - **Download failed** on a signed build whose background download did not
    finish, with the reason, such as "The connection was interrupted." **Retry**
    in Settings, the title bar and the menu bar tries again at once, and Axe
    tries again by itself after 30 minutes. It downloads the newest version
    Axe may offer by then. When it fails twice or more in a row, Settings also
    has **Download manually ↗**, which opens the `.dmg` in your browser.
  - **Up to date**, naming the server's host and the newer version, when that
    release is past the active server's range: Axe waits for the server.
  - A schema-hold message when the newest release has an older database
    schema than your local `axe.db` (axe databases only migrate forward, so
    Desktop keeps the current build until a newer release ships).
  - With several profiles on different servers, the active profile's server
    decides; an offer newer than another profile's server supports names
    that profile (update that server before switching to it).
- Outside the active server's range Axe does not connect, and the chat
  panel says who to update
  (`desktop/src/renderer/components/conn-state.tsx`):
  - **Update Axe to connect to <host>** (the server needs a newer Axe):
    **Download update** fetches the release the server works with.
  - **Update server <host> to connect** (Axe is newer than the server
    supports): **Upgrade guide ↗** or **Switch profile**.
  - In Axe Edge, **Use Axe (stable) for <host>** when a release server
    speaks another protocol: **Open in Axe** or **Download Axe ↗**.
- After upgrading the app while local daemons are running on an older bundled
  `axe`, idle daemons restart automatically; if the local node has active runs,
  a banner shows **Core update ready** with a **Restart now** button
  (`desktop/src/renderer/components/activation-banner.tsx`).

## 6b. Local activity log

Axe counts what it does, how long it takes and what fails, in files on this
Mac. For the last hour it also keeps single events in order:
which button a click reached, shortcuts, panes, window focus and remote control.
It never records text, titles, URLs, positions or anything inside a web page or
a store widget. After something went wrong, look with:

```sh
axe telemetry inspect --since 10m
```

What each entry means and how to turn it off (`[telemetry] enabled = false` in
`~/.config/axe/config.toml`, or `DO_NOT_TRACK=1`, then restart Axe):
[Local activity log](activity-log.md).

## 6c. Privacy and problem reports

**Settings → Privacy** shows what Axe sends and has a switch for each part:

- **Version check and crash reports** and **Usage**
  ([what they send, and how often](../../../telemetry/README.md)). A server's
  admin can allow less than you do; the page then says so. Turning off the
  first turns off Usage too. [Update
  checks](#6-updates-and-check-for-updates) go on.
- **Last sent**, and **View** for everything recorded on this Mac.
- **See what is sent** opens the public list on GitHub, at the version you run.
- **Problem reports**: every report on this Mac with its code, for 90 days.

The setup says what Axe sends under its sign-in button, and nothing goes out before
that. If you upgraded instead, Axe tells you once, and asks
about Usage in the same dialog: after a bot has answered, when nothing runs and
you are not typing. Closing it is not a no; Axe asks once more after 7 days.

To report a problem, use **Help → Report a Problem…**, ⌘K or the Privacy page.
Say what happened and press **Open GitHub issue**: your browser opens a new
issue with everything filled in. It is public once you submit it there; Axe
posts nothing itself.

The dialog shows each part first. Your words and the app and system are in the
issue. The last hour of the log (this Mac's and the server's), error messages
with paths, names, addresses and keys hidden, and a picture of the window are
only in it if you tick them. A long log and the picture do not fit into a link:
Axe opens a folder with the files, for you to drag into the issue.

Without a GitHub account, use **Copy** or **Keep as draft**. For a security
problem, **Report it privately** opens GitHub's private form.

An agent's report opens in the same dialog, from the **Review** button in the
chat. Only you can open the issue.

## 7. Uninstall and cleanup

To remove Axe and all local state from a Mac:

1. **Stop local daemons and quit:** click the menu bar icon →
   **Quit Axe & Stop Local Daemons**.
2. **Verify no `launchd` agents remain** (and boot out if any were left behind):

   ```sh
   launchctl bootout "gui/$(id -u)/io.axe-os.node" 2>/dev/null || true
   launchctl bootout "gui/$(id -u)/io.axe-os.server" 2>/dev/null || true
   rm -f ~/Library/LaunchAgents/io.axe-os.server.plist \
         ~/Library/LaunchAgents/io.axe-os.node.plist
   ```

   For Axe Edge, the labels are `io.axe-os.edge.server` and `io.axe-os.edge.node`.

3. **Remove the `axe` PATH symlink** (only if it points into an Axe app;
   restore `axe.bak` if you previously switched from your own `axe`):

   ```sh
   for p in /usr/local/bin/axe ~/.local/bin/axe; do
     if [ -L "$p" ] && readlink "$p" | grep -Eq "(Axe|Axe Desktop|Axe Edge)\.app"; then
       rm -f "$p"
       [ -e "${p}.bak" ] && mv "${p}.bak" "$p"
     fi
   done
   ```

4. **Remove the app bundle:**

   ```sh
   rm -rf "/Applications/Axe.app" "/Applications/Axe Desktop.app" "/Applications/Axe Edge.app"
   ```

5. **Remove app data** (optional — delete only if you do not want to keep local
   profile databases, blobs, configs, logs, or settings; back up
   `profiles/<id>/server/axe.db` first if needed):

   ```sh
   rm -rf ~/Library/Application\ Support/Axe\ Desktop ~/Library/Application\ Support/Axe\ Edge
   ```

   Run folders are in `~/.axe/runs/stable` and `~/.axe/runs/edge`. They may
   hold uncommitted work: look before you delete them.

**What you should see:**
- `launchctl print "gui/$(id -u)/io.axe-os.server"` and
  `launchctl print "gui/$(id -u)/io.axe-os.node"` both report the service is
  not found, and `~/Library/LaunchAgents/io.axe-os.*.plist` does not exist.
- `which axe` either returns nothing or resolves to your own manually installed
  `axe` (restored from `axe.bak` if applicable).
- `/Applications/Axe.app`, `/Applications/Axe Edge.app` and (if step 5 was
  run) `~/Library/Application Support/Axe Desktop` and `.../Axe Edge` no
  longer exist.
