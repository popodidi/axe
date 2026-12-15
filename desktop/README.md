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
Until Desktop supervises its own daemons (PR 4), a local profile attaches to
an `axe server`/`axe mono` already on its listen address (never stopping it)
and a local node is reported as not run by Desktop.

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

The packaged app carries the release `axe` for its platform at
`Contents/Resources/bin/axe` (`electron-builder.yml` `extraResources`); Main
uses it, and `CliInstaller` (`src/main/cli/cli-installer.ts`) puts it on the
user's PATH as a symlink (design §3.4):

- Detection is `which -a axe` over the login shell's PATH (`$SHELL -ilc`,
  `src/main/cli/shell.ts`: an app opened from Finder has launchd's short
  PATH), plus `/usr/local/bin/axe` and `~/.local/bin/axe`. Each `axe` is ours
  (a link to this app), stale (a link to an Axe Desktop that moved or is
  gone) or manual (anything else).
- Install links `/usr/local/bin/axe`, or `~/.local/bin/axe` when that folder
  needs admin rights; it never asks for them and never edits a shell rc file.
- A manual `axe` is never overwritten: the first run leaves "Install `axe`
  command in PATH" unchecked, and Settings → CLI PATH offers "Use Desktop's
  axe" behind a confirmation (Keep Manual cancels). The switch renames a
  manual `axe` in either target to `axe.bak` (or `axe.bak.N`) first; one
  elsewhere on PATH stays, and Settings says when it shadows Desktop's.
- A stale link is found on launch and repaired in one click (banner or
  Settings); in a root-owned folder Settings gives the `sudo ln` command.
- Copy Shell Env puts the active profile's `AXE_SERVER` (and `AXE_CONFIG`,
  `AXE_TOKEN_FILE` when the profile has them) on the clipboard; no key.
- `axe upgrade` run from inside an app bundle refuses to replace it and
  points at Axe Desktop (`crates/axe/src/upgrade.rs` `desktop_managed`).

The app refuses to link from a copy run off the disk image or a
Gatekeeper-translocated path (the link would break). In development there
is no bundle unless `AXE_DESKTOP_BUNDLED_AXE` names one.

## Packaging (macOS arm64)

```sh
cargo build --release --locked -p axe-os          # or AXE_BIN=<a macOS arm64 axe>
npm -w desktop run dist:mac                       # dist/Axe-Desktop-<ver>-arm64.dmg and -arm64-mac.zip
desktop/scripts/check_dist_mac.sh                 # what CI's desktop-macos job checks
```

`scripts/stage_axe.mjs` refuses a missing or non-arm64 binary. The app is
ad-hoc signed (no Developer ID yet), so Gatekeeper asks on first open
(right-click → Open, or `xattr -dr com.apple.quarantine`). The CI job
`desktop-macos` (`.github/workflows/ci.yml`) builds and checks it on every
pull request in the desktop scope.

## Layout

| Path | What |
|---|---|
| `src/main/` | Main: the window and its security (`security.ts`), the IPC boundary (`ipc.ts`), drafts on disk (`drafts.ts`), the `axe-blob:` protocol (`index.ts`) |
| `src/main/client/` | `ClientBridge`: HTTP, the single chat WebSocket, the protocol handshake; `probe.ts`, the one-shot connection test. Imports nothing from `main/server`, `main/node` or `main/supervisor` |
| `src/main/profile/` | `ProfileStore` (`profiles.json`, keys via `safeStorage`), `ProfileActivator` (one active profile), the part seams (`parts.ts`) and the active pointers |
| `src/main/cli/` | `CliInstaller` (the bundled `axe` on PATH), the login shell's PATH and Copy Shell Env |
| `src/main/server/`, `src/main/node/` | The local server and node parts (attach-only until PR 4). Neither imports the other or the client |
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
```

`npm test` runs the model-based suites (`*.mbt.test.ts[x]`, `@axe-os/ui/testing`:
`AXE_MBT_CASES`, `AXE_MBT_SEED`, `AXE_MBT_PATH`, `AXE_MBT_REPLAY`,
`AXE_MBT_REPORT`) and the real-seam tests (IPC, drafts, `profiles.json`,
security, layer boundaries). `test:electron` runs the app against a real
`axe mono`: from the environment (`app.spec.ts`), and through the First-Run
picker over HTTPS with a test CA trusted only in its scratch HOME
(`profiles.spec.ts`, which also checks no key reaches the renderer or the
IPC trace). `npm run dev` starts the app: saved profiles, or `AXE_SERVER`.
