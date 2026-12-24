#!/usr/bin/env python3
"""Check that telemetry/ only grew since a base commit.

Versions of axe that are out keep sending what their event list says, and
every reader must understand all of them. So against BASE:

- every line of telemetry/numbers.lock (each field and name with its number
  and type, for good) is still there;
- every dictionary and sample batch is still there, unchanged.

`crates/axe/tests/telemetry_spec.rs` keeps numbers.lock equal to the .proto
files; this keeps a change from rewriting the lock itself.

Usage: python3 scripts/check_telemetry.py BASE
"""

import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
LOCK = 'telemetry/numbers.lock'
KEPT = ('telemetry/dictionaries', 'telemetry/samples')


def git(root, *args):
    return subprocess.run(('git',) + args, cwd=root, check=True, capture_output=True).stdout


def problems(base, root=ROOT):
    """What the files in `root` lost or changed since the commit `base`."""
    root = Path(root)
    files = git(root, 'ls-tree', '-r', '-z', '--name-only', base, '--', LOCK, *KEPT).decode().split('\0')
    out = []
    for path in filter(None, files):
        old = git(root, 'show', f'{base}:{path}')
        now = root / path
        if not now.is_file():
            out.append(f'{path}: is gone')
        elif path == LOCK:
            gone = set(old.decode().splitlines()) - set(now.read_text().splitlines())
            out += [f'{path}: {line!r} is gone or changed' for line in sorted(gone)]
        elif now.read_bytes() != old:
            out.append(f'{path}: changed')
    return out


def main(argv):
    if len(argv) != 2:
        print(f'usage: {argv[0]} BASE', file=sys.stderr)
        return 2
    bad = problems(argv[1])
    for b in bad:
        print(f'::error::{b}')
    if bad:
        print('A number, dictionary or sample of telemetry/ is never changed or removed: '
              'add a new one (telemetry/README.md, "For maintainers").')
    return 1 if bad else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
