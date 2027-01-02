---
title: "Sealed forms and messages"
description: "Ask the owner for values only the node can read, and send sealed messages back."
---

Paths in `crates/axe-core/src/`, `crates/axe-telegram/src/`, `crates/axe-node/src/`, `crates/axe-server/src/` or `crates/axe/src/` (a file is in one) unless noted.

`axe form ask` (`sealed.rs`, `form.rs`) asks the owner for values (secret,
text, code, choice and file fields) that only the node can read, for
any task or bot session:

```sh
axe form ask --channel chat --purpose "Deploy token" --field token:secret:required:env=DEPLOY_TOKEN --wait
axe form ask --channel tg --bot ops --purpose "Deploy token" --field token:secret:required:env=DEPLOY_TOKEN --wait
```

- A field can declare a format: `prefix=TEXT`, `len=MIN..MAX` (characters)
  and `chars=digits|nospace`, for example
  `--field chat:code:required:chars=digits` or
  `--field token:secret:prefix=ghp_:chars=nospace`. The page shows the first
  problem under the field ("contains 2 spaces: likely a wrapped line") and
  holds the seal until it is fixed; the node refuses a value that still fails
  with the same words (`Check` in `sealed.rs`). Nothing trims or rewrites a
  value. `/runtimes` login forms declare each method's format
  (`runtime::login_check`, or the provider row's key format for a provider
  login), and a runtime login refuses a malformed credential by name before
  storing it. A runtime login form signed before forms named a `provider`
  reads and delivers as before; one a node cannot read (an older node given a
  `provider`) is refused whole, so a node and server upgrade together.
