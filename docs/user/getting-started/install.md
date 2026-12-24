---
title: "Install"
description: "Install Axe Core (the axe binary), verify a release, and keep the binary and its agent skill current."
---

Axe Core is the `axe` binary: server, node and CLI in one. Install it with:

```sh
curl -fsSL https://axe-os.io/install.sh | sh
```

Then run `axe mono` and open http://127.0.0.1:8790
([Quickstart](quickstart.md)), or ask your coding agent to "Set up axe.":
the installer also installs the agent skill it follows. [`install.sh`](../../../install.sh) (the
release asset `https://github.com/popodidi/axe/releases/latest/download/install.sh`,
which that URL redirects to) installs the Linux x86_64 or macOS arm64 release
binary to `~/.local/bin` after checking it against the release's
`SHA256SUMS`, then runs `axe skill install`; its header lists the settings
(`AXE_VERSION`, `AXE_INSTALL_DIR`). Other platforms, or a build from source:

```sh
cargo install --locked --git https://github.com/popodidi/axe axe-os   # binary `axe`
```

The crate is `axe-os`; the binary and the library are `axe`. It sits on the
workspace's lower layers (crate names, not products: the product Axe Core is
the whole binary): `axe-telemetry` ([what telemetry can send](../../../telemetry/README.md),
and the library that writes and reads it), `axe-core` (primitives, storage, actions),
`axe-service` (the operations the API and CLI are derived from, and their
access checks), `axe-telegram` (the gateway), `axe-node` (the node) and `axe-server` (the
HTTP server); `axe-os` itself is the CLI. `axe server` serves the dashboard
built from `web/` at `/` when `web/out` exists at build time (build `web/`
first, see [web/README.md](../../../web/README.md); without it `/` says the
portal is not built), each view at its own path (`web/lib/route.ts`). The Cargo feature `ts`
(`crates/axe/Cargo.toml`) generates the dashboard's TypeScript API types.

Axe Core and Axe Desktop share one release cycle: each GitHub release holds
both. Releases (`.github/workflows/release.yml`), titled `Axe vX.Y.Z`, publish
a server image, Linux x86_64 and macOS arm64 Axe Core tarballs, the
`skills/axe` tarball and Axe Desktop from a `vX.Y.Z` tag, with sha256 sums; verify with `gh release download <tag> -R popodidi/axe && sha256sum -c
SHA256SUMS`, or without a GitHub login `curl -LO
https://github.com/popodidi/axe/releases/download/<tag>/<asset>`. Other
platforms install from source with `--tag <tag>`. Each release's notes open
with its "What's new" section from [CHANGELOG.md](../../../CHANGELOG.md).

