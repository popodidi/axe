# Axe Desktop

A thin Electron shell around an axe server. The window has three layers: the
chrome (a strip with the app's controls and a thin frame), the workspace
inset in it as a card (the dot-grid canvas), and the chat as a companion
above or beside the workspace. The Portal (`web/`) stays the control plane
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

A remote profile's local node enrolls with its own Ed25519 key before it
first starts (`src/main/node/node-enroller.ts`; decision D of store doc
`harvis/docs/decisions/axe-multi-node-ux.md`): a join code minted with the
API key (or an `axe-desktop://connect` link's), then the bundled
`axe node join`; a taken host name comes back as `-2`. Its identity is sealed
with the keys; `node/node-identity.json` (0600) is the node's working copy.
Turning the node off drains it and keeps it enrolled unless the user also
removes it on the server. `src/main/node/node-enroller.real.test.ts` runs the
whole flow against a real `axe` when `AXE_DESKTOP_TEST_AXE` names one.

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
  profile, Server, Local Node and CLI, and its actions (`tray-menu.ts`). Quit
  Axe (⌘Q) leaves the daemons running; Quit Axe & Stop Local Daemons does
  not. Closing the window hides it.

Elsewhere (Linux development, CI) and with `AXE_DESKTOP_SUPERVISOR=none`, or
without a bundled `axe`, a local profile only attaches to an `axe
server`/`axe mono` already on its listen address and a local node is
reported as not run by Desktop.

With no profile saved, Main makes "This Mac", starts it and the window opens
on the [first run](#first-run). The profile menu in the
chrome strip switches profiles and opens Settings
(`src/renderer/components/settings-dialog.tsx`).

Development and the Electron check: with `AXE_SERVER` set, Desktop talks to
that server alone (a profile kept in memory, never saved), with a key from
`AXE_TOKEN` or `AXE_TOKEN_FILE` (default `~/.config/axe/token`); see
`src/main/config.ts`. On Linux without a keyring, keys are refused unless
`AXE_DESKTOP_BASIC_KEYSTORE=1` opts into Chromium's weak basic store.
`AXE_DESKTOP_IPC_TRACE=<file>` writes every IPC reply and push as JSON lines,
except the Terminal widget's (the end-to-end check greps it for keys).

## The companion

`src/renderer/hud-store.ts` is the companion store: one surface in one of
three forms, `hidden` (truly hidden with no floating HUD or canvas gutter),
`side` (docked on the profile's companion side, `width` 320-560 px, the default of a profile that saved nothing) and `full` (padded rounded full-area chat), with `lastExpanded`
(default `side`) and the layers over it (Preview Modal, ⌘K, recording, thread).
App-scoped shortcuts live in `src/shared/shortcuts.ts` (shared across Main
`before-input-event` on the host window and child `WebContentsView`s,
`components/hud.tsx`, top-bar tooltips, and empty-canvas hints): ⌘K / Ctrl+K
search, ⌘B / Ctrl+B show/hide chat (from Side or Full: hides chat while
preserving `lastExpanded`; from Hidden: restores `lastExpanded` and focuses
composer), ⌘⇧B / Ctrl+Shift+B Side/Full (from Hidden: opens Full), ⌘.
`takeOver`, Esc closes the topmost layer (a focused thread returns beside
the main chat, Full returns to Side; docked/hidden never hide chat). In Full,
the thread bar's focus button (`threadFocus`) gives the open thread the whole
chat area, the main chat kept mounted under it at its split width; the card's
left edge glides between the two on the compositor
(`src/renderer/thread-focus-motion.ts`).

- Geometry (`src/renderer/companion-geometry.ts`): Hidden sits off-edge beside
  `side` with zero workspace gutter and no hit region; Full fills the inset
  shell frame below the title bar with rounded corners; Side sits beside the
  workspace and `Frame` sets direct `left`/`right` insets on `.workspace` so it
  yields without invalidating descendant styles. ⌘K
  (`components/cmdk.module.css`) centers horizontally on the full window,
  overlaying both workspace and companion (blocking app dialogs stay above it).
- Motion (`src/renderer/companion-motion.ts`, FLIP): the frame (surface,
  edge, radius, shadow) glides its rect on the layout clock (275 ms); the
  content is laid out at once at the new rect and moved there with a
  transform and a clip from where the frame is, so the chat never reflows
  mid-glide. The chat face fades on show/hide (160 ms, entering 60 ms late).
  Hiding from Full plays the enter backwards: the face keeps its Full layout
  (sidebar, split thread) while hidden, glides on the time-reversed curve and
  fades over the end of the glide; native canvas panes stay occluded until it
  is out. Reduced motion: 0 ms.
- Per profile (`profiles.json` `client`, `ProfilePatch`
  `companionSide`/`sideWidth`): the side from Settings → General, the width
  from dragging the side's inner edge.
- Across reload and relaunch (`src/renderer/ui-state.ts`, schema-versioned,
  per profile in `<userData>/ui-state.json` through Main's
  `ProfileStateStore`, `src/main/profile-state-store.ts`, which also keeps the
  canvas in `workspaces.json`): the form and `lastExpanded`, the chat and
  thread (and its focus), the Full chat list's collapsed state and the last Settings
  section. The companion mounts only once both entries are applied, so a
  reload does not show the default form first; a stored chat, thread or pane
  that no longer resolves is dropped (`components/hud.tsx`,
  `workspace-store.ts` `pruneLayout`). Open layers, drag state and remote
  control prompts are never stored.
- Tokens: the shared ones in `packages/tokens`; Desktop's own in
  `src/renderer/styles/desktop-tokens.css` (`--frame`,
  `--workspace-radius`, `--side-*`, `--shadow-companion`/`--shadow-docked`,
  `--companion-*`, and `--drive-*` for remote control's frame, flash and
  pill).

## Remote control

Desktop is the rc server for its own UI (`axe rc`; protocol in
[docs/user/reference/api.md](../docs/user/reference/api.md#remote-control)).
The axe server only relays: it lists the connected clients and passes each
request, with the caller it verified, to one of them.

- `src/shared/rc.ts`: `defineRc()` declares a path or action (kind, scope,
  private, summary, JSON Schema) next to the state it exposes; the entries
  are in `src/shared/*-rc.ts`, with the text the owner reads for each change.
  Remote control settings, consent answers and allow lists are never in the
  manifest. A name is never repurposed: a breaking change gets a new one.
- `src/main/rc/rc-host.ts` (`RcHost`): the manifest, its `schema_rev`, Ajv
  validation of every body (`rc_unknown` with the nearest names,
  `rc_invalid`), watch subscriptions (`rc_watch` / `rc_unwatch` / `rc_event`,
  path filtering, 50 ms patch coalescing, real `lease` events, monotonic
  `rev`), and all policy enforced in Main independent of renderer visibility:
  owner calls apply directly (pausing any bot driver); task and non-run calls
  get `rc_denied`; bot runs need the owner's consent, in the scopes the header of
  `rc-host.ts` lists (`rc_consent_timeout` on expiry; `rc_cancel`
  and `rc_run_ended` immediate cleanup), 3-refusal muting, `private` read and
  `data` write enforcement, one driver at a time (`rc_in_use`), human-wins
  2 s pause (`rc_user_active`), optimistic `if_rev` checks (`rc_conflict`),
  bounded writes (20/s, 4 in flight), 2 min idle expiry fallback, `axe rc end`, `⌘.`
  takeover, and 10 s inverse-patch Undo / Undo all preserving subsequent
  human edits.
- `src/renderer/components/rc-drive.tsx`: the Layer-4 consent dialog (above
  global search ⌘K), one blue ring around the whole window (it rests 4 s
  after a watching bot's last look; the pill stays), compact chrome strip pill
  (`<bot> · Watching` + Stop / `<bot> · Driving` + Take over, the last change with Undo,
  full detail in tooltip/aria-label; Paused; Taken over with Undo all), one-shot touched
  flash (off under reduced motion), `⌘.` takeover
  (also in ⌘K), and **Settings → Remote Control** (On/Off, revocable allowed
  bots, muted bots).
- `src/main/rc/rc-ui-channel.ts` carries a validated call to the window
  (`axe:rc-call`) and its answer back (`axe:rc-reply`, `validate.rcReply`);
  no window, or no answer in time, is `rc_unavailable`.
- `src/renderer/rc-ui.ts` applies it with the store's own actions, saves the side and width
  with the profile as Settings and the drag do, and pushes local UI state
  changes back to Main (`axe:rc-state`, `validate.rcState`) for active watch
  streams.
- `src/renderer/notification-rules.ts` reads and changes the notification rules
  for both the Notification Rules section and `settings.rules.*`: in turn, from
  the server's current rules, writing only what differs.
- `ClientBridge` opens the chat socket with `?rc=1` on a server with
  capability `rc`, sends `rc_hello` (the profile's random `rcClientId` in
  `profiles.json`, this Mac's name) after `hello`, answers each `rc_req`
  with `rc_res` on the socket it came on, asks with `rc_claim` whether a pressed
  button still counts before its steps run, forwards `rc_cancel` / `rc_run_ended` /
  `rc_watch` / `rc_unwatch` / `rc_event`, and calls `rcHost.onDisconnect()` on
  disconnect or profile switch (cancelling prompts, watches and active leases).

## First run

With no profile saved, Main makes "This Mac" with the marker `setup` and starts
its server and node while the window opens (`src/main/profile/first-run.ts`;
not with a pairing link, which names another server). Over the window,
`src/renderer/components/first-run.tsx` asks which AI account to use and signs
in to it: one press waits for the node, installs the account's CLI (progress
from the node's report), adds its runtime and starts the login. Every step is
derived from the server and reread as it changes, and a failure shows its reason
(`first-run-words.ts`) and Try again. The form for the first bot follows, and
`setup` ends once it is made; connecting elsewhere instead drops that profile. The same
component shows inside the chat card for a connected server without a bot.

A login's form is verified and its secret sealed to the node's key in the
renderer with the shared `@axe/sealed-form` module (`packages/sealed-form`,
`src/shared/sealing.ts`, `packages/client-core/src/sealing.ts`); only the sealed reply crosses IPC
(`validate.submitForm`).

Every new profile starts from `src/shared/fresh-ui-state.ts`: Full chat, the
list folded, and `fresh`, under which the only chat greets
(`src/renderer/components/first-chat.tsx`) until the owner writes in it. A
saved layout has no `fresh`, so an existing profile keeps what it had.

With bots but no chat, the companion opens one
(one bot) or shows the Bot Picker.

## Axe and Axe Edge

One codebase, two apps that install side by side (Chrome and Chrome
Canary): **Axe** (`Axe.app`, v* releases) and **Axe Edge** (`Axe Edge.app`,
every `main` push). `src/main/app-identity.ts` holds what differs: bundle
id, userData folder, Keychain item, LaunchAgent labels, local port (8790 /
8791), URL scheme (`axe-desktop://` / `axe-desktop-edge://`), update feed;
`electron-builder.yml` and `electron-builder.edge.yml` extend
`electron-builder.common.yml` with the packaging side, and
`scripts/dist_mac.mjs --edge` stamps `axeBuild.app`. `AXE_DESKTOP_EDGE=1`
runs a development build as Axe Edge.

Axe was `Axe Desktop.app` before: it keeps that userData folder and its
Keychain item (`axe-desktop Safe Storage`), and runs its daemons again when
the app's path changes. On its first launch Axe Edge offers to import the
remote profiles of an edge-channel Axe (`src/main/edge-import.ts`;
`AXE_DESKTOP_IMPORT_FROM` points tests elsewhere).

## The `axe` command

The app bundles its own `axe` at `Contents/Resources/bin/axe`
(`electron-builder.common.yml` `extraResources`, from `target/release/axe`);
the node it starts puts that directory first on every agent run's `PATH`
(`crates/axe/src/cli.rs` `run_node`). The `axe` in the user's shell is
Axe's: Axe Edge links one only while Axe is not installed
(`AXE_DESKTOP_STABLE_AXE` overrides where it looks), and there is no
`axe-edge`.
`CliInstaller` (`src/main/cli/cli-installer.ts`) links it into PATH from
Settings → CLI (Copy Shell Env points there when a terminal has none):
`/usr/local/bin/axe`, else `~/.local/bin/axe` when that is not writable (or as administrator on request); Desktop never edits a shell
profile, it hands over the `export PATH=…` line instead. It inspects every
`axe` on the login shell's PATH (`which -a axe`) first: a manual `axe` (a
file, a Homebrew or cargo link) is never changed unless the user confirms
"Use Desktop's axe" (it is kept as `axe.bak`), and an `axe` earlier on PATH than Desktop's link shows a
shadowing warning. A link into an app bundle that is gone or another copy is
stale: a banner on launch repairs it. "Copy Shell Env" puts the profile's
`AXE_SERVER`, `AXE_CONFIG` and `AXE_TOKEN_FILE` exports on the clipboard
(`src/main/cli/shell-env.ts`; the key goes to a 0600 file in the profile's
directory, never to the clipboard). `axe upgrade` refuses to replace the
bundled binary (`crates/axe/src/upgrade.rs` `desktop_managed`).

## Updates

Releases live on this repository's GitHub Releases only (design §3.7), in
two update channels:

| Channel | Built by | GitHub release | Version | Feed |
|---|---|---|---|---|
| `beta` (Axe) | `.github/workflows/release.yml` on a `v*` tag (job `desktop`, around the `macos` job's `axe-macos-aarch64`) | the `Axe vX.Y.Z` release, beside Axe Core's assets | the tag's | `beta-mac.yml` |
| `edge` (Axe Edge) | `.github/workflows/image.yml` on `main` pushes (job `mac`, one commit at a time, skipping those a newer one has replaced; retried when no macOS runner picks it up) | the rolling prerelease `edge` (`Axe edge`), beside Axe Core's edge assets, replaced by each build | `<crate minor + 1>.0-edge.<run>.<sha>` (the `.dmg`'s name) | `edge-mac.yml` |

Both build with `.github/workflows/build-desktop.yml`: the `.dmg`, the
`.zip` (+ `.blockmap`) and `<channel>-mac.yml`, which also carries
`axeSchemaVersion` (axe-core `SCHEMA_VERSION` of the bundled `axe`). A
`release-dry-run/<name>` branch builds and checks both channels (release.yml
and image.yml) without publishing; its builds are unsigned.

The app is the channel: Axe follows `beta`, Axe Edge `edge`; there is no
setting (`AXE_DESKTOP_CHANNEL=beta|edge` picks one for a development run).
Beta sees `v*` releases; Edge sees those and the edge builds. An Axe set
to Edge by an earlier build (`settings.json` `updateChannel`, kept on
write) shows **Edge builds now ship as Axe Edge** with Axe Edge's `.dmg`
instead of **Up to date**, until Axe Edge has run (phase `moved`).

Axe offers only a release inside the active profile's server range
(`desktop_compat` on `GET /api/version`, `[min, max)`; none from an edge or
older server: unbounded), and connects only inside it
(`src/shared/desktop-compat.ts`; the bridge and the probe run the same
check). Each profile's last seen range is kept in
`<userData>/server-ranges.json` (`src/main/updater/server-ranges.ts`): a
profile switch decides again from the release list already fetched (and
from the one a check it interrupted still brings), and an offer past
another profile's range names that profile. Axe Edge skips ranges and
connects to a release server only on `NODE_PROTOCOL`.

`UpdateService` (`src/main/updater/`) checks on launch, every 6 hours and on
Check for Updates (`release-feed.ts`: the GitHub REST API with
`If-None-Match`, then the candidate's `<channel>-mac.yml`). It offers only a
version above the running one, and holds back one whose schema is older
than this Mac's data (`local-schema.ts`: `user_version` of each local
server's `axe.db`, WAL included, and the build's own schema). A failed check (offline, GitHub's rate limit, a bad
feed) keeps an offer already made and retries (at the rate-limit reset, or
in 30 minutes). An installed build asks `telemetry.axe-os.io` for the
newest version first (`newest-version.ts`); its "nothing newer" can only spare
a 6-hour check the request to GitHub, for less than a day
([what is counted](../telemetry/README.md#update-checks)).

- Unsigned build (a dry run or a local build): "Update available (vX) — Download DMG ↗"
  in the chrome strip, in Settings and in the menu bar (with a `•` badge); Main
  opens the `.dmg` in the browser. It never calls `quitAndInstall()`.
- Signed build: electron-updater (`signed-updater.ts`) downloads the
  `.zip` in the background, then "Update ready — Restart to install"
  (`quitAndInstall()`, or on quit). A failed download is "Download failed"
  with a plain reason (`download-failure.ts`; the raw error goes to the log)
  and "Retry", which is a check that starts the download again; it also runs
  by itself after 30 minutes. From the second failure in a row Settings links
  the `.dmg`. Every published build is signed, and
  fails without the repository secrets `MAC_CSC_LINK`,
  `MAC_CSC_KEY_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD` and
  `APPLE_TEAM_ID`: Hardened Runtime, `notarytool` notarization, stapled;
  the build stamps `axeBuild.signed` into its `package.json`
  (`build-info.ts`).

A development build does not check, nor bound servers by range.
`AXE_DESKTOP_UPDATE_API=<url>` points it at another GitHub API (the
end-to-end check's fake), prompting only, and checks ranges with its own
version.

## Layout

| Path | What |
|---|---|
| `src/main/` | Main: the window and its security (`security.ts`), the IPC boundary (`ipc.ts`), drafts on disk (`drafts.ts`), per-profile view state on disk (`profile-state-store.ts`), the `axe-blob:` protocol (`index.ts`) |
| `src/main/client/` | `ClientBridge`: HTTP, the single chat WebSocket, the protocol handshake; `probe.ts`, the one-shot connection test. Imports nothing from `main/server`, `main/node` or `main/supervisor` |
| `src/main/profile/` | `ProfileStore` (`profiles.json`, keys via `safeStorage`), `ProfileActivator` (one active profile), the part seams (`parts.ts`) and the active pointers |
| `src/main/cli/` | `CliInstaller` (the `axe` link in PATH, manual CLI coexistence, stale repair, the administrator step) and the shell env |
| `src/main/server/`, `src/main/node/` | `ServerController`, `NodeController`: the local daemons of the active profile. Neither imports the other or the client |
| `src/main/supervisor/` | `DaemonSupervisor` and `LaunchctlSupervisor` (per-user LaunchAgents) |
| `src/main/tray/` | The menu bar item: its menu (`tray-menu.ts`), Template icon and Electron glue |
| `src/main/updater/` | `UpdateService`, the GitHub release feed, the schema guard, the signed updater, build info |
| `src/main/hub/`, `src/main/notify/`, `src/main/voice/` | The data hub, native notifications, voice input |
| `src/main/rc/` | `RcHost` (remote control: manifest, validation, who may) and the window channel; see [Remote control](#remote-control) |
| `src/main/terminal/` | The Terminal widget's shells: Main owns the sessions, `transport.ts` reaches a local shell (the bundled `axe pty --stdio`) and `node-transport.ts` one on a node (through the server), and their two IPC channels are apart from the recorded ones |
| `src/main/telemetry/`, `src/renderer/telemetry.ts` | The [local activity log](../docs/user/guides/activity-log.md): every event is defined in `src/shared/telemetry.ts`, where a field can hold a number, yes or no, or a name from a fixed list, never text. A new channel or action is covered by itself; give a new button a `data-control` id (or `data-testid`) and refresh the lists with `AXE_BLESS=1 npx vitest run src/shared/telemetry.test.ts` (twice) |
| `src/main/settings.ts` | App settings (`settings.json`; `AppSettings` in `src/shared/profiles.ts`; the companion's side and width are per profile, in `profiles.json`) |
| `src/preload/` | `index.ts` exposes `window.axe` (`src/shared/ipc.ts` `AxeApi`) and nothing else; `browser-pane.ts` gives only the connected server's Control Plane page `window.axeDesktop.seal` (`src/shared/pane-seal.ts`, Main half `src/main/pane-seal.ts`); `widget-sandbox.ts` hands a generated widget its port |
| `src/renderer/` | React 19: the shell frame, canvas, companion, `<ChatSurface />`, `@axe-os/data-hub` (server data), Zustand (companion state) |
| `build/` | The app icons: Axe in Light Porcelain (`icon.icns`, `icon.ico`, `icons/` for Linux and the window icon) and Axe Edge in Dark Porcelain with its EDGE pill (`icon-edge.icns`), and both apps in both looks for the Dock icon the user picks (`app-icons/`, `src/main/app-icon.ts`), drawn from the brand art in `brand/` and `web/app/icon.svg` by `node scripts/make_icons.mjs` (which also draws the Portal's favicon and touch icon); `src/main/app-icon.test.ts` fails when they drift |
| `src/shared/` | Wire types (from `@axe-os/api-types`), IPC validators, profile views and validators, refs. Protocol levels, frame parsing and the built-in widgets (`WIDGETS`, drawn by `canvas/blocks.tsx`) are in `packages/client-core` (`@axe-os/client-core`) |

## Checks

From the repository root:

```sh
npm run lint -w desktop && npm run typecheck -w desktop && npm test -w desktop
npm -w desktop run build
cd desktop && npx playwright install chromium && npm run test:browser   # browser lab
xvfb-run -a npm -w desktop run test:electron   # needs target/debug/axe (or AXE_BIN), openssl and certutil (NSS); drop xvfb-run with a display
# control-plane-seal.spec.ts (task 4269) also needs the OpenCode CLI on PATH (skipped without); AXE_SEAL_SHOTS_DIR=<dir> saves light/dark composites
# updates.spec.ts alone needs no axe: npx electron-vite build && xvfb-run -a npx playwright test --config playwright.electron.config.ts tests/electron/updates.spec.ts
cargo build --release --locked -p axe-os && npm -w desktop run dist:mac   # on an Apple Silicon Mac: dist/Axe-Desktop-<version>-arm64.dmg (Axe.app) and -arm64-mac.zip, ad-hoc signed (scripts/dist_mac.mjs); `-- --edge`: Axe Edge, dist/Axe-Edge-<version>-arm64.dmg
```

Each run of `npm test` and `test:electron` has its own temp folder, removed when
the run ends (`src/test/temp-root.ts`): tests need not remove what they `mkdtemp`.
Traces and screenshots go to `test-results/` and stay.

`npm test` runs the model-based suites (`*.mbt.test.ts[x]`, `@axe-os/ui/testing`:
`AXE_MBT_CASES`, `AXE_MBT_SEED`, `AXE_MBT_PATH`, `AXE_MBT_REPLAY`,
`AXE_MBT_REPORT`) and the real-seam tests (IPC, drafts, `profiles.json`,
security, layer boundaries). `src/main/client/app.mbt.test.ts` runs the
connection and the chat data against the models the server is checked with
(`crates/axe-model`, built with `rustc` and
`rustup target add wasm32-unknown-unknown`). `UpdateService`'s suite
(`updater/update-service.mbt.test.ts`) runs it with the real feed over a
fake GitHub (`src/test/fake-github.ts`: rate limits, errors, bad feeds),
in unsigned and signed builds, switching profiles, against a migrating
local schema. The `CliInstaller` suite runs on a real
temporary filesystem (real symlinks, a `chmod 0555` `/usr/local/bin`, the
administrator script under `/bin/sh`). `test:electron` runs the app against a real
`axe mono`: from the environment (`app.spec.ts`), and through the first
run over HTTPS with a test CA trusted only in its scratch HOME
(`profiles.spec.ts`, which also checks no key reaches the renderer or the
IPC trace), and a bot's sealed form card filled in, sealed in the app and
delivered to the task's secrets folder with no plaintext anywhere else
(`forms.spec.ts`). CI runs it on pull requests that change Desktop or the Rust
crates, and in the release gate (`.github/actions/electron-e2e`).
`npm run dev` starts the app: saved profiles, or `AXE_SERVER`.