- `--channel` (required, no default) names where the owner answers:
  - `chat`: a form card in an axe chat, which axe Desktop fills in
    ([Forms in chat](#forms-in-chat)). The chat is the run's own
    (`$AXE_BOT_CONTEXT` = `axe_chat:<id>`) or `--chat ID`; the card goes from
    the caller (a bot run's bot, a task run's owner bot), which must be a
    member of the chat.
  - `tg`: a Telegram prompt from `--bot`, which must be able to write to the
    owner's private chat. `/runtimes` login forms come from the bot the
    owner typed `/runtimes` in.
- The prompt's "Open sealed form" button is a reply keyboard. A chat shows
  only its latest one, so while several forms are open in a chat the
  keyboard holds one button per form, labelled with its purpose. Once a form
  is delivered, rejected for good or expired, the bot tells the owner the
  outcome in that chat with a keyboard of the forms still open there, or
  removes it (`form_keyboard` and `form_reply` in `telegram.rs`,
  `Forms::take_closing` in `form.rs`).
- To test forms (CI, post-deploy checks), do not prompt the owner on
  Telegram: post the form to a test chat (`--channel chat --chat ID`), then
  submit a reply sealed to the printed link's spec with `axe form submit`
  (or through the link's page or the card). No message reaches Telegram;
  the test in `crates/axe/tests/telegram.rs`
  (`a_finished_form_removes_its_button_and_chat_forms_send_nothing`) pins
  this.

- The node signs the form with its key (`dispatcher.key`, P-256, 0600,
  made on first start next to the config file; `axe form key` prints its
  fingerprint, as do `axe runtimes list` and every form). Compare it
  once.
- The link opens the static form page (see [The form page](#the-form-page))
  with the signed spec in its URL fragment. The page encrypts the values in the browser to the node
  key and returns `sealed.v1.<form>.<ciphertext>`: through the Telegram Mini
  App button the server sends the owner, pasted into the chat, a `.sealed`
  file, or `axe form submit`.
- The server keeps ciphertext in memory only, until the node takes the
  reply (or the form expires), and records only names and outcomes. Open
  forms' signed specs, asking bots and prompt locations are kept in `forms.json`
  next to the database, so a server restart keeps their links working until
  they expire; a reply held at the restart is dropped and must be sent again
  (`Forms::open` in `form.rs`). Until a delivery wake is recorded, the file
  also keeps the names of the fields that arrived so a restart can retry the
  notice. Replies stay out of the file.
  The node checks its signature, the expiry and one use, decrypts, and
  writes each value as a 0600 file in the target: the task's or bot's
  `$AXE_SECRETS_DIR` (`<run_root>/task-<id>/.secrets`, outside `repos/`;
  `env=VAR` fields are also set on its later runs), or a git credential for
  `--git <host>` that the node's clones fall back to
  (`[forms] git_credentials`). A git credential lands on one node: with
  several connected, name it (`axe form ask --channel chat --git HOST --node ID`, which
  sends `?node=ID` to `POST /api/forms`); unnamed, the request is refused
  rather than sealed to a guess.
- A bot or task run asks only for its own bot's or task's secrets (or the
  owner's reply key), from its own bot: another bot's secrets and
  `--git` are the owner's to ask for (403; see
  [Security config](../reference/api.md#security-config)).
- It also sees and answers only those: `axe form list` and `show` leave out
  every other form (of the owner's reply key it sees the state, not the
  link), and a reply it submits to another form is a 403. The owner answers
  any form, from axe Desktop, the portal, Telegram or their own CLI.

## When a form arrives

Once the node accepts a reply, the asking bot gets one wake due immediately.
For a task, its owner bot gets the wake and the task log still records delivery.
The bot should first confirm receipt in the same chat and say what it will do
next. It can check the task before repeating work already underway.

The wake goes to the card's axe chat or thread, or to the Telegram chat if
the asking bot sent the prompt. A link alone or a different Telegram sender
puts it in `background`. A held reply waits for delivery. A refusal or expiry
sends no wake. Owner-started runtime sign-ins, git credentials and reply keys
wake nobody.

The system notice lists the form id, purpose, target and names of fields
received. It contains no values. A bot can submit its own form, so a delivery
notice cannot serve as an `--approval-ref` or `--owner-ref`.

## Forms in chat

`axe form ask --channel chat` posts one chat message whose `flags.form`
holds the form's card: `{id, link, purpose, expires, state}`
(`Form::card` in `form.rs`, `form_post` in `server.rs`,
`messaging::post_form`). Its text is a one-line summary for clients that do
not render cards (`axe chat log`). Posting the card wakes no bot. The server keeps
`state` current: `open`, `submitted` (a reply held for an offline node),
`delivered` or `expired`, written to the message (no `edited_at`) and sent
as `message_updated` (`Forms::take_chat_updates`, `form_chat_sync`). A
server restart keeps the card of an open form; the response to `POST
/api/forms` carries the message as `chat` (`{chat, message}`).

axe Desktop renders the card in chat
(`desktop/src/renderer/components/sealed-form-card.tsx`), with the same
field controls as runtime sign-in (`sealed-form-fields.tsx`):

- It verifies the link's signed spec in the app and seals the values there
  to the node's key (`packages/client-core/src/sealing.ts`, the shared
  [`packages/sealed-form`](../../../packages/sealed-form/README.md)); only the
  sealed reply crosses to the app's main process (up to 256 KiB, the
  server's cap) and to `POST /api/forms/<id>/submit`. A file is read in the
  app and sealed with the rest; it is never uploaded as a blob.
- The node key is trusted on first use per node, as the form page does; a
  changed key is shown and must be accepted before anything is sent.
- Up to 5 fields, an open card is expanded inline; with more, it shows
  **Fill form**. Delivered and expired cards are one row; a forged or
  tampered link shows why and takes no input. The app reads `GET
  /api/forms/<id>` once per card, so a form the server no longer holds
  (finished over an hour ago) shows as finished.
- In a chat you read but are not a member of (two bots' chat), the card
  shows the purpose and fields, with no inputs.
- A form link pasted as text (`…/form/#f=…`) is shown as a card too.

The portal has no chat view, so it shows no form cards; the only forms it
fills in are runtime sign-ins ([The form page](#the-form-page)).

The reverse, sealed messages to the owner (sealed messages in `sealed.rs`):

```sh
axe form reply-key --bot ops --wait   # once: the owner sets a passphrase
axe form send --bot ops --purpose "Staging DB password" --secret-file pw.txt
axe web login-link --tg --bot ops     # a one-time portal sign-in link, sealed (the owner's credential only)
```

The owner's passphrase arrives through a sealed form; the node keeps
only the key derived from it (`[forms] reply_key_file`). `axe form send`
(`--secret-file`, `--link` or `--file`, 2 KiB in all) runs on the node
host, encrypts there and sends an inline "Open sealed message" Mini App
button whose form page link carries the ciphertext in its fragment. The page
asks for the passphrase and decrypts in the browser. Telegram and the server
see only the sender, purpose, expiry and ciphertext.

## The form page

The page ([`crates/axe-server/form`](../../../crates/axe-server/form/README.md))
is static: it verifies the spec, encrypts in the browser and sends nothing
anywhere; the reply leaves only through Telegram, a paste or a file. Its
Content-Security-Policy allows only its own scripts and styles, no inline
script, no third-party origin and no connections. The spec or message rides
in the URL fragment, which browsers never send to the page's host. There are
two copies of the same files:

- **Instance**: `axe server` serves the page, embedded in its binary, at
  `<portal>/form/` on its `[server] domain`, with no sign-in and the policy
  as a response header (`form_page.rs`).
- **Public**: <https://popodidi.github.io/axe/form/>, published from `main`
  by the repository's `form-page` workflow.

`[forms] page` picks one (the server reads it; `Forms::page_for` in
`config.rs`):

```toml
[forms]
page = "auto"        # default; or "instance", "public"
# page_url = "https://forms.example/"   # an explicit page instead of page
```

- `auto`: the instance page when the domain is served over HTTPS
  (`[server] scheme = "https"`), else the public page. The page needs the
  browser's WebCrypto and passkeys, which browsers give only to a secure
  context (HTTPS or `localhost`), and Telegram opens only HTTPS Mini Apps,
  so an `http` domain (a LAN name such as `axe.lan`) or no domain at all
  (a Telegram-only server) uses the public page.
- `instance`: always the instance page. It needs `[server] domain` over
  HTTPS, or a loopback domain for local testing (`localhost:8790`, where
  Telegram buttons cannot open it); the server refuses to start otherwise.
- `public`: always the public page.
- `page_url`: a page you host yourself (a copy of the same files); it cannot
  be combined with `page`.

Axe Desktop needs no page: when it signs a runtime in or fills in a form card in chat ([Forms in chat](#forms-in-chat)), it checks
the node's signed spec and seals the values in the app with the same code
the page runs
([`packages/sealed-form`](../../../packages/sealed-form/README.md)), then
sends only the sealed reply. The portal's runtime sign-in needs no page
either when Desktop or the browser can seal for it: in Desktop, or on HTTPS
or `localhost`, the value is typed in the dialog and sealed there
([Runtimes from the portal](../guides/runtimes-from-the-portal.md)).

The server logs the resolved page at startup ("form links open ...").
Changing it applies to links made afterwards; a form already sent keeps its
link. Trust: the page is the code that sees the owner's values before
encryption. The instance page is only as trustworthy as the server serving
it (and whoever can change its binary or its TLS); the public page is only
as trustworthy as this repository's `main` and GitHub Pages. Passkeys and
saved keys are kept per site, so a device that saved a key on one page asks
for the passphrase once on the other.