Builds of `main` are not releases. Each `main` commit's build is the image
`ghcr.io/popodidi/axe:sha-<commit>` (Linux x86_64, newest 30 commits kept),
and the one prerelease `edge` (titled `Axe edge`) holds the newest finished build of `main` for every
platform a release has (`axe-edge-<os>-<arch>.tar.gz`, each with its
`.sha256`, and Axe Desktop's edge build; `.github/workflows/image.yml`),
replaced by each newer `main` build that has both products (a build
missing Axe Desktop leaves the previous `edge` in place; when `main` moves
faster than the macOS build, commits a newer one has already replaced are
skipped) and
never marked latest: `install.sh` and a default `axe upgrade` install `v*`
releases only ([Edge channel](#edge-channel) follows it). Its notes open with
its one version, `<next minor>-edge.<run>.<sha>` (`0.12.0-edge.121.2307b5b`
after v0.11.0), which is Axe Desktop's; Axe Core's edge binaries show the
commit in `axe --version`.

These docs describe `main`, and releases can lag it: a release may lack
commands or flags named here (`axe <command> --help` is authoritative for the
binary you run). `axe --version` names the commit after the version (`axe
0.4.0 (56305982f192)`) when the build knew it (`crates/axe-core/build.rs`), so a
`main` build is distinct from the release it follows.

## Keeping axe and its skill current

Every binary embeds the agent skill in `skills/axe` (`crates/axe/build.rs`).
`axe skill install` writes it to `~/.agents/skills/axe` (`--dir` elsewhere),
links `~/.claude/skills/axe` to it when `~/.claude` exists and that path is
free, and stamps the copy (`.axe-skill.json`: the binary's version and a hash
of the files). Re-run it to refresh the skill without upgrading the binary;
`axe skill show` compares the copy with the binary. Any other command
rewrites a stamped, unedited copy at the default path that differs from the
binary, with one line on stderr. A copy that is unstamped or edited since it
was stamped is never replaced automatically: it gets a hint at most once a
day, and `axe skill install --force` replaces it.

`axe upgrade` replaces the running binary with the latest release
(`--version vX.Y.Z` for another), checking the tarball against the release's
sha256, then runs the new binary's `axe skill install`. `axe upgrade --check`
only reports, and says when the running binary is a build of `main` (edge
or source) rather than a release. A platform without a release binary gets the `cargo install
--tag` command (`--cargo` runs it). On a terminal, commands check the latest
release about once a day (cached under the user cache dir, `~/.cache/axe` on
Linux) and print a hint when it is newer; never in an agent session
(`$AXE_TASK` or `$AXE_BOT` set), and a network error only skips the hint.
`skill.rs` and `upgrade.rs` hold the rules. The skill refresh is always on.
Axe (the macOS desktop app on Apple Silicon; full checklist in
[Axe (macOS)](../guides/desktop.md)) ships on the same GitHub
Releases as two apps that install side by side: **Axe** (`Axe.app`, from
`Axe-Desktop-X.Y.Z-arm64.dmg` on a `vX.Y.Z` release) and **Axe Edge**
(`Axe Edge.app`, from `Axe-Edge-<version>-arm64.dmg` on the `edge`
prerelease, the build of `main`). Each keeps its own profiles, settings,
Keychain item, `launchd` agents, local port (`8790`, `8791`) and pairing
scheme (`axe-desktop://`, `axe-desktop-edge://`). Open the `.dmg` and drag
the app into Applications. Builds from v0.17 on are signed and notarized;
macOS blocks the first launch of an earlier one: open System Settings →
Privacy & Security and choose Open Anyway. Each app then checks for updates by
itself, downloads a new build and installs it when you choose Restart to
install (a build before v0.17 offers the new `.dmg` instead): Axe follows releases, Axe Edge builds of `main`; the
app is the channel, there is no channel setting. Axe offers only a release
the active profile's server works with (the `desktop_compat` range of
[`GET /api/version`](../reference/api.md#versions-and-protocol-levels):
the previous minor up to, not including, the next), connects only inside
that range, and otherwise says whether to update Axe or the server
([Desktop updates](../guides/desktop.md#6-updates-and-check-for-updates)).
Axe Edge connects to a release server only when it speaks the same
protocol, and otherwise says to open that server in Axe. Axe was `Axe Desktop.app` before: `Axe.app` takes over its
profiles, settings and keys (delete the old app once Axe runs), and an
`Axe Desktop.app` you keep goes on updating. On its first launch Axe Edge
offers to import the remote profiles of an Axe set to the Edge channel by
an earlier build.
The `axe` that each app bundles (inside `<app>/Contents/Resources/bin/`)
comes first on the `PATH` of every agent run its local node starts. The
`axe` in your shell is Axe's: Axe Edge links it only while Axe is not
installed, and there is no `axe-edge` command. The bundled `axe` (also
when run through the PATH link) updates with its app:
there `axe upgrade` changes nothing and fails with "axe is managed by Axe;
update via Axe → Check for Updates", and the daily hint is off. An
`axe` installed any other way upgrades as above, beside Desktop's.
A release can need more than the binary: see
[Upgrade to v0.18](upgrade-to-v0.18.md) (removed config key and routes),
[Upgrade to v0.17](upgrade-to-v0.17.md) (server and nodes together, back up first),
[Upgrade to v0.16](upgrade-to-v0.16.md) (one-way schema, back up first),
[Upgrade to v0.15](upgrade-to-v0.15.md),
[Upgrade to v0.14](upgrade-to-v0.14.md),
[Upgrade to v0.13](upgrade-to-v0.13.md), and
[Upgrade to v0.12](upgrade-to-v0.12.md) (new keys, back up first).
For an air-gapped shell, switch the release check off with the environment:

```bash
export AXE_UPDATE_CHECK=0
```

### Edge channel

The edge channel follows `main` instead of releases: the `edge` prerelease,
rebuilt from `main`'s newest commit as `main` moves. It has every change soon
after it merges, and every regression too; releases are the tested path. Opt in with
the config file (`$AXE_CONFIG`, default `~/.config/axe/config.toml`;
[Configuration](../reference/config.md)):

```toml
[upgrade]
channel = "edge"   # "stable" (default) | "edge"
```

Then `axe upgrade` installs edge's binary for this platform, checked against
its `.sha256`, and refreshes the skill as for a release; the daily hint
compares edge's commit with this build's, so a newer `main` is announced.
For one run without changing the file, pass the channel:

```bash
axe upgrade --channel edge --check
axe upgrade --channel edge
```

Edge builds name their commit (`axe --version`: `axe 0.17.1
(9f7d44577c6b)`), and `axe upgrade --check` says the build is of `main`. To go
back, remove the setting (or set `channel = "stable"`) and run:

```bash
axe upgrade --channel stable
```

which installs the latest release even when the edge build is newer.
Without `--channel stable`, `axe upgrade` keeps a build that is not older
than the latest release, and says so. `upgrade.rs` holds the rules.

A CLI older than its server's `min_protocol` (the oldest protocol level the
server still serves, `GET /api/version`) gets HTTP 426 for any work, prints
`axe: server needs protocol >= M; run: axe upgrade (this axe speaks N)` and exits 2.

## Node self-upgrade

The node never exits because its server is newer. Below the server's
`min_node_protocol` it pauses: it claims no task and starts no bot run, keeps
every run it has and logs why once a minute; the server tells the owner
once. `[node] auto_upgrade` ([Configuration](../reference/config.md)) lets
it replace itself with the server's build instead:

| `auto_upgrade` | Upgrades when | Use |
|---|---|---|
| `off` (default) | Never: a person runs `axe upgrade` on it | A node that changes only when you change it |
| `breaking` | The server needs a newer protocol level (a 426, or `min_node_protocol` above the node's) | Never stuck, otherwise left alone |
| `match` | The server's build differs from the node's, after every server deploy and after a rollback (it follows the server down) | Node and server always one build: deploying the server is the whole rollout |

The node learns the server's build when it registers (a server restart
drops its control socket, so within seconds) and from `GET /api/version`
every 10 minutes (every minute while paused). An upgrade:

1. **Fetch** the build the server's `build.artifact` names, check it, check
   it runs, and unpack it beside the binary:
   - `v<tag>`: the GitHub release, with `axe upgrade`'s download
     (`$AXE_RELEASE_API` and a proxy apply), checked against its `.sha256`.
   - `sha-<commit>` (a `main` build, Linux x86_64 only): the `axe` binary of
     the image `ghcr.io/popodidi/axe:sha-<commit>`, pulled anonymously from
     the container registry (`$AXE_IMAGE_REGISTRY` replaces
     `https://ghcr.io`; a proxy applies). Every downloaded blob is checked
     against its digest, and the image must be labelled with that commit.
     Only the newest 30 `main` commits are kept.

   The node keeps working meanwhile; a failed fetch (a build pruned or not
   published yet) is retried after a minute,
   then every 10 minutes, and reported (the server alerts the owner) from the
   second failure on. Nothing is ever downloaded from the server.
2. **Pause and drain**: the admission reason is `upgrade: <from> -> <to>`.
   Live task runs carry over the upgrade when the new build adopts them
   (it answers `axe node --handoff-level`; builds from before this do not):
   the drain does not wait for them, only for pre-checks and, as always,
   bot runs (up to a minute) and services. For a build that does not adopt
   them, `upgrade_abort_unprotected = false` waits for every run and `true`
   aborts unprotected task runs at `drain_abort_seconds` (they resume in
   their session on the new build) and waits for protected ones
   (`axe task protect`).
3. **Swap and re-exec**: the new binary must load the node's config
   (`axe config`); then it replaces the old one, which stays beside it as
   `axe.previous`, and the node re-execs in place (same process, so a
   service manager sees no restart, and the task runs are still its
   children). The new process adopts each handed run (`adopted run` in the
   node log): it keeps running, and ends with its own exit (`end_reason`
   `exit`), not interrupted and with its run budget spent once. A run it
   cannot adopt (its process is not the new process's child) is stopped and
   ends as a drain abort: back to pending in its session, budget kept.
4. **Start check**: until the new build has registered with the server, a
   failure puts `axe.previous` back and re-execs it, handing the runs back;
   that node reports the failure (the server alerts the owner) and does not
   try that build again. If no exec works, the handed runs end as a drain
   abort.
5. **Resume** claiming.

Each step is reported to the server (`POST /api/dispatcher/upgrade`;
`GET /api/node` shows the node's build and mode). `axe node --once` and
`axe mono` never upgrade. To stop upgrades, set `auto_upgrade = "off"`
and restart the node; `axe.previous` is the binary to go back to by hand.
