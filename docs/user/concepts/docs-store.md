---
title: "Docs"
description: "Versioned text documents on the server: skills, docs, memory, conduct and bundles."
---

Paths in `crates/axe-core/src/`, `crates/axe-telegram/src/`, `crates/axe-node/src/`, `crates/axe-server/src/` or `crates/axe/src/` (a file is in one) unless noted.

`axe doc set/show/list/log/diff/attach/detach/rm/comment` (`doc.rs`) keeps versioned text
documents on the server: skills, docs, memory, conduct and bundles. A doc is a
path (`notes/plan.md`); a folder of docs is a path too, so a skill is a folder
with `SKILL.md` and its files, and a bundle is any folder. Every change is a
commit in a bare git repository (`docs.git` next to the database, or
`[docs] dir`), so `log` and `diff` show a doc's history. The server reads and
writes it itself (`doc_repo.rs`, with libgit2) and needs no `git` program; you
can still open the repository with `git`. Where there is a `git`, the server
packs the repository about once an hour, first soon after it starts
(`git repack`, `gc --auto` and a commit graph; `doc::Store::maintain`); without
one it only takes more disk. It keeps the full doc list in memory until the
next write (`doc::Store::current`), so the Store view and `axe doc list` do
not walk all history on every read. Docs attach to one of four scopes: `global`,
`label:<name>`, `owner:<name>` or `repo:<name>`; `axe doc list --scope` lists
what a scope has. A write may name the version it edits (`--base`, or
`--new` for a new doc) and is refused with a conflict if the doc moved since.
`axe doc rm <path>` removes a doc, or a folder with everything under it, as
one more commit (a tombstone): `list` and the dashboard Store stop showing it,
while `log` and `show --version` keep its history. It refuses a path a scope
still attaches unless `--detach`, which detaches it from every scope in the
same commit, and always refuses a path inside an attached folder.
A doc's share link is its full page, `<portal>/d/<path>`
(`doc::page_url`), with the Axe OS wordmark back to the portal; it opens the
latest version, and the page links older versions and diffs. Its Export
control (also beside a doc in the dashboard Store) downloads the shown
version's stored file, frontmatter intact, named after the doc
(`GET /api/docs/file?path=<path>&download=1`, an attachment with the same read
rights as the doc read; `server.rs`, `doc_download`). `axe doc set` prints it under the version line, `axe doc
show <path> --link` prints only it, `/api/docs` replies carry it as `url`, and
board `doc:` refs use it. It needs `[server] domain` (the portal
`{scheme}://D`).
On the full page, **Copy** beside a Markdown code block copies the code
without the fences, preserving indentation and blank lines. If copying fails,
select the code and copy it by hand.

