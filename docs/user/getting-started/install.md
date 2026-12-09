---
title: "Install"
description: "Install axe, verify a release, and keep the binary and its agent skill current."
---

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
workspace's lower layers: `axe-core` (primitives, storage, actions),
`axe-telegram` (the gateway), `axe-node` (the node) and `axe-server` (the
HTTP server); `axe-os` itself is the CLI. `axe server` serves the dashboard
built from `web/` at `/` when `web/out` exists at build time (build `web/`
first, see [web/README.md](../../../web/README.md); without it `/` says the
portal is not built), each view at its own path
(`/tasks`, `/tasks/12`, `/bots/<name>`, `/goals/<name>`, `/stats/cost`; an
older `/?view=...`, `/?task=12` or `/?bot=<name>` link moves to its path, and
a view's URL keeps only its own query parameters). Stats has four tabs,
Delivery, Cost, Attention and Node, each at its own path (`/stats`,
`/stats/cost`, `/stats/attention`, `/stats/node`); the former `/cost`,
`/attention` and `/node` views' links open their tab. On a phone the views
are one menu under a button naming the current view. The Cargo feature `ts`
(`crates/axe/Cargo.toml`) generates the dashboard's TypeScript API types.

Releases (`.github/workflows/release.yml`) publish a server image, Linux
x86_64 and macOS arm64 binary tarballs and the `skills/axe` tarball from a
`vX.Y.Z` tag, with sha256 sums; verify with `gh release download <tag> -R popodidi/axe && sha256sum -c
SHA256SUMS`, or without a GitHub login `curl -LO
https://github.com/popodidi/axe/releases/download/<tag>/<asset>`. Other
platforms install from source with `--tag <tag>`.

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
only reports. A platform without a release binary gets the `cargo install
--tag` command (`--cargo` runs it). On a terminal, commands check the latest
release about once a day (cached under the user cache dir, `~/.cache/axe` on
Linux) and print a hint when it is newer; never in an agent session
(`$AXE_TASK` or `$AXE_BOT` set), and a network error only skips the hint.
`skill.rs` and `upgrade.rs` hold the rules. The skill refresh is always on.
For an air-gapped shell, switch the release check off with the environment:

```bash
export AXE_UPDATE_CHECK=0
```
