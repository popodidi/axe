---
title: "Runtimes from the portal"
description: "Add a runtime of any tool, install, log in (a method or a provider's key), check, retry and remove runtimes in the Runtimes section of the web portal's Settings, with no Telegram: web logins sealed in the dialog (Axe Desktop or a secure context) or through the sealed form page, or a device link."
---

Paths in `crates/axe-server/src/` or `web/` unless noted.

**The Runtimes section of Settings** (`/settings?section=runtimes`, `g u`;
older `/runtimes` links land there; `components/dashboard/runtimes.tsx`)
lists every runtime each node reports, grouped by node (each group headed
by the node's name, state and key fingerprint; each node's runtimes are
also in its Runtimes tab in **Nodes**: [Nodes from the
portal](nodes-from-the-portal.md); [Node
binding](../reference/api.md#node-binding)): its tool, state (working, not logged
in, waiting for its first login, needs login, out until a time, out of
credit, failing, CLI not installed, installing CLI; as a state label),
quota where its harness reports one, last error (a column only while a
runtime has one) and live runs, and offers the actions Telegram's
`/runtimes` offers ([runtimes from Telegram](runtimes-from-telegram.md)). On
a phone each runtime is a card with the same facts and actions:

- *Add runtime* opens a dialog in two steps. First the tool (Claude,
  Codex, Antigravity, OpenCode or Pi: every harness `axe runtimes add`
  takes, from the response's `harnesses`; one marked "Installs its CLI
  first" has no CLI on the node yet, and the node installs it), then *Add
  <tool>* (`POST /api/runtimes`): the next free name with its own login
  directory, waiting for its first login. A failed add stays in the dialog
  with the error and *Retry add <tool>*. The dialog then signs it in (*Sign
  in to <runtime>*, the login below). The first runtime of a tool whose CLI
  is not installed waits for its install there: the dialog says "Installing
  the <tool> CLI on <node>" and offers the sign-in choices once the CLI is
  ready, or says why the install failed. The runtime is added once its first
  login passes: until then *Cancel add*, Esc or the close button removes it
  (`DELETE /api/runtimes/<name>?pending=1`, refused and kept once the login
  passed). Leaving the view with the dialog open cancels it too, unless a
  device sign-in with no form is under way. As from Telegram, a runtime
  whose first login fails, or whose login was not finished in time, is
  removed by the node ([abandoned adds](runtimes-from-telegram.md)). Focus
  returns to the button that opened the dialog. In the New Bot dialog the
  add is a tool picker and *Add <tool>*, with the login inline.
- *Install CLI* (`POST /api/runtimes/<name>/install`) when its CLI is not
  installed.
- *Log in* while it needs one, *Re-login* otherwise (the same dialog, at
  its sign-in): pick a method (each
  runtime's `logins`; Claude: *Sign in on web*, *Paste token*, *Paste API
  key*, and *Other provider…*; Codex: *Device code*, *Paste API key*;
  Antigravity: *Google sign-in*). A runtime that logs in per provider
  (OpenCode, Pi) lists its providers instead (`login_providers`: DeepSeek,
  OpenRouter, OpenAI, Anthropic, Google Gemini, *Other…* with a base URL),
  and a working one offers *Add provider* for one more key. A provider
  login is `"method": "api_key", "provider": <id>`, as `axe runtimes login
  --provider`.
- *Check* when it is out of credit, *Retry* when it is limited or degraded
  (see [Runtimes](../concepts/runtimes.md), Retrying).
- *Upgrade* when it is working (`POST /api/runtimes/upgrade` with
  `{"runtime": <name>}`, as `axe runtimes upgrade <runtime>`): its CLI moves
  to the newest release in axe's pinned line.
- *Remove…*, confirmed in a dialog; the node refuses a runtime with live runs.

Each action's outcome shows as a notification (bottom right, at the top on
a phone) for 4 seconds, longer while the pointer or focus is on it.

**Quota** (`QuotaCell`, `lib/runtimes.ts` `quotaBar`; the Node view's
Runtimes table shows the same cell) is the Goals page's budget bar
(`budget-bar.tsx`) for the window the harness last reported (Claude, Codex
and Antigravity report one; see [Runtimes](../concepts/runtimes.md)): its
name (`Week`, `5-hour`, `Week (Opus)`, with the model group where it has one:
`Week · Gemini Models`), the share used, and when it resets
(`resets in 2d 4h · 2026-12-13 13:00`). While the window holds the runtime
(the report says `rejected`, or the runtime is out until its reset) the bar
is full in the danger color, `100% used · limit reached`. A spend-metered
runtime shows its spend this week with no bar (it has no limit); a runtime
whose harness reports none, or whose report is not current (failing, needs
login), shows `–`. One window is kept per runtime: a Claude runtime shows
its week or its five hours, whichever its last run reported; Codex and
Antigravity, the most used of theirs.

**Web logins** (`POST /api/runtimes/<name>/login` with `"via": "web"`,
`runtime_login` and `LoginVia` in `server.rs`) send nothing to Telegram; the
response carries what the owner opens:

- A pasted credential (token, API key): `form`, a sealed form whose `link`
  carries the spec the node signed. Its value is encrypted to the node's key
  (`crates/axe-core/src/sealed.rs`; the fingerprint shows in the dialog and
  in `axe runtimes list`) before anything is sent, and only the sealed reply
  (`sealed.v1.<form>.…`) goes to `POST /api/forms/<form>/submit`, so neither
  the portal nor the server ever holds the credential. The runtime turns
  working once the node's login check passes. Where it is encrypted
  depends on where the portal runs (`web/lib/seal-inline.ts`), the first
  that works:
  1. **In Axe Desktop** (the Control Plane in a canvas browser pane): you
     type the value in the dialog and Desktop seals it with its own sealing
     code, so this works on a plain `http` server too. Desktop offers this
     only to the connected server's Control Plane page
     ([Desktop](desktop.md#the-control-plane-in-a-pane)).
  2. **In a browser on HTTPS or `localhost`** (a secure context): you type
     the value in the dialog and the page seals it with the browser's
     WebCrypto, using the same code as the form page
     ([`packages/sealed-form`](../../../packages/sealed-form/README.md)).
  3. **In a browser on plain `http`** (a LAN name such as `axe.lan`, which
     browsers give no WebCrypto): the dialog links the form page instead.
     Put the value there, copy the sealed reply it gives and paste it into
     the dialog's *Sealed reply* box.

  In 1 and 2, **Use the sealed form page instead** switches to 3.
- A device login: `device`, the sign-in `url` and, for Codex, the one-time
  `code` the CLI printed (`output` has the whole text). Claude's web sign-in
  and Antigravity's Google sign-in also return a `form` for the code the
  sign-in page shows. A device login started again while it still runs
  (the dialog closed and opened, an answer that came too late) returns that
  login, its link and code (and a new form for the code), with `text`
  starting "A sign-in of runtime <name> is already running".

Without `"via"`, the login is sent through Telegram from `bot` as before
(`axe runtimes login <runtime> --method <m> --bot <b>`).

**Portal writes.** `axe mono` on loopback has no sign-in: every request may
read and write. Elsewhere the portal signs in with a read session (`axe web
login-link`) and keeps no token. A read session may make only the
control-plane owner writes on the server's allowlist (`portal_write` in
`crates/axe-server/src/server.rs`), recorded as the owner, and only from the server's own pages: the request's
`Origin` must name the host it was sent to (`same_origin`), so a write from
another site, or with no `Origin`, gets 401. A standalone dashboard build on
another origin (`?server=`) can read but not write.
