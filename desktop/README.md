# Axe Desktop

A thin Electron shell around an axe server: a full-screen dot-grid canvas with
the chat as a floating HUD over it. The Portal (`web/`) stays the control plane
in the browser. Design: store doc `harvis/docs/decisions/axe-desktop-app.md`.

PR 1 talks to one server from the environment: `AXE_SERVER` (default
`http://127.0.0.1:8790`) and a token from `AXE_TOKEN` or `AXE_TOKEN_FILE`
(default `~/.config/axe/token`), read in Main only (`src/main/config.ts`).
Profiles, the bundled CLI, daemons and releases are later PRs.

## Layout

| Path | What |
|---|---|
| `src/main/` | Main: the window and its security (`security.ts`), the IPC boundary (`ipc.ts`), drafts on disk (`drafts.ts`), the `axe-blob:` protocol (`index.ts`) |
| `src/main/client/` | `ClientBridge`: HTTP, the single chat WebSocket, the protocol handshake. Imports nothing from `main/server`, `main/node` or `main/supervisor` |
| `src/preload/` | Exposes `window.axe` (`src/shared/ipc.ts` `AxeApi`) and nothing else |
| `src/renderer/` | React 19: canvas, HUD, `<ChatSurface />`, TanStack Query (server data), Zustand (HUD state) |
| `src/shared/` | Wire types (type-only from `web/lib/api.ts`), frame parsing, IPC validators, protocol levels, refs |

## Checks

From the repository root:

```sh
npm run lint -w desktop && npm run typecheck -w desktop && npm test -w desktop
npm -w desktop run build
cd desktop && npx playwright install chromium && npm run test:browser   # browser lab
xvfb-run -a npm -w desktop run test:electron   # needs target/debug/axe (or AXE_BIN); drop xvfb-run with a display
```

`npm test` runs the model-based suites (`*.mbt.test.ts[x]`, `@axe-os/ui/testing`:
`AXE_MBT_CASES`, `AXE_MBT_SEED`, `AXE_MBT_PATH`, `AXE_MBT_REPLAY`,
`AXE_MBT_REPORT`) and the real-seam tests (IPC, drafts, security, layer
boundaries). `npm run dev` starts the app against `AXE_SERVER`.
