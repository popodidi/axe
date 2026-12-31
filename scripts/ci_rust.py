#!/usr/bin/env python3
"""Select, split and run the Rust tests of a CI run (ci.yml).

  plan       which test programs and checks this run needs, split over up to
             SHARDS parallel jobs. Writes `shards` (JSON for a job matrix) and
             `fmt`, `clippy`, `bindings`, `tunnel`, `install`, `checks`
             (true|false) to $GITHUB_OUTPUT (stdout without it).
  run        run the programs in $PROGRAMS (one shard of the plan).
  summary    the result of the whole Rust part from $NEEDS (`toJSON(needs)`).
  programs   list every test program with its shard, for a look by hand.

Only a pull request is selective. Any other event, the release gate
(ci.yml with `full: true`) among them, runs every program with every random
sequence, the random model tests (`*_mbt` and UNIT_MBT) with the seed in
$MBT_SEED when it is set.

A test program is `test:<name>` (a file in a crate's tests/), `unit:<package>`
(the tests in src/) or `doc:<package>`. A changed path selects:

- in a crate: that package and every package that depends on it; under its
  tests/, a test file selects itself and anything else (common/, fixtures/)
  the package's own programs. `telemetry/` is a crate too: all of it is built
  in or read by its tests;
- outside the crates: the programs READERS names, or nothing for NO_READER;
- everything, when it configures the build or CI, or is not known here. An
  error in the selection also runs everything.

uncovered_reads() finds the repository files tests read, so a test that
starts to read one READERS does not map to it fails test_ci_rust.py.
"""

import json
import os
import re
import subprocess
import sys
import tempfile
import traceback
from pathlib import Path

from ci_scope import changed_paths

ROOT = Path(__file__).resolve().parent.parent
SHARDS = 3
# A job spends 2-3 minutes on setup and compiling, so a further shard has to
# take over more than this many seconds of tests.
MIN_SHARD_SECONDS = 90
# Pull requests run this share of a random model test's sequences.
MBT_SHARE = 10
# Random model tests inside a crate's unit tests, to drive its private code.
UNIT_MBT = {'unit:axe-server': 'crates/axe-server/src/server/node_link/holder_link_mbt.rs'}
# What `plan` hands to `run` when it cannot even list the programs.
EVERYTHING = 'everything'

# Seconds on a GitHub-hosted runner (the mean of two runs, December 2026), for
# the balance only: a program missing here counts as DEFAULT_SECONDS. Update
# one when its `finished in` in the job log is far off.
DEFAULT_SECONDS = 1
SECONDS = {
    'test:telegram': 218, 'test:bot_contexts_mbt': 75, 'test:forms': 65,
    'unit:axe-node': 35, 'test:multi_node': 34, 'test:runtime_pick': 30, 'test:iam_mbt': 29,
    'test:push_services': 28, 'test:placement_mbt': 27, 'test:channels': 27, 'test:push_dispatch': 26,
    'test:runtimes_web': 26, 'test:admission_dispatch': 20, 'test:services': 20,
    'unit:axe-core': 20, 'unit:axe-server': 150, 'test:services_routines_mbt': 17, 'test:task_lifecycle_mbt': 17, 'test:self_upgrade_mbt': 3,
    'test:node_upgrade': 16, 'test:services_tunnels_multi_node': 16, 'test:stt': 16, 'test:bots': 15,
    'test:dispatch': 15, 'test:metrics': 15, 'test:node_isolation': 15, 'test:runtimes': 14,
    'test:tunnel_mbt': 14, 'test:abort': 11, 'test:drain': 11, 'test:ingress': 11, 'test:run_roots': 8,
    'test:tunnel_e2e': 8, 'test:chats': 7, 'test:tuple_selection_mbt': 7, 'test:agent_pin': 6,
    'test:blobs': 6, 'test:pool': 6, 'test:tunnel_transport': 6, 'test:task_fields': 5,
    'test:bot_backup': 4, 'test:cli_retry': 4, 'test:housekeeping': 3, 'test:remote': 3,
    'test:tunnels': 3, 'test:read_budget': 3, 'test:workspace': 3, 'test:routine_profile': 3,
}

