# Axe Desktop

A thin Electron shell around an axe server: a full-screen dot-grid canvas with
the chat as a floating HUD over it. The Portal (`web/`) stays the control plane
in the browser. Design: store doc `harvis/docs/decisions/axe-desktop-app.md`.

## Profiles

Desktop keeps several saved profiles and exactly one active one
(design §3.6). A profile has three parts: the `client`, a `server` (remote:
URL and API key; or local: an allocated directory and a loopback listen
address) and an optional local `node` (its own allocated directory and node
key). Everything lives in `<userData>/profiles.json` (mode 0600,
`src/main/profile/profile-store.ts`); keys are stored only as Electron
`safeStorage` ciphertext (the macOS Keychain) and are decrypted in Main for
the client's `Authorization` header and the node. The renderer sees redacted
views (`hasKey`), never a key.

`ProfileActivator` (`src/main/profile/profile-activator.ts`) runs every
switch as one serialized sequence: disconnect client, stop node, stop server,
swap `<userData>/active/{server,node}.toml`, start server, start node,
connect client. An inactive profile has no running daemon and no socket.

## Local daemons and the menu bar

On macOS a local server and a local node run as per-user LaunchAgents,
`~/Library/LaunchAgents/io.axe-os.{server,node}.plist`, loaded with
`launchctl bootstrap gui/<uid>` (`src/main/supervisor/`, behind the
`DaemonSupervisor` interface so `SMAppService` can replace it later); inspect
one with `launchctl print gui/$(id -u)/io.axe-os.server`. Each runs the
bundled `axe` from its profile's directory
(`<userData>/profiles/<id>/server/`: `config.toml`, `axe.db`, `blobs/`,
`log/server.log`; `node/`: `config.toml`, `token` (0600), `runtimes/`,
`cli/`, `worktrees/`, `log/node.log`); Desktop writes each `config.toml` once
and then leaves it to the user. launchd restarts a crashed daemon (at most
every 10 s) and keeps both running after Desktop quits.

- `ServerController` (`src/main/server/`): before starting, an `axe`
  already answering `/healthz` on the listen address is attached as
  External and never stopped or restarted; its own daemon left running by a
  previous Desktop is adopted.
- `NodeController` (`src/main/node/`): the node works for the profile's
  server, local or remote (`AXE_SERVER`, the node key in `token`). Its
  active runs come from the node's journal. When something would stop a
  node with active runs (a profile switch, Restart, Stop, Quit & Stop), a
  dialog asks: Drain (SIGUSR1: the runs finish first), Force, or Cancel.
- After a Desktop upgrade, daemons on the older `axe` restart at once when
  idle; with active runs a banner waits for them ("Restart now" to go
  sooner).
- The menu bar item (`src/main/tray/`, a Template icon) shows the active
  profile, Server, Local Node and CLI, and has Switch Profile…, Restart /
  Stop Local Daemons, View Logs, Check for Updates, Quit Desktop (⌘Q: the
  daemons keep running) and Quit Desktop & Stop Local Daemons. Closing the
  window hides it.

Elsewhere (Linux development, CI) and with `AXE_DESKTOP_SUPERVISOR=none`, or
without a bundled `axe`, a local profile only attaches to an `axe
server`/`axe mono` already on its listen address and a local node is
reported as not run by Desktop.

With no profile saved, the window opens on the First-Run picker (This Mac,
or Remote Server with an optional local node). The pill at the top right
switches profiles and opens Settings (Server, Local Node, App & Client).

Development and the Electron check: with `AXE_SERVER` set, Desktop talks to
that server alone (a profile kept in memory, never saved), with a key from
`AXE_TOKEN` or `AXE_TOKEN_FILE` (default `~/.config/axe/token`); see
`src/main/config.ts`. On Linux without a keyring, keys are refused unless
`AXE_DESKTOP_BASIC_KEYSTORE=1` opts into Chromium's weak basic store.
`AXE_DESKTOP_IPC_TRACE=<file>` writes every IPC reply and push as JSON lines
(the end-to-end check greps it for keys).

## The `axe` command

