---
title: "HTTP API"
description: "Authentication, sessions and where the route table lives."
---

With a token, every request needs `Authorization: Bearer <token>` or, for
reads, a browser read session; `/healthz`, `/metrics` and signed `/b/` links
are open, and a page without either gets the login page (`allowed` and
`login_route` in `crates/axe-server/src/server.rs`). The session is an HttpOnly
cookie that makes reads for 30 days, except Telegram message content, asks
and forms, which stay token-only (`private_read`); it also reads the store
(blobs, docs) and service logs (`store_read`). Its only writes are the owner's
control-plane writes in `portal_write` (board presses, runtime management,
bots and their channels, the owner reset, and the setup dismissals
`POST /api/setup/dismissals` and `DELETE /api/setup/dismissals/<id>`), from
the server's own pages (`Origin` must match), recorded as the owner.
`GET /api/setup` is the progressive-setup checklist
([What to set up next](../guides/progressive-setup.md)). A browser gets one from `axe web login-link` (a one-time code,
`crates/axe-server/src/login.rs`; `--next board` lands on the bot's board, `/bots/<name>?tab=board`), the token
on `/login`, or `POST /api/session` with the token; `POST /api/session-end`
clears it. Signing in on a page's login screen returns to that page. The server refuses a non-loopback listen address without a token
file. Expose it only on a trusted network: reads include full agent logs. Bodies are JSON, errors are
`{"error": "..."}`, and `X-Axe-Request-Id` makes a write retry-safe.

The route table is `route`, `service_route`, `tunnel_route`, `bot_route`, `goal_route`, `doc_route` and `blob_api` in
`crates/axe-server/src/server.rs`; node operations are in `remote.rs`. Response
shapes are the serialized Rust types, exported to `web/lib/api.ts`. There is
no version prefix. A tunnel's host (`t-<id>{host_sep}D`) is `tunnel_site`
and `tunnel_forward`, and the node dials back for each tunnelled connection
at `GET /api/dispatcher/tunnel/<stream>` with its token (`tunnel_reverse`);
`GET /api/tunnels/<id>` adds `requests`, the tunnel's latest access log lines
(`?limit=`, 20 by default); `GET /api/tunnels` adds `access` (the last day's
request count and latest request) to each, and both add `service` for a
service's tunnel. A service with `--tunnel` carries `tunnel`, `tunnel_id` and,
while tunnels are on, `tunnel_url`.