# Files outside crates/ that Rust reads, by path prefix, to the programs that
# read them. `package:` stands for the package with all that depends on it
# (the file is built into it), `check:` for a step of the rust-checks job. The
# first match counts.
READERS = (
    ('README.md', ('test:doc_commands',)),
    ('docs/user/reference/api.md', ('test:doc_commands', 'test:service_ops')),
    ('docs/user/', ('test:doc_commands',)),
    # Compared with the public event list (telemetry/).
    ('desktop/src/shared/telemetry-events.json', ('test:telemetry_spec',)),
    # Messages both the server and Desktop read for find in a chat.
    ('desktop/src/renderer/find/shown-text.json', ('unit:axe-core',)),
    ('bundles/', ('test:bots',)),
    # Built into the `axe` binary too (crates/axe/build.rs); these are the
    # programs that look at the content.
    ('skills/axe/', ('test:prompt_profiles', 'test:self_update', 'unit:axe-node', 'unit:axe-os')),
    ('packages/sealed-form/', ('package:axe-server',)),
    ('packages/client-core/src/widget-rules.json', ('unit:axe-os',)),
    ('packages/client-core/src/glance-rules.json', ('unit:axe-os',)),
    ('web/lib/api.ts', ('check:bindings',)),
    ('scripts/owner_key.py', ('test:iam',)),
    ('scripts/cargo_shared.sh', ('test:fixture_lifecycle', 'check:install')),
    ('scripts/test_cargo_shared.sh', ('test:fixture_lifecycle',)),
    ('scripts/test_install.sh', ('check:install',)),
    ('install.sh', ('check:install',)),
)

# Known paths no Rust test reads. A new top-level file or script is not known,
# so it runs everything until it is listed here or in READERS.
NO_READER = (
    'web/', 'desktop/', 'mobile/', 'packages/', 'docs/', 'tools/',
    'AGENTS.md', 'CHANGELOG.md', 'CONTRIBUTING.md', 'SECURITY.md', 'LICENSE-APACHE', 'LICENSE-MIT',
    'Dockerfile', '.dockerignore', '.gitignore', 'package.json', 'package-lock.json',
    'scripts/check_doc_links.py', 'scripts/check_telemetry.py', 'scripts/test_check_telemetry.py',
    'scripts/compat_minors.py', 'scripts/compat_n1.sh', 'scripts/github_release.py',
    'scripts/install_electron.mjs', 'scripts/perf_gate.py', 'scripts/release_branch.py',
    'scripts/release_gate_evidence.py', 'scripts/release_image.py', 'scripts/release_notes.py',
    'scripts/smoke_image.sh', 'scripts/start_s3.sh', 'scripts/test_compat_minors.py', 'scripts/test_perf_gate.py', 'scripts/test_release_branch.py',
    'scripts/test_release_gate_evidence.py', 'scripts/test_release_image.py',
)

# Build output (git-ignored): only the release gate builds it, for a run of
# everything.
GENERATED = ('web/out',)

# Where the workspace's crates are.
CRATES = ('crates/', 'telemetry/')

CHECKS = ('fmt', 'clippy', 'bindings', 'tunnel', 'install')


class Workspace:
    """The workspace's packages: folder, dependents and test programs."""

    def __init__(self, metadata, root):
        root = Path(root)
        self.root = root
        self.dirs, self.programs_of, self.files, deps = {}, {}, {}, {}
        for p in metadata['packages']:
            name = p['name']
            self.dirs[Path(p['manifest_path']).parent.relative_to(root).as_posix()] = name
            deps[name] = {d['name'] for d in p['dependencies'] if d.get('path')}
            programs = self.programs_of[name] = set()
            for t in p['targets']:
                kinds = set(t['kind'])
                if kinds == {'custom-build'}:
                    continue
                if kinds == {'test'}:
                    programs.add(f'test:{t["name"]}')
                    self.files[Path(t['src_path']).relative_to(root).as_posix()] = f'test:{t["name"]}'
                elif kinds <= {'lib', 'bin'}:
                    programs.add(f'unit:{name}')
                    if t['doctest']:
                        programs.add(f'doc:{name}')
                else:
                    # `cargo test` would build or run it; `run` does not know how.
                    raise ValueError(f'{name}: target {t["name"]!r} of kind {t["kind"]} is not handled')
        self.dependents = {n: {n} for n in deps}
        for _ in deps:
            for name, on in deps.items():
                for d in on:
                    self.dependents[d] |= self.dependents[name]

    @classmethod
    def load(cls, root=ROOT):
        out = subprocess.run(['cargo', 'metadata', '--no-deps', '--offline', '--format-version', '1'],
                             cwd=root, check=True, capture_output=True, text=True).stdout
        return cls(json.loads(out), root)

    def programs(self):
        return set().union(*self.programs_of.values())

    def package(self, name):
        """What a change to the sources of package `name` needs."""
        return (set().union(*(self.programs_of[n] for n in self.dependents[name]))
                | {f'check:{c}' for c in CHECKS})

    def everything(self):
        return self.programs() | {f'check:{c}' for c in CHECKS}


