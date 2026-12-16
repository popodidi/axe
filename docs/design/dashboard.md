# Dashboard design contract

The read-only dashboard (`web/`) is a dense data surface for watching an axe
server. This page records the design intent; the tokens, components and
browser tests are the reference for exact values and geometry.

| What | Where |
|---|---|
| Colour, spacing, type and motion tokens (both themes) | `packages/ui/src/styles/brand-tokens.css`, `app-tokens.css` (the shared `@axe-os/ui` package) |
| Accents for state and data | `packages/ui/src/styles/accent-tokens.css` |
| Breakpoints | `packages/ui/src/styles/breakpoints.module.css` |
| Primitives (buttons, fields, tables, dialogs, popovers, tooltips, menus, toasts) | `packages/ui/src/components/`, re-exported with the portal's own from `web/components/ui/index.ts` |
| Enforcement | `npm run lint` (repository root): the shared stylelint config (`packages/ui/lint/`) rejects literal colours and off-token lengths outside the token files |
| Rendered contract | `web/tests/quiet.spec.ts` (focus, motion, interruption), `density.spec.ts` (compact geometry), `status-colors.spec.ts`, `overlays.spec.ts` (dialog focus, Esc layering, toasts, column stability), `slide-pane.spec.ts` |
| Behavioural models | `packages/ui/src/**/*.mbt.test.tsx` (every shared primitive's states and branches, seeded) and `packages/ui/tests/overlays.mbt.spec.ts` (layers in a real browser); `web/tests/portal.mbt.spec.ts` (the portal against a faulty mocked server) and `web/tests/telegram.mbt.spec.ts` (the reference full-layer slice: an optimistic write with async server updates), both on the shared transport mocks with a paused page clock. `AXE_MBT_CASES` and `AXE_MBT_SEED` size and replay a run (`packages/ui/README.md`) |

## Visual language

The base is **Quiet** (chosen 2026-11-03): group with space, alignment and
weight before any line or fill; compact rows; detail on the canvas rather than
in a card; the native system font, with monospace only for ids, commands,
paths, code and timestamps. Dark is the default theme, with a light
palette behind `data-theme="light"`.

Colour carries meaning, never decoration. A restrained accent set tints task
state labels, the live dot, charts and the selected option; chrome,
navigation and focus stay neutral. Every state also has a symbol and text, so
nothing depends on colour alone, and charts keep legends and exact counts.
Escalated is the only state that reads as danger; in progress is never a
warning.

## Compact defaults

New features inherit compactness from the primitives and tokens instead of
choosing their own spacing. Buttons default to the small size; a larger one
is for a prominent standalone action, never inside rows, cards, toolbars or
the detail pane. Row actions (Watch, View log) sit inline in an existing
row. List rows stay one line (owner #8779): an Owner cell shows only the
owner, ellipsized with the full value as its tooltip, and labels are their
own Labels column of one-line chips, the first two then "+N"
(`LabelChips`, `OneLine` in `packages/ui/src/components/badge.tsx`); at phone width
both columns hide. Owner, Label and the Delivery report's Task type
filters are multi-selects (`Select multiple`, values comma-joined in the
URL; an item passes with any chosen value). Every Group by or Stack by
choice partitions the items, so its groups add up to the total (owner
#8789): Owner, not Label. Filters keep their caption visible and wrap rather than shrink. Panes,
sections, log records and toolbars use their role tokens, not raw spacing.
When adding a dense surface, extend `density.spec.ts`; lint alone only proves
tokens are used.

## List and detail

Bots come first in the navigation: they are the owner's main touch point.
Every view opens with the same title section as Settings
(`web/components/dashboard/page-header.tsx`): its name, one line on what it
holds, then its controls. Bots, Tasks, Routines, Services, Tunnels, Goals and
the Store share one grammar: that header with a search and filter bar (Owner
and Label where the object has them, then the object's own state filter;
the Store's kind), the Store's stats row under it, the list, and the selected row opening its item in a
right side pane (never inline below the list) with the same header (kind,
state badge, Close/Esc, title), a field grid and titled sections. Each view
has its own path, and the item's path segment (`/tasks/12`, `/routines/9`,
`/services/<name>`, `/tunnels/<id>`, `/bots/<name>`, `/goals/<name>`) or, in the Store, its
`blob`/`doc` parameter is its deep link (`web/lib/route.ts`); `j`/`k` move between rows, Enter opens, Escape closes the
topmost pane, and a task opened from an item stacks to its right. The shared
pieces are `web/components/dashboard/side-pane.tsx` and `@axe-os/ui`'s
`packages/ui/src/components/slide-pane.tsx` (the slide-in every side panel
uses, Axe Desktop's thread pane too).
Every side pane, the run page's details rail included, resizes with the
shared `PaneResizer` (`web/components/dashboard/detail-resizer.tsx`) and keeps
its width per browser.

## Interaction

- Actions work immediately; motion never delays them, and the newest action
  wins over a running transition.
- Initial load, Back/Forward restoration, stored widths and the stored theme
  are not animated: restored geometry is right on first paint.
- Focus moves before content is hidden or unmounted, so a keyboard user never
  lands in exiting content. Focus and selection are visibly distinct.
- Dragging a resizer follows the pointer with no easing.
- With reduced motion, every workflow completes with no translation, scaling
  or width tweening.
- Layers stack sticky headers < popovers, menus and tooltips < dialogs <
  toasts; a popover, tooltip or menu opened inside a dialog stacks above it,
  in the dialog's layer. A modal (New bot, a new API key, the run page) traps focus and
  returns it to what opened it; a consequential write (archive, revoke,
  remove a runtime, reset the owner) asks in an alert dialog whose confirm
  is the danger button, so no row or cell changes shape. Esc closes only the
  topmost layer: a menu, then its dialog, then the pane under it.
- Outcomes of writes and copies are toasts (at most 3; bottom right, top on a
  phone), errors announced assertively; an error that needs a retry stays in
  its dialog. Ellipsized values show their full text in a tooltip; chart bars
  and a routine's schedule open a popover with their figures and next runs.
  The pane's `...` menu holds only copy and open items.

## Loading, refresh and errors

Refreshes keep existing content, selection and scroll; stale or disconnected
data says so in text. Timestamps are honest: nothing is labelled fresh before
a successful response. Empty, no matches, disconnected, permission and error
states stay distinct, and an error offers a retry rather than an invented
success. Logs follow the tail only while the user is at it. A live stream
that drops (a server restart behind a proxy) is reopened, and on reconnect
every view reloads once, so no change made in the gap is missed.
A control whose press waits on the server (a portal write, a login, an
unlock, a page of older history) is busy until the reply: `Button`'s `busy`
from `@axe-os/ui` (spinner over the label, `aria-busy`, inert, its name
kept), with the other controls of its group disabled meanwhile; a checkbox
toggle shows the same ring (`Spinner`) beside its label. The reply returns
it to normal with the usual note or error.

## Boundaries

The portal is read-only (owner, task 2094) except the control plane: no
other button changes state. Settings ›
Runtimes manages each node's runtimes without Telegram (add, install, log in,
check, retry, remove; store doc
`harvis/docs/decisions/axe-channels-and-cloud-login.md` §3.3, task 2993);
the Bots view creates bots and a bot's Settings tab edits its basics and
manages its Telegram channel, and Settings resets the owner (§3.4.1,
§3.4.8, task 2995).
The doc page (`/d/<path>`) takes comments (store doc
`harvis/docs/decisions/axe-doc-comments.md`, option A, rev 2.2). With the
side rails the metadata rail switches between **Info** and **Comments N**
(threads by state, then the composer for a comment on the whole doc); the
doc keeps its width. Narrower, a quiet **Comments N** button in the page's
sticky top bar, beside the theme toggle, opens the same pane as a non-modal
drawer (full width on a phone). Nothing sits below the doc. Markdown prose takes a selection **Comment** pill and a small
composer at the selection. Posting never opens the drawer (the highlight and
the count confirm it); **Delete** (author or owner) asks first (task 3500).
**Ask a bot** opens a prefilled note and a bot picker that always shows
the target; sending is one background wake `via axe_control_plane`
(`web/components/dashboard/doc-comments.tsx`, `web/lib/doc-comments.ts`).
The bot answers there in one short line per thread and reports on the
owner's notified channel (task 3519).
An HTML doc's frame gets nothing added but the page's nonce-pinned height
report (it fits a short doc): its comments are doc-level ones.
Progressive setup (§3.6, task 2996) adds no wizard: see
[What to set up next](../user/guides/progressive-setup.md).
The browser keeps no token: a read session may make only the control-plane
owner writes on the server's allowlist, from the server's own pages
(`portal_write` and `same_origin` in `crates/axe-server/src/server.rs`);
the board presses are on it, but no page sends them. A runtime login's
secret never reaches the portal or the server in plaintext: the view links
the sealed form (encrypted to the node's key) and sends back the sealed
reply the owner pastes. Every page and read needs a read session, an HttpOnly
cookie the owner gets once per browser from a one-time `axe web login-link`
(or the token on `/login`); a browser without one gets the login page, and
signing in there returns to the page it asked for.
Panes follow server changes without restarting a read in flight
(`web/lib/live-load.ts`): changes come a second or more apart while runs are
live, and a restart on each never finished on a slow phone link.
Store previews never run content on the dashboard's origin: HTML renders in
a frame sandboxed without scripts or same-origin access, and the server
serves every blob with `Content-Security-Policy: sandbox`.
Anyone with a session can read full agent logs, so public screenshots use
synthetic fixtures only.
