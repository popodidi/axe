---
title: "Blobs"
description: "Immutable files on the server, named by their sha256."
---

Paths in `crates/axe-core/src/`, `crates/axe-telegram/src/`, `crates/axe-node/src/`, `crates/axe-server/src/` or `crates/axe/src/` (a file is in one) unless noted.

`axe blob add/show/list/link` (`blob.rs`) keeps immutable files on the server,
named by the sha256 of their bytes, so the same bytes are stored once. There
is no delete, overwrite or version. Contents live on local disk next to the
database, or in an S3-compatible bucket with `[blobs.s3]`. `axe blob link`
signs a URL (`/b/<sha256>/<name>?exp=..&sig=..`, at most seven days) that
opens without a sign-in, for example from a phone; it renders inline in a
sandbox, and answers HEAD and single byte ranges (`206`, `416` past the
end) so video plays in Safari. The signing key is created on first start; `[blobs]` sets the
directory, size limit and key file. Links live on the blob site
`b{host_sep}D` of `[server] domain` ([configuration](../reference/config.md));
without a domain a link has no URL (`--json` still gives its `path`). On the
blob site, blob HTML may run scripts in an opaque-origin sandbox and load
scripts, styles, fonts and images over https and audio or video from the
blob site itself (`media-src 'self'`), but cannot fetch, connect or
post (`connect-src 'none'`, `form-action 'none'`); the host
answers only `/b/` links and never a session, and `/b/` links on the
server's own host redirect to it (over https when an ingress forwarded the
request with `X-Forwarded-Proto: https`).

The dashboard's Store view lists and searches blobs and docs; a selected
item shows its metadata and an "Open full" link (the signed `/b/` URL, or
`/d/<path>` for a doc) beside a preview, and a doc an Export link that
downloads its stored file. A task's
artifacts preview store links inline (images, text, Markdown, sandboxed
HTML), re-signing an expired link from its sha256, and store docs: a doc
link on the server the portal reads (`/d/<path>` or `/doc?path=<path>`),
relative, or `doc:<path>` (`web/lib/artifact-reference.ts`). A bare path
stays a plain reference, and another host's doc link a file. Older artifact URLs open
too when a link-map doc (any doc path ending in `.links.tsv`, with `url` and
`sha256` columns; `blob_refs.rs`) maps them to a blob. A doc embeds a blob
by sha with `![alt](blob:<sha256>)` ([Docs](docs-store.md)).

`[blobs.s3]` (`crates/axe-core/src/config.rs`, `BlobsS3`) names the
endpoint, bucket, region, key prefix and path style, and how to
authenticate: SigV4 with an access key pair read from
`access_key_id_file` and `secret_access_key_file`, or a bearer token from
`bearer_token_url`, a URL that answers a GET (with any
`bearer_token_headers`) with JSON `{"access_token": ..., "expires_in": ...}`,
such as a cloud metadata server handing a workload its own identity. The
token is cached, fetched again a minute before it expires, and once more
when the bucket answers 401.

```toml
[blobs.s3]
endpoint = "https://storage.example"
bucket = "axe-blobs"
bearer_token_url = "http://metadata.example/token"
bearer_token_headers = { "Metadata-Flavor" = "Google" }
```