def configures_build(path):
    name = path.rsplit('/', 1)[-1]
    return (name in ('Cargo.toml', 'Cargo.lock', 'build.rs', 'clippy.toml', '.clippy.toml',
                     'rustfmt.toml', '.rustfmt.toml')
            or name.startswith('rust-toolchain')
            or path.startswith(('.github/', '.cargo/', 'scripts/ci_', 'scripts/test_ci_')))


def matches(path, prefix):
    return path.startswith(prefix) if prefix.endswith('/') else path == prefix


def select_path(ws, path):
    """The programs and checks a change of `path` needs; None: everything."""
    if configures_build(path):
        return None
    if path == 'telemetry/README.md':
        return set()
    if path.startswith(CRATES):
        folder = '/'.join(path.split('/')[:1 if path.startswith('telemetry/') else 2])
        package, rest = ws.dirs.get(folder), path.removeprefix(folder).lstrip('/')
        if package is None or not rest:
            return None
        if not rest.startswith('tests/'):
            return ws.package(package)
        if path in ws.files:
            programs = {ws.files[path]}
        else:
            programs = set(ws.programs_of[package])
        needs = programs | {'check:fmt', 'check:clippy'}
        if 'test:tunnel_e2e' in programs:
            needs.add('check:tunnel')
        if 'test:ts_bindings' in programs:
            needs.add('check:bindings')
        return needs
    for prefix, readers in READERS:
        if matches(path, prefix):
            needs = set()
            for r in readers:
                needs |= ws.package(r.removeprefix('package:')) if r.startswith('package:') else {r}
            return needs
    if any(matches(path, p) for p in NO_READER):
        return set()
    return None


def select(ws, paths):
    needs = set()
    for path in paths:
        got = select_path(ws, path)
        if got is None:
            print(f'{path}: runs everything')
            return ws.everything()
        needs |= got
    return needs


def seconds(program, full):
    s = SECONDS.get(program, DEFAULT_SECONDS)
    return s if full or not (program.endswith('_mbt') or program in UNIT_MBT) else s / MBT_SHARE


