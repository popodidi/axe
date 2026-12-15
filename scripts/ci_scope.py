#!/usr/bin/env python3
"""Decide whether a pull request's CI run needs the web job.

`scope` (ci.yml) writes `ui=true|false` to $GITHUB_OUTPUT (stdout without it).

A pull request sets `ui` when `web/`, the shared UI package (`packages/`), the
root npm workspace (`package.json`, `package-lock.json`) or the
dashboard-serving Rust code changed (`web.rs`, `tests/embed_ui.rs`). Changes to the build or to
CI (`Cargo.toml`, `Cargo.lock`, `build.rs`, `rust-toolchain*`, `.github/`,
`scripts/ci_*`) set it too. Any other event sets it: the release gate
(ci.yml with `full: true`) runs everything without asking.
"""

import os
import subprocess
import sys

UI_RUST = {'crates/axe-server/src/web.rs', 'crates/axe/tests/embed_ui.rs'}
UI_ROOT = {'package.json', 'package-lock.json'}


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


def pull_request_ui():
    # The pull_request checkout is the merge commit; its first parent is the base.
    base = git('rev-parse', 'HEAD^1').strip()
    paths = git('diff', '--name-only', '--no-renames', base, 'HEAD').split()
    print(f'{len(paths)} changed file(s) against {base[:12]}:')
    for path in paths:
        print(f'  {path}')
    return needs_ui(paths)


def scope():
    ui = pull_request_ui() if os.environ.get('GITHUB_EVENT_NAME') == 'pull_request' else True
    line = f'ui={str(ui).lower()}\n'
    print(line, end='')
    if os.environ.get('GITHUB_OUTPUT'):
        with open(os.environ['GITHUB_OUTPUT'], 'a') as out:
            out.write(line)
    return 0


def main(argv):
    if argv[1:] == ['scope']:
        return scope()
    print(f'usage: {argv[0]} scope', file=sys.stderr)
    return 2


if __name__ == '__main__':
    sys.exit(main(sys.argv))