The page, the dashboard and Axe Desktop (chat messages, doc, task and run
panes) render Markdown with one shared renderer
(`packages/ui/src/markdown/markdown.tsx`): sanitized (GFM, highlighted
code), with ` ```mermaid ` fences drawn as diagrams in the light or dark
theme (`mermaid-diagram.tsx` there). Mermaid loads only when a diagram is
shown, runs with `securityLevel: "strict"` and SVG text labels, and a fence
that does not parse stays a code block with Mermaid's whole error (the
line, a caret under the token and what it expected).
GitHub alert blockquotes (`> [!NOTE]`, `[!TIP]`, `[!IMPORTANT]`,
`[!WARNING]`, `[!CAUTION]` on the quote's first line) draw as rounded, tinted
callout boxes whose icon and title carry the type, with no colored edge
(`callouts.ts`, after sanitizing). Math typesets with KaTeX
(`math-formula.tsx`, loaded with its CSS and fonts only on
a doc that has math, `trust: false`): `$$...$$`, ` ```math ` fences and a guarded inline
`$...$` that leaves dollar amounts in prose as text (rules in
`math.ts`); write `\$` for a literal dollar inside math. A formula that
does not parse shows its source with an error line.
A stored blob embeds by its sha256 as an image reference,
`![Demo clip](blob:<sha256>)` (`axe blob add` prints the sha), so the doc
never holds a link that expires; other Markdown viewers show the alt text.
The doc page and the Store's doc preview read it from the server's own
`/api/blobs/<sha256>` with the viewer's session and preview it by stored
type: an image inline, video and audio with native controls (seeking reads
byte ranges), a PDF in the browser's viewer, anything else as a download
link with the alt text as its name and the size. A blob that is missing or
not readable shows a quiet placeholder (`web/components/ui/blob-embed.tsx`).
Only a whole `blob:<sha256>` image source passes the sanitizer; HTML in a
doc never becomes an element (the portal's embeds: `web/app/markdown.tsx`).
**Store widgets.** Axe Desktop canvas widgets saved for the whole
instance are docs and blobs too, with no registry or table of their own: a
manifest doc at `widgets/<id>/manifest.json` (a `canvas.widget.v1`
JSON whose `id` matches the folder) names its bundle as an immutable
`blob:<sha256>`. They share the doc permission, so anyone who may write docs
and blobs may publish one, `axe doc log` keeps each version, and
`axe doc rm widgets/<id>` removes it; `axe widget` (`init`, `pack`,
`publish`, `dev`, `list`, `rm`) wraps these steps. Desktop finds them by listing the
`widgets/` prefix (`GET /api/docs?prefix=widgets`) and offers them in
**⌘K** ([Axe Desktop](../guides/desktop.md#store-widgets)).
Back the repository up with git (`git clone --mirror`); `axe backup` covers
the database only.

**On iPhone and Android.** Open a doc and tap **Contents** to jump to a
Markdown heading. In a wide window the headings stay beside the text.
**History** lists who changed the doc, when and why. Tap a version to read it
and **Current version** to return. **More → Share** shares the file as it
was stored in the version you are reading. On iPhone, choose **Save to Files**.

Open **Comments** to read the same threads as on Desktop. Tap an underlined
quote to go to its passage. Use **New comment** for the whole doc or
**Choose a passage** to comment on a Markdown block. You can reply, resolve
and reopen threads. The same deletion rules below apply on the phone.
Changes arrive while you read. Sending needs a connection.

**Comments.** The portal and Desktop's document pane share the same threads
and text marks. On a Markdown doc select text and press **Comment** for a comment on that text; any doc, Markdown or not,
takes comments on the whole doc (an HTML doc takes no inline comments, so
nothing is added to its sandboxed frame). Every comment is in one
**Comments** pane: the threads by state (Open, Resolved, All), then the box
for a comment on the whole doc. In a wide window it is the right rail's
**Comments** tab (beside **Info**, the doc's details), next to the doc
rather than over it; narrower (a phone), the **Comments** button in the
page's top bar (beside the theme toggle, staying put as you scroll) opens
it as a drawer. In a narrow Desktop pane, reading mode or the preview, use
**Comments** above the doc: the drawer opens inside that pane or preview,
beside the text when there is room and over it when not. Posting leaves you where you are: the marked text and the
count are the confirmation. Pressing **Comment** on a selection or clicking
marked text switches the rail to that thread (on a phone, marked text opens
the drawer). A comment keeps the version it was left on; on a newer version
it is placed again: its quote found (even moved) stays
where it is now; a quote gone while its section's heading is still there
sits on that section, marked "original text changed"; a section gone makes
it stale (the write marks it `stale`, shown as Outdated). An older page
links each comment to its place in the latest version. General comments
never go stale. Commenting is a doc write: whoever may write docs may add,
reply, resolve and reopen, and each comment and reply records its author
(`owner`, `bot:<name>`, `agent`). **Delete** (after a confirm) is its
author's or the owner's: a comment goes with its whole thread, a reply
alone; a thread someone else wrote in is the owner's to delete. From the
CLI: `axe doc comment` ([Store](../primitives/store.md) lists the
subcommands; `axe doc comment <subcommand> --help` has the flags).
**Ask a bot** hands the open comments to a bot as one wake in its
background: on the page it opens a note prefilled with the doc and its open
comments and a bot picker that always shows the bot it goes to; edit
either; only **Send** wakes the bot. The wake line reads
`via axe_control_plane <version>` on the portal or `via axe_desktop_app <version>`
in Desktop.
From the CLI, `axe doc comment ask <path> --bot <name>` (no default bot;
`--note` adds words of your own) sends the same note
(`via headless_cli <version>`). Comments
notify no one, so the bot puts the content in the doc, replies in each
thread in one short line (done, resolved, "changed in section X") and sends
acks, progress and results where you get notified (its Telegram chat, if
paired; the "Runs and wakes" rules in `crates/axe-core/src/bot_protocol.md`).

**Who may attach.** The owner attaches anything anywhere. A bot, and a run of
its task, attaches and detaches only on itself (`owner:bot:<name>`), and may
not change a skill or bundle prompt that another scope attaches, or anything
under `policy/`. The owner opens one scope at a time with
`axe iam grant bot:ops --perm doc.attach --on label:web`
([Delegating doc scopes](../reference/api.md#delegating-doc-scopes)). Other
docs stay writable by every bot.

**Run context.** When the node builds a run workspace it collects the
docs attached to the task's scopes: each repo, the owner, each label (in
order) and `global`. A conflict (the same skill name, or the same path
on two scopes) goes to the more specific scope: repo > owner > label > global.
Paths under `policy/` and a repo's own `.agents/skills` are never overridden.
Each attached skill is written whole into `skills/<name>/` (`SKILL.md` and
its scripts, references and tests; found through `.claude/skills` and
`.agents/skills`); each doc is a line in `docs/index.md`, its description cut to 100 characters, whose body loads on
use with `axe doc show <path>` (`context.rs`, `write_skills`). A bot's system
prompt lists what is attached to its repos, `owner:bot:<name>`, each of its
labels (in order: an earlier label wins a conflict with a later one) and
`global`; a bot with repos also gets
those skills in its run folder. `axe context explain --bot <name>` shows what
it gets and why. Nothing
attached means nothing changes.

A node downloads an attached doc or skill once and again only when its
content changes (`doc_cache.rs`): each row of `GET /api/docs/attachments`
names its content's id (`object`), and the node keeps bodies by that id under
`<log_dir>/.docs`, at most 64 MiB. Every run asks the server what is attached
now, so a doc that was detached or removed is not in the next run even while
the node still holds its body.

`axe doc show` keeps what it reads in the same folder of the machine it runs
on, readable by your user only. Every read still asks the server, with the id
of the content it holds (`GET /api/docs/file?path=<path>&have=<object>`); when
that is still the doc's content, the reply says `"unchanged": true` and leaves
the body out. A doc that was removed, or that you may no longer read, is an
error as before, and `--version` always downloads.

**The axe skill.** [`skills/axe`](../../../skills/axe/SKILL.md) loads into the store
like any skill, so runs get it from there instead of a machine install:
`axe doc set skills/axe skills/axe`, then `axe doc attach skills/axe global`.

**Bundles.** Every bot's system prompt starts with the bot protocol, which
is core (`crates/axe-core/src/bot_protocol.md`: runs and wakes, memory,
events, authority, the Telegram commands and cards). A bundle's
`prompt.md` is text a bot carries after it: the bot inlines it, ordered by
its `order:` front matter, before its identity and conduct. Bundles hold
opinions, such as [`bundles/responsive`](../../../bundles/README.md); load and attach
one with `axe doc set` and `axe doc attach`. A bot with no bundles still works
fully. `axe context explain <task>` prints each candidate, its scope and why
it was included or skipped (`context.rs`).
