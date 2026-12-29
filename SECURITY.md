# Security policy

## Reporting a vulnerability

Please do not open a public issue for a security problem. Report it with
GitHub's [private form](https://github.com/popodidi/axe/security/advisories/new)
(**Report a vulnerability** on this repository's Security tab). Include the
affected version or commit, the impact, and steps to reproduce.

You should get an acknowledgement within a week. Fixes are released as a new
version; the advisory is published once a fixed release is available.

## Supported versions

Only the latest release receives security fixes.

## Threat model in brief

- Unless started with `--no-auth`, every `axe server` request needs a
  credential (an API key, a run token, the ops token for login links) or a
  browser session (`allowed` in `crates/axe-server/src/server.rs`), on any
  listen address; only `/healthz`, `/metrics`, `/login`, the static
  sealed-form page, routes whose one-time code is the credential (node join,
  Desktop pairing), signed `/b/` links and `--public` tunnels are open.
  There is no shared instance token. A session (one-time `axe web
  login-link` codes or an owner API key on `/login`) lasts 30 days and is
  revoked with `axe token revoke`. Plain HTTP carries the cookie and keys in
  the clear, so keep the server on a trusted network.
- A server started with `--no-auth`, `axe mono` on loopback and the local
  profile of Axe (macOS) ask for no credential: every program that can reach
  the address may read and write. Browsers on the same machine reach it too,
  so it accepts browser requests only from its own address: a page of
  another site is refused by its `Origin` or `Sec-Fetch-Site`, and on
  loopback a foreign `Host` name is refused (`open_refusal` in
  `crates/axe-server/src/server/access.rs`). On another listen address, set
  `[server] domain` so that foreign names are refused there as well.
- The node runs coding agents with the permissions you configure in
  `[agents]` (the built-in Claude Code command bypasses its permission
  prompts). Treat every task spec as code that will run on the node
  host.
- Telegram bot tokens are stored in the server's database, sealed with the
  key file `channel.key` (0600, in its state folder), and never logged or
  returned by the API. Only the configured owner's messages
  in allowlisted chats are accepted.
- Sealed forms (`axe form`) carry owner input to the node encrypted to
  the node key (`dispatcher.key`, 0600). The channel and the server see
  only the form's metadata and ciphertext, which the server keeps in memory
  until delivery. The form page's code is the trust root; a server could swap
  the key on the first form a browser sees, so compare the fingerprint once
  (`axe form key`). Values are files readable by the node's user, like
  its logins: every task run as that user can read them.
- Sealed messages (`axe form send`, `axe web login-link --tg`) go the other
  way, encrypted on the node host to a key derived from the owner's
  passphrase (`axe form reply-key`; `ReplyKey` in `crates/axe-core/src/sealed.rs`).
  The server and the channel see the sender, purpose, expiry and ciphertext.
  The ciphertext stays in the chat and allows offline guessing of the
  passphrase, so choose a long one and send material that expires or can be
  rotated. Like forms, the page's code is the trust root.
