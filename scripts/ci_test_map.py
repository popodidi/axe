#!/usr/bin/env python3
"""Trial: could a pull request run fewer Rust test programs, picked by the
source files each one really runs? Log only: nothing is skipped.

  record MAP  run every integration test program (tests/*.rs) with coverage
              and write which source files each one ran, the `axe` servers,
              nodes and CLIs it started included, to MAP. The nightly
              release-gate.yml run does this.
  log MAP     on a pull request: print which of the programs ci_rust.py
              selected the map would have left out, and their seconds. Always
              exits 0; ci.yml runs it in a job nothing waits for.

A changed source file keeps the selected programs that ran it, and every one
the map cannot speak for: the unit and doc tests, programs that read sources
as text, that failed while recording or that are newer than the map. Any other path (test code, embedded
files, sources without a function that coverage can count, the build) keeps
all that ci_rust.py selects for it, and so does a missing or old map.

Coverage counts in files that the processes map into memory (LLVM's
continuous mode), so a server the test kills has still recorded what it ran.
"""

import json
import os
import subprocess
import sys
import tempfile
import time
import traceback
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

import ci_rust
from ci_scope import changed_paths

ROOT = ci_rust.ROOT
VERSION = 1
# One missed night is fine, two are not.
MAX_AGE_HOURS = 50
# These read files of the crates as text, which is not running them.
SOURCE_READERS = frozenset({'test:crates', 'test:layering', 'test:service_ops', 'test:telemetry_spec'})
# Cuts off a program that hangs; the slowest takes about 4 minutes without coverage.
PROGRAM_TIMEOUT = 900
# Only the workspace's own crates are instrumented, so the cached dependencies
# are used as they are. No debug info: coverage does not need it.
WRAPPER = '''#!/bin/sh
exec "$@" -C instrument-coverage -C llvm-args=-runtime-counter-relocation -C debuginfo=0
'''


def llvm_tool(name):
    libdir = subprocess.run(['rustc', '--print', 'target-libdir'], check=True, capture_output=True, text=True).stdout
    return str(Path(libdir.strip()).parent / 'bin' / name)


def executables(messages):
    """The `axe` binary, and each test program's with its package's folder,
    from cargo's JSON messages."""
    axe, tests = None, {}
    for line in messages.splitlines():
        m = json.loads(line) if line.startswith('{') else {}
        if m.get('reason') != 'compiler-artifact' or not m.get('executable'):
            continue
        if m['target']['kind'] == ['test']:
            tests[f'test:{m["target"]["name"]}'] = (m['executable'], os.path.dirname(m['manifest_path']))
        elif m['target']['kind'] == ['bin'] and m['target']['name'] == 'axe':
            axe = m['executable']
    return axe, tests


def covered(export, root):
    """The repository's source files in an llvm-cov summary: whether any
    function of each ran."""
    out = {}
    for f in export['data'][0]['files']:
        path = os.path.normpath(f['filename'])
        if path.startswith(f'{root}/'):
            out[path[len(f'{root}/'):]] = f['summary']['functions']['covered'] > 0
    return out


def files_run(profiles, binaries, own, root=ROOT):
    """The crates' sources and whether the program ran each. `own` is its test
    file: a program that did not run even that was read wrong."""
    data = f'{profiles}.profdata'
    raw = sorted(str(p) for p in Path(profiles).iterdir())
    if not raw:
        raise ValueError('it left no profile')
    subprocess.run([llvm_tool('llvm-profdata'), 'merge', '--sparse', '-o', data, *raw], check=True)
    out = subprocess.run([llvm_tool('llvm-cov'), 'export', '--summary-only', f'--instr-profile={data}', binaries[0],
                          *(a for b in binaries[1:] for a in ('--object', b))],
                         check=True, stdout=subprocess.PIPE, text=True).stdout
    files = covered(json.loads(out), root)
    if not files.get(own):
        raise ValueError(f'it did not run {own}')
    return {f: ran for f, ran in files.items() if '/tests/' not in f}


def compact(ran, commit, now):
    """The map of `ran` ({program: {file: ran or not}})."""
    programs = sorted(ran)
    files = sorted({f for r in ran.values() for f in r})
    return {'version': VERSION, 'commit': commit, 'recorded_at': int(now), 'programs': programs,
            'files': {f: [i for i, p in enumerate(programs) if ran[p].get(f)] for f in files}}


