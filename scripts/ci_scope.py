#!/usr/bin/env python3
"""Decide whether a pull request's CI run needs the web, desktop,
electron-e2e and mobile jobs.

`scope` (ci.yml) writes `ui`, `desktop`, `electron` and `mobile` as `<name>=true|false`
to $GITHUB_OUTPUT (stdout without it).

A pull request sets `ui` when `web/`, the shared UI package (`packages/`), the
root npm workspace (`package.json`, `package-lock.json`) or the
dashboard-serving Rust code changed (`web.rs`, `tests/embed_ui.rs`). It sets
`desktop` when `desktop/`, `packages/`, the public telemetry list
(`telemetry/`: Desktop writes its batches from it), the models Desktop is tested
against (`crates/axe-model/`), the root npm workspace, the API
types Desktop reads (`web/lib/api.ts`, generated from the Rust types) or the
Portal icons its icon test checks (`web/app/icon.svg`, `favicon.ico`,
`apple-icon.png`: desktop/scripts/make_icons.mjs) or the bots' Desktop manual
(`skills/axe/references/desktop.md`: a test checks its commands) changed; a
change to the rest of `web/` or of the Rust code alone leaves it off, and a
change to `desktop/` alone leaves `ui` off. It sets `electron` (Desktop end to
end against a real axe) with `desktop`, and when the Rust code that axe is
built from changed (`crates/`, except the crates' own `tests/`), the Electron
download (`scripts/install_electron.mjs`) or what the phone does over its
connection (`PHONE`: that job also runs its story with that axe). It sets `mobile` when `mobile/`,
`packages/`, those models or the API types (`web/lib/api.ts`) changed. Changes to the build or to CI
(`Cargo.toml`, `Cargo.lock`, `build.rs`, `rust-toolchain*`, `.github/`,
`scripts/ci_*`) set all four, and so does any other event: the release gate
(ci.yml with `full: true`) runs the web and desktop jobs without asking, and
the Electron suite in its own job.
"""

import os
import subprocess
import sys

UI_RUST = {'crates/axe-server/src/web.rs', 'crates/axe/tests/embed_ui.rs'}
UI_ROOT = {'package.json', 'package-lock.json'}
# What the phone does over its connection: a story with the same axe (`npm run e2e` in mobile/).
PHONE = {f'mobile/src/{name}.ts' for name in ('server.e2e', 'session', 'socket', 'writing', 'presses')} | {'mobile/package.json'}
DESKTOP_WEB = {'web/lib/api.ts', 'web/app/icon.svg', 'web/app/favicon.ico', 'web/app/apple-icon.png',
               'skills/axe/references/desktop.md'}


def git(*args):
    return subprocess.run(('git',) + args, check=True, capture_output=True, text=True).stdout


def runs_everything(path):
    name = path.rsplit('/', 1)[-1]
    return (name in ('Cargo.toml', 'Cargo.lock', 'build.rs') or name.startswith('rust-toolchain')
            or path.startswith('.github/') or path.startswith('scripts/ci_'))


def needs_ui(paths):
    """Whether a pull request changing `paths` needs the web job."""
    return any(runs_everything(p) or p.startswith(('web/', 'packages/')) or p in UI_RUST or p in UI_ROOT
               for p in paths)


def needs_desktop(paths):
    """Whether a pull request changing `paths` needs the desktop job."""
    return any(runs_everything(p) or p.startswith(('desktop/', 'packages/', 'telemetry/', 'crates/axe-model/')) or p in UI_ROOT
               or p in DESKTOP_WEB for p in paths)


def needs_electron(paths):
    """Whether a pull request changing `paths` needs the electron-e2e job."""
    return needs_desktop(paths) or any(
        p == 'scripts/install_electron.mjs' or p in PHONE or p.startswith('crates/') and p.split('/')[2:3] != ['tests']
        for p in paths)


def needs_mobile(paths):
    """Whether a pull request changing `paths` needs the mobile jobs."""
    return any(runs_everything(p) or p.startswith(('mobile/', 'packages/', 'crates/axe-model/')) or p == 'web/lib/api.ts'
               for p in paths)


def changed_paths():
    # The pull_request checkout is the merge commit; its first parent is the base.
    base = git('rev-parse', 'HEAD^1').strip()
    paths = git('diff', '--name-only', '--no-renames', base, 'HEAD').split()
    print(f'{len(paths)} changed file(s) against {base[:12]}:')
    for path in paths:
        print(f'  {path}')
    return paths


def scope():
    if os.environ.get('GITHUB_EVENT_NAME') == 'pull_request':
        paths = changed_paths()
        needs = {'ui': needs_ui(paths), 'desktop': needs_desktop(paths), 'electron': needs_electron(paths),
                 'mobile': needs_mobile(paths)}
    else:
        needs = dict.fromkeys(('ui', 'desktop', 'electron', 'mobile'), True)
    lines = ''.join(f'{name}={str(on).lower()}\n' for name, on in needs.items())
    print(lines, end='')
    if os.environ.get('GITHUB_OUTPUT'):
        with open(os.environ['GITHUB_OUTPUT'], 'a') as out:
            out.write(lines)
    return 0


def main(argv):
    if argv[1:] == ['scope']:
        return scope()
    print(f'usage: {argv[0]} scope', file=sys.stderr)
    return 2


if __name__ == '__main__':
    sys.exit(main(sys.argv))
