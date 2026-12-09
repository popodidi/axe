# Changelog

User-facing changes per release, newest first. Each `## vX.Y.Z` section is
written in the release's version-bump pull request and opens that release's
GitHub release notes as "What's new" (`scripts/release_notes.py`).

## v0.9.0

- New `axe mono`: the server and a node in one process with built-in defaults and no config file; no sign-in on a loopback address.
- Get started from the portal: a start panel and `axe setup` show what is ready and what each next step unlocks.
- Manage runtimes from the portal: add, log in to, re-login and remove every harness (Claude Code, Codex, Antigravity, OpenCode, Pi).
- Create bots and pair their Telegram chat from the portal; archive bots you no longer use (hidden from lists by default).
- Telegram channels now live in the database, managed through the API, the portal and `axe bot channel telegram`; an existing `[telegram]` config is imported once at startup.
- Migration: the database moves to schema v31; the server upgrades it in place on first open. Back up the database before upgrading.
- The macOS arm64 binary now serves the web portal, like the Linux image.
- Portal and bot fixes: one Stats view with tabs and a phone views menu, owner messages reach a bot while it is still working, and stale portal tabs reload.