The app bundles its own `axe` at `Contents/Resources/bin/axe`
(`electron-builder.yml` `extraResources`, from `target/release/axe`).
`CliInstaller` (`src/main/cli/cli-installer.ts`) links it into PATH from the
First-Run footer ("Install `axe` command in PATH") or Settings → App &
Client → CLI PATH: `/usr/local/bin/axe`, else `~/.local/bin/axe` when that is
not writable (or as administrator on request); Desktop never edits a shell
profile, it hands over the `export PATH=…` line instead. It inspects every
`axe` on the login shell's PATH (`which -a axe`) first: a manual `axe` (a
file, a Homebrew or cargo link) is never changed unless the user confirms
"Use Desktop's axe" (it is kept as `axe.bak`), the checkbox starts unchecked
when one exists, and an `axe` earlier on PATH than Desktop's link shows a
shadowing warning. A link into an app bundle that is gone or another copy is
stale: a banner on launch repairs it. "Copy Shell Env" puts the profile's
`AXE_SERVER`, `AXE_CONFIG` and `AXE_TOKEN_FILE` exports on the clipboard
(`src/main/cli/shell-env.ts`; the key goes to a 0600 file in the profile's
directory, never to the clipboard). `axe upgrade` refuses to replace the
bundled binary (`crates/axe/src/upgrade.rs` `desktop_managed`).

## Layout

| Path | What |
|---|---|
| `src/main/` | Main: the window and its security (`security.ts`), the IPC boundary (`ipc.ts`), drafts on disk (`drafts.ts`), the `axe-blob:` protocol (`index.ts`) |
| `src/main/client/` | `ClientBridge`: HTTP, the single chat WebSocket, the protocol handshake; `probe.ts`, the one-shot connection test. Imports nothing from `main/server`, `main/node` or `main/supervisor` |
| `src/main/profile/` | `ProfileStore` (`profiles.json`, keys via `safeStorage`), `ProfileActivator` (one active profile), the part seams (`parts.ts`) and the active pointers |
| `src/main/cli/` | `CliInstaller` (the `axe` link in PATH, manual CLI coexistence, stale repair, the administrator step) and the shell env |
| `src/main/server/`, `src/main/node/` | `ServerController`, `NodeController`: the local daemons of the active profile. Neither imports the other or the client |
| `src/main/supervisor/` | `DaemonSupervisor` and `LaunchctlSupervisor` (per-user LaunchAgents) |
| `src/main/tray/` | The menu bar item: its menu (`tray-menu.ts`), Template icon and Electron glue |
| `src/preload/` | Exposes `window.axe` (`src/shared/ipc.ts` `AxeApi`) and nothing else |
| `src/renderer/` | React 19: canvas, HUD, `<ChatSurface />`, TanStack Query (server data), Zustand (HUD state) |
| `src/shared/` | Wire types (type-only from `web/lib/api.ts`), frame parsing, IPC validators, profile views and validators, protocol levels, refs |

## Checks

From the repository root:

```sh
npm run lint -w desktop && npm run typecheck -w desktop && npm test -w desktop
npm -w desktop run build
cd desktop && npx playwright install chromium && npm run test:browser   # browser lab
xvfb-run -a npm -w desktop run test:electron   # needs target/debug/axe (or AXE_BIN), openssl and certutil (NSS); drop xvfb-run with a display
cargo build --release --locked -p axe-os && npm -w desktop run dist:mac   # on an Apple Silicon Mac: dist/Axe-Desktop-<version>-arm64.dmg and -arm64-mac.zip
```

`npm test` runs the model-based suites (`*.mbt.test.ts[x]`, `@axe-os/ui/testing`:
`AXE_MBT_CASES`, `AXE_MBT_SEED`, `AXE_MBT_PATH`, `AXE_MBT_REPLAY`,
`AXE_MBT_REPORT`) and the real-seam tests (IPC, drafts, `profiles.json`,
security, layer boundaries). The `CliInstaller` suite runs on a real
temporary filesystem (real symlinks, a `chmod 0555` `/usr/local/bin`, the
administrator script under `/bin/sh`). `test:electron` runs the app against a real
`axe mono`: from the environment (`app.spec.ts`), and through the First-Run
picker over HTTPS with a test CA trusted only in its scratch HOME
(`profiles.spec.ts`, which also checks no key reaches the renderer or the
IPC trace). `npm run dev` starts the app: saved profiles, or `AXE_SERVER`.
