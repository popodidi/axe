---
title: "MCP and live operation discovery"
description: "Connect MCP clients with axe mcp over stdio, and call newer server operations with axe call."
---

`axe` derives its HTTP API, compiled CLI, live discovery catalog
(`GET /api/meta/ops`) and Model Context Protocol (MCP) server from one
operation registry (`axe_service::OPS`). Every call reaches the same server
authorization and ownership gates (`Service::dispatch`).

## Stdio MCP server (`axe mcp`)

`axe mcp` runs a thin MCP server over standard input and standard output
(newline-delimited JSON-RPC 2.0, MCP protocol revision `2025-11-25` with
negotiation down to `2024-11-05`).

- **Transport:** `stdio` (`stdin`/`stdout` carry protocol messages only;
  diagnostics go to `stderr`).
- **Authentication:** Reuses the CLI's configured server (`$AXE_SERVER`,
  default `http://127.0.0.1:8790`) and credential (`$AXE_TOKEN` or
  `$AXE_TOKEN_FILE`, default `~/.config/axe/token`). `axe mcp` never opens the
  SQLite database directly and never assumes an implicit owner identity.
- **Authorization and scoping:** `tools/list` fetches
  `GET /api/meta/ops?outlet=mcp` with the configured credential, so the server
  advertises only operations permitted for that token (for example, an owner
  API key, a narrowed `roles/stats.reader` key, or a bot credential). Every
  `tools/call` executes against the server's canonical `/api/...` route, where
  resource ownership and IAM checks are enforced.
- **Tool annotations and schemas:** Each tool's `name` (`<noun>_<verb>`),
  `inputSchema`, `outputSchema` (MCP `2025-06-18` and newer) and
  `annotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`,
  `openWorldHint`) derive from the operation's `OpKind` (`Read`, `Write`,
  `Destructive`) and registry metadata.

### Configuring an MCP client

`axe` does not modify your MCP client configuration automatically. Add `axe`
manually to your client's stdio server list with `AXE_SERVER` and a scoped
credential (`AXE_TOKEN_FILE` or `AXE_TOKEN`):

```json
{
  "mcpServers": {
    "axe": {
      "command": "axe",
      "args": ["mcp"],
      "env": {
        "AXE_SERVER": "http://127.0.0.1:8790",
        "AXE_TOKEN_FILE": "/path/to/axe-token"
      }
    }
  }
}
```

Use a narrowed API key when a client only needs read-only telemetry:

```sh
axe token create --role roles/stats.reader --label mcp-readonly
```

### Running `axe mcp` directly

```sh
AXE_SERVER=http://127.0.0.1:8790 axe mcp
```

Send an `initialize` request followed by `notifications/initialized`,
`tools/list` and `tools/call` on `stdin`; close `stdin` for a clean shutdown.

## Calling newer server operations (`axe call`)

Compiled CLI commands (`axe task list`, `axe rule add`, ...) keep offline
`--help` and human-readable output. When a server is newer than your local
`axe` binary and adds an operation the compiled CLI does not yet know, use
`axe call`:

```sh
# List operations visible to your credential from GET /api/meta/ops
axe call --list
axe call --list --json

# Call an operation with a JSON object of path, query and body fields
axe call meta.version
axe call task.list --json '{"state": "pending", "limit": 10}'
axe call task.show --json '{"id": 42}'
```

Pass `--json -` to read the JSON argument object from standard input:

```sh
echo '{"title": "Check release notes"}' | axe call task.add --json -
```

Path parameters (`{id}`, `{name}`) are percent-encoded into the canonical
`/api/...` route, declared query parameters (and all remaining arguments on
`GET` operations) are encoded into the query string, and remaining fields on
write/destructive operations form the JSON request body. `axe call` always
sends requests to the configured `$AXE_SERVER` origin and refuses malformed or
cross-origin paths.

See [HTTP API](../reference/api.md#operation-discovery-and-mcp) for the
`GET /api/meta/ops` response shape and permission rules.