def split(programs, full, shards=SHARDS):
    """`programs` in at most `shards` lists of about equal time, each program
    in exactly one. The unit and doc tests stay together: Cargo resolves the
    features of one build for all of them."""
    blocks = [[p] for p in sorted(programs) if p.startswith('test:')]
    rest = [p for p in sorted(programs) if not p.startswith('test:')]
    if rest:
        blocks.append(rest)
    weigh = lambda block: sum(seconds(p, full) for p in block)
    total = weigh(programs)
    count = max(1, min(shards, len(blocks), int(total // MIN_SHARD_SECONDS) + 1))
    out = [[] for _ in range(count)]
    for block in sorted(blocks, key=lambda b: (-weigh(b), b)):
        min(out, key=weigh).extend(block)
    return [sorted(s) for s in out if s]


def plan(event, load=Workspace.load, changed=changed_paths):
    """The outputs of `plan` for `event`, as a dict."""
    full = event != 'pull_request'
    try:
        ws = load()
        try:
            needs = ws.everything() if full else select(ws, changed())
        except Exception:
            traceback.print_exc()
            print('::warning::The selection of Rust tests failed; running all of them.')
            needs = ws.everything()
        shards = split({n for n in needs if not n.startswith('check:')}, full)
        checks = {c: f'check:{c}' in needs for c in CHECKS}
    except Exception:
        traceback.print_exc()
        print('::warning::The Rust test programs could not be listed; running `cargo test` in one job.')
        shards, checks = [[EVERYTHING]], dict.fromkeys(CHECKS, True)
    for i, s in enumerate(shards, 1):
        print(f'shard {i}: {len(s)} programs, about {round(sum(seconds(p, full) for p in s))} s: {" ".join(s)}')
    matrix = [{'shard': i, 'programs': ' '.join(s)} for i, s in enumerate(shards, 1)]
    return {'shards': json.dumps(matrix), **{c: str(on).lower() for c, on in checks.items()},
            'checks': str(any(checks.values())).lower()}


CASES = re.compile(r'"AXE_MBT_CASES"\)\s*\.ok\(\)\s*\.and_then\(\|v\| v\.parse\(\)\.ok\(\)\)\s*\.unwrap_or\((\d+)\)')


def mbt_cases(program, ws):
    """A pull request's AXE_MBT_CASES for `program`: a share of its own
    default. None (the variable stays unset, so the full count) when it is no
    random model test or does not read the variable in the usual form."""
    files = {name: path for path, name in ws.files.items() if name.endswith('_mbt')} | UNIT_MBT
    if program not in files:
        return None
    m = CASES.search((ws.root / files[program]).read_text())
    return max(1, int(m[1]) // MBT_SHARE) if m else None


def commands(programs, full, ws):
    """`(environment, cargo arguments)` of each command that runs `programs`."""
    if programs == [EVERYTHING]:
        return [({}, ['--workspace'])]
    out = []
    known = ws.programs()
    unknown = [p for p in programs if p not in known]
    if unknown:
        raise ValueError(f'not test programs of this workspace: {unknown}')
    for kind, flags in (('unit', ['--lib', '--bins']), ('doc', ['--doc'])):
        packages = sorted(p.partition(':')[2] for p in programs if p.startswith(kind + ':'))
        if packages:
            every = {f'{kind}:{p}' for p in packages} == {p for p in known if p.startswith(kind + ':')}
            # One count for all of them: only axe-server's have random
            # sequences, and its suites share it.
            cases = [c for p in programs if p in UNIT_MBT and kind == 'unit' and (c := mbt_cases(p, ws))]
            env = {'AXE_MBT_CASES': str(cases[0])} if cases and not full else {}
            out.append((env, (['--workspace'] if every else [a for p in packages for a in ('-p', p)]) + flags))
    by_cases = {}
    for p in programs:
        if p.startswith('test:'):
            by_cases.setdefault(None if full else mbt_cases(p, ws), []).append(p.removeprefix('test:'))
    # Always the whole workspace, so the dependencies' features (and with them
    # the cached builds) do not change with the selection.
    for cases, names in sorted(by_cases.items(), key=lambda kv: (kv[0] is not None, kv[0] or 0)):
        env = {} if cases is None else {'AXE_MBT_CASES': str(cases)}
        out.append((env, ['--workspace'] + [a for n in sorted(names) for a in ('--test', n)]))
    return out


def run(programs, full):
    if not programs:
        print('no programs given', file=sys.stderr)
        return 2
    failed = []
    # Not AXE_MBT_SEED: node_isolation runs its fixed seed here.
    seed = os.environ.get('MBT_SEED')
    base = {'PROPTEST_RNG_SEED': seed} if seed else {}
    # What the random model tests reached goes on the run's summary page.
    summary = os.environ.get('GITHUB_STEP_SUMMARY')
    reports = Path(tempfile.mkdtemp(prefix='mbt-report-')) if summary else None
    if reports:
        base['AXE_MBT_REPORT'] = str(reports)
    for env, args in commands(programs, full, None if programs == [EVERYTHING] else Workspace.load()):
        env = {**base, **env}
        argv = ['cargo', 'test', '--locked', '--no-fail-fast'] + args
        line = ' '.join([f'{k}={v}' for k, v in env.items()] + argv)
        print(f'+ {line}', flush=True)
        if subprocess.run(argv, cwd=ROOT, env={**os.environ, **env}).returncode:
            failed.append(line)
    if reports:
        with open(summary, 'a') as out:
            out.writelines(f'{p.read_text()}\n' for p in sorted(reports.glob('*.md')))
    for line in failed:
        print(f'::error::failed: {line}')
    return 1 if failed else 0


def problems(needs):
    """Why the Rust part did not pass (empty: it passed). A job the plan left
    out must be skipped, and a job it asked for must have succeeded."""
    scope = needs['rust-scope']
    if scope['result'] != 'success':
        return [f'rust-scope: {scope["result"]}']
    out = scope['outputs']
    wanted = {'rust-tests': out.get('shards') != '[]', 'rust-checks': out.get('checks') != 'false'}
    return [f'{job}: {needs[job]["result"]}' for job, on in wanted.items()
            if needs[job]['result'] != ('success' if on else 'skipped')]


def summary():
    needs = json.loads(os.environ['NEEDS'])
    for job, got in needs.items():
        print(f'{job}: {got["result"]}')
    bad = problems(needs)
    for b in bad:
        print(f'::error::{b}')
    return 1 if bad else 0


LITERAL = re.compile(r'"((?:[^"\\\n]|\\.)*)"')
# The two ways up to the repository root without a `../..` literal.
CLIMBS = re.compile(r'CARGO_MANIFEST_DIR"\)\)?(?:\s*\.unwrap\(\))?'
                    r'(?:(?:\s*\.parent\(\)\s*\.unwrap\(\)){2}|(?:\s*\.join\("\.\."\)){2})')


def repo_reads(source, text, root, top):
    """The repository paths outside crates/ that the Rust file `source`
    refers to: `../..` literals, and once it names the repository root, every
    literal that is a path from there."""
    here, crate = Path(source).parent, Path(*Path(source).parts[:2])
    literals = LITERAL.findall(text)
    reads, at_root = set(), bool(CLIMBS.search(text))
    for lit in literals:
        if '..' not in lit.split('/'):
            continue
        for base in (here, crate):
            path = os.path.normpath(f'{base.as_posix()}/{lit}')
            if path == '.':
                at_root = True
            elif path.split('/')[0] in top:
                reads.add(path)
    if at_root:
        # A bare word ("tools") is a path only where it is joined to one.
        reads |= {lit.rstrip('/') for lit in literals
                  if lit.split('/')[0] in top and (Path(root) / lit).exists()
                  and ('/' in lit or f'join("{lit}")' in text)}
    return {r for r in reads if r != 'crates' and not r.startswith('crates/')}


def uncovered_reads(ws, root=ROOT):
    """`file reads path` for each read that a change of the path would not
    bring to the programs built from the file."""
    root = Path(root)
    top = {p.split('/')[0] for p in subprocess.run(
        ['git', 'ls-files'], cwd=root, check=True, capture_output=True, text=True).stdout.splitlines()}
    out = []
    for file in sorted(root.glob('crates/**/*.rs')):
        source = file.relative_to(root).as_posix()
        package = ws.dirs.get('/'.join(source.split('/')[:2]))
        if package is None:
            continue
        if source in ws.files:
            readers = {ws.files[source]}
        elif source.split('/')[2] == 'tests':
            readers = {p for p in ws.programs_of[package] if p.startswith('test:')}
        else:
            readers = {f'unit:{package}'}
        if readers == {'test:ts_bindings'}:
            # Empty without the `ts` feature: its own step runs it.
            readers = {'check:bindings'}
        for path in sorted(repo_reads(source, file.read_text(), root, top)):
            if path in GENERATED or path.startswith(tuple(g + '/' for g in GENERATED)):
                continue
            sample = f'{path}/x' if (root / path).is_dir() else path
            got = select_path(ws, sample)
            if got is not None and not readers <= got:
                out.append(f'{source} reads {path}')
    return out


def main(argv):
    event = os.environ.get('GITHUB_EVENT_NAME', '')
    if os.environ.get('FULL') == 'true':
        event = 'full'
    if argv[1:] == ['plan']:
        lines = ''.join(f'{k}={v}\n' for k, v in plan(event).items())
        if os.environ.get('GITHUB_OUTPUT'):
            with open(os.environ['GITHUB_OUTPUT'], 'a') as out:
                out.write(lines)
        else:
            print(lines, end='')
        return 0
    if argv[1:] == ['run']:
        return run(os.environ.get('PROGRAMS', '').split(), event != 'pull_request')
    if argv[1:] == ['summary']:
        return summary()
    if argv[1:] == ['programs']:
        for i, s in enumerate(split(Workspace.load().programs(), event != 'pull_request'), 1):
            for p in s:
                print(i, p)
        return 0
    print(f'usage: {argv[0]} plan|run|summary|programs', file=sys.stderr)
    return 2


if __name__ == '__main__':
    sys.exit(main(sys.argv))
