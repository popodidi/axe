---
title: "Docs"
description: "Versioned text documents on the server: skills, docs, memory, conduct and bundles."
---

Paths in `crates/axe-core/src/`, `crates/axe-telegram/src/`, `crates/axe-node/src/`, `crates/axe-server/src/` or `crates/axe/src/` (a file is in one) unless noted.

`axe doc set/show/list/log/diff/attach/detach/rm` (`doc.rs`) keeps versioned text
documents on the server: skills, docs, memory, conduct and bundles. A doc is a
path (`notes/plan.md`); a folder of docs is a path too, so a skill is a folder
with `SKILL.md` and its files, and a bundle is any folder. Every change is a
commit in a bare git repository (`docs.git` next to the database, or
`[docs] dir`), so `log` and `diff` show a doc's history; the server needs
`git` on its `PATH`. The server packs that repository about once an hour,
first soon after it starts (`git repack`, `gc --auto` and a commit graph;
`doc::Store::maintain`), and keeps the full doc list in memory until the next
write (`doc::Store::list`), so the Store view and `axe doc list` do not walk
all history on every read. Docs attach to one of four scopes: `global`,
`label:<name>`, `owner:<name>` or `repo:<name>`; `axe doc list --scope` lists
what a scope has. A write may name the version it edits (`--base`, or
`--new` for a new doc) and is refused with a conflict if the doc moved since.
`axe doc rm <path>` removes a doc, or a folder with everything under it, as
one more commit (a tombstone): `list` and the dashboard Store stop showing it,
while `log` and `get --version` keep its history. It refuses a path a scope
still attaches unless `--detach`, which detaches it from every scope in the
same commit, and always refuses a path inside an attached folder.
A doc's share link is its full page, `<portal>/d/<path>`
(`doc::page_url`), with the Axe OS wordmark back to the portal; it opens the
latest version, and the page links older versions and diffs. Its Export
control (also beside a doc in the dashboard Store) downloads the shown
version's stored file, frontmatter intact, named after the doc
(`GET /api/docs/file?path=<path>&download=1`, an attachment with the same read
rights as the doc read; `server.rs`, `doc_download`). An older
`<portal>/doc?path=<path>` link redirects there (308). `axe doc set` prints it under the version line, `axe doc
show <path> --link` prints only it, `/api/docs` replies carry it as `url`, and
board `doc:` refs use it. It needs `[server] domain` (the portal
`{scheme}://D`).
The page and the dashboard render Markdown sanitized (GFM, highlighted
code) and draw ` ```mermaid ` fences as diagrams in the portal's light or
dark theme (`web/components/ui/mermaid-diagram.tsx`). Mermaid loads only
when a diagram is shown, runs with `securityLevel: "strict"` and SVG text
labels, and a fence that does not parse stays a code block with an error
line.
GitHub alert blockquotes (`> [!NOTE]`, `[!TIP]`, `[!IMPORTANT]`,
`[!WARNING]`, `[!CAUTION]` on the quote's first line) draw as callout boxes
(`web/lib/markdown-callouts.ts`, after sanitizing). Math typesets with KaTeX
(`web/components/ui/math-formula.tsx`, loaded with its CSS and fonts only on
a doc that has math, `trust: false`): `$$...$$` inline or on its own lines,
` ```math ` fences, and `$...$` inline on one line when the opening `$`
follows no letter or digit and is followed by no space, digit or closing
punctuation, and the closing `$` follows a non-space and is followed by no
letter or digit (`web/lib/markdown-math.ts`). So dollar amounts in prose
(`$19 base and $29 pro`) stay text; write `\$` for a literal dollar inside
math and `$$2^n$$` for a formula that starts with a digit. A formula that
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
doc never becomes an element (`web/app/markdown.tsx`).
Back the repository up with git (`git clone --mirror`); `axe backup` covers
the database only.

**Run context.** When the node builds a run workspace it collects the
docs attached to the task's scopes: each repo, the owner, each label (in
order) and `global`. A conflict (the same skill name, or the same path
on two scopes) goes to the more specific scope: repo > owner > label > global.
Paths under `policy/` and a repo's own `.agents/skills` are never overridden.
Each attached skill is written whole into `skills/<name>/` (`SKILL.md` and
its scripts, references and tests; found through `.claude/skills` and
`.agents/skills`); each doc is a line in `docs/index.md` whose body loads on
use with `axe doc show <path>` (`context.rs`, `write_skills`). A bot's system
prompt lists what is attached to its repos, `owner:bot:<name>`, each of its
labels (in order: an earlier label wins a conflict with a later one) and
`global`; a bot with repos also gets
those skills in its run folder. `axe context explain --bot <name>` shows what
it gets and why. Nothing
attached means nothing changes.

**The axe skill.** [`skills/axe`](../../../skills/axe/SKILL.md) loads into the store
like any skill, so runs get it from there instead of a machine install:
`axe doc set skills/axe skills/axe`, then `axe doc attach skills/axe global`.

**Bundles.** Every bot's system prompt starts with the bot protocol, which
is core (`crates/axe-core/src/bot_protocol.md`: runs and wakes, memory,
subscriptions, goals, authority, the Telegram commands and cards). A bundle's
`prompt.md` is text a bot carries after it: the bot inlines it, ordered by
its `order:` front matter, before its identity and conduct. Bundles hold
opinions, such as [`bundles/responsive`](../../../bundles/README.md); load and attach
one with `axe doc set` and `axe doc attach`. A bot with no bundles still works
fully. `axe context explain <task>` prints each candidate, its scope and why
it was included or skipped (`context.rs`).