def record(path, only=()):
    ws = ci_rust.Workspace.load()
    with tempfile.TemporaryDirectory(prefix='test-map-') as tmp:
        wrapper = Path(tmp) / 'rustc-coverage'
        wrapper.write_text(WRAPPER)
        wrapper.chmod(0o755)
        # Build scripts and compiler probes run instrumented too.
        env = {**os.environ, 'RUSTC_WORKSPACE_WRAPPER': str(wrapper), 'LLVM_PROFILE_FILE': '/dev/null'}
        names = sorted(p for p in ws.programs() if p.startswith('test:') and (not only or p in only))
        flags = [a for p in names for a in ('--test', p.removeprefix('test:'))]
        built = subprocess.run(['cargo', 'test', '--locked', '--workspace', '--no-run',
                                '--message-format=json-render-diagnostics', *flags],
                               cwd=ROOT, env=env, check=True, stdout=subprocess.PIPE, text=True).stdout
        axe, tests = executables(built)
        own = {program: path for path, program in ws.files.items()}
        runs = {}

        def run(p):
            profiles = Path(tmp) / p.removeprefix('test:')
            profiles.mkdir()
            # A tenth of the random sequences, as pull requests run.
            cases = ci_rust.mbt_cases(p, ws)
            # DO_NOT_TRACK: cargo's own [env] (.cargo/config.toml) is not read here.
            mine = {**env, 'DO_NOT_TRACK': '1', 'LLVM_PROFILE_FILE': f'{profiles}/%m%c.profraw',
                    **({'AXE_MBT_CASES': str(cases)} if cases else {})}
            # The binary itself, in its package's folder as cargo does: `cargo
            # test` of one program can link another binary than of them all.
            binary, folder = tests[p]
            start = time.monotonic()
            with open(f'{profiles}.log', 'w+') as out:
                try:
                    code = subprocess.run([binary], cwd=folder, env={**mine, 'CARGO_MANIFEST_DIR': folder},
                                          stdout=out, stderr=out, timeout=PROGRAM_TIMEOUT).returncode
                except subprocess.TimeoutExpired:
                    code = 'timeout'
                out.seek(0)
                said = out.read()
            return p, profiles, code, time.monotonic() - start, said

        # Side by side only where the tests, which start servers and nodes of
        # their own, have the cores: a hosted runner takes them one by one.
        jobs = int(os.environ.get('TEST_MAP_JOBS') or 0) or max(1, (os.cpu_count() or 1) // 4)
        with ThreadPoolExecutor(jobs) as pool:
            slowest_first = sorted(names, key=lambda p: (-ci_rust.seconds(p, False), p))
            for done in as_completed([pool.submit(run, p) for p in slowest_first]):
                p, profiles, code, took, said = done.result()
                print(f'{p}: exit {code}, {took:.0f} s', flush=True)
                if code == 0:
                    runs[p] = profiles
                else:
                    print(said)
                    print(f'::warning::{p} did not pass with coverage; the map leaves it out', flush=True)

        def read(p):
            try:
                return p, files_run(runs[p], [tests[p][0], axe], own[p])
            except Exception as e:
                print(f'::warning::{p}: no coverage read ({e}); the map leaves it out')
                return p, None

        with ThreadPoolExecutor(os.cpu_count()) as pool:
            ran = {p: files for p, files in pool.map(read, runs) if files}
    commit = subprocess.run(['git', 'rev-parse', 'HEAD'], cwd=ROOT, check=True, capture_output=True, text=True).stdout
    got = compact(ran, commit.strip(), time.time())
    Path(path).write_text(json.dumps(got, separators=(',', ':')))
    print(f'{path}: {len(got["programs"])} of {len(names)} programs, {len(got["files"])} files')
    return 0 if ran else 1


def usable(path, now):
    """The map at `path`, or None and why not."""
    if not Path(path).is_file():
        return None, 'no map'
    got = json.loads(Path(path).read_text())
    if got.get('version') != VERSION:
        return None, f'map version {got.get("version")}'
    age = (now - got['recorded_at']) / 3600
    if age > MAX_AGE_HOURS:
        return None, f'the map is {age:.0f} hours old'
    return got, f'map of {got["commit"][:12]}, {age:.0f} hours old'


def pick(ws, paths, the_map):
    """What ci_rust.py selects for `paths`, and the part the map keeps."""
    selected, kept = set(), set()
    known = set(the_map['programs']) - SOURCE_READERS
    for path in paths:
        needs = ci_rust.select_path(ws, path)
        if needs is None:
            return ws.everything(), ws.everything()
        selected |= needs
        ran = the_map['files'].get(path)
        if ran is not None:
            needs = needs - (known - {the_map['programs'][i] for i in ran})
        kept |= needs
    return selected, kept


def log(path, now=None, load=ci_rust.Workspace.load, changed=changed_paths):
    ws, paths = load(), changed()
    the_map, why = usable(path, now or time.time())
    selected, kept = pick(ws, paths, the_map or {'programs': [], 'files': {}})
    tests = lambda needs: {n for n in needs if not n.startswith('check:')}
    total = lambda programs: round(sum(ci_rust.seconds(p, False) for p in programs))
    selected, skipped = tests(selected), sorted(tests(selected) - tests(kept))
    print(f'{why}. Trial, nothing is skipped: the map would leave out {len(skipped)} of {len(selected)} '
          f'test programs, {total(skipped)} of {total(selected)} s.')
    print('test-map-trial ' + json.dumps({
        'map': the_map and the_map['commit'], 'why': why, 'selected': len(selected),
        'selected_seconds': total(selected), 'skipped_seconds': total(skipped), 'skipped': skipped}))


def main(argv):
    if argv[1:2] == ['record'] and len(argv) > 2:
        return record(argv[2], argv[3:])
    if argv[1:2] == ['log'] and len(argv) == 3:
        try:
            log(argv[2])
        except Exception:
            traceback.print_exc()
            print('The trial could not be logged.')
        return 0
    print(f'usage: {argv[0]} record MAP [PROGRAM...] | log MAP', file=sys.stderr)
    return 2


if __name__ == '__main__':
    sys.exit(main(sys.argv))
