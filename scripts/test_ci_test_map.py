#!/usr/bin/env python3
"""Unit tests for scripts/ci_test_map.py: what the trial would leave out, that
it keeps everything it cannot speak for, and that it can never fail a run."""

import contextlib
import io
import json
import re
import tempfile
import unittest
from pathlib import Path

import ci_rust
import ci_test_map

WS = ci_rust.Workspace.load()
NOW = 1_800_000_000
FORM, DB, SERVER = 'crates/axe-core/src/form.rs', 'crates/axe-core/src/db.rs', 'crates/axe-server/src/web.rs'


def a_map(**over):
    # Every program but test:telegram, which is newer than the map.
    ran = {p: {FORM: p == 'test:forms', DB: True, SERVER: p in ('test:forms', 'test:server')}
           for p in WS.programs() if p.startswith('test:') and p != 'test:telegram'}
    return {**ci_test_map.compact(ran, 'a' * 40, NOW - 3600), **over}


def tests(programs):
    return {p for p in programs if p.startswith('test:')}


def left_out(*paths):
    selected, kept = ci_test_map.pick(WS, paths, a_map())
    assert kept <= selected
    assert {p for p in selected if not p.startswith('test:')} <= kept, 'only integration programs are picked'
    return tests(selected), tests(selected - kept)


def logged(the_map, *paths, changed=None):
    out = io.StringIO()
    with tempfile.TemporaryDirectory() as tmp, contextlib.redirect_stdout(out):
        path = Path(tmp) / 'map.json'
        if the_map is not None:
            path.write_text(the_map if isinstance(the_map, str) else json.dumps(the_map))
        ci_test_map.log(path, now=NOW, load=lambda: WS, changed=changed or (lambda: list(paths)))
    return json.loads(re.search(r'^test-map-trial (.*)$', out.getvalue(), re.M)[1])


class PickTest(unittest.TestCase):
    def test_a_file_keeps_the_programs_that_ran_it(self):
        selected, out = left_out(FORM)
        self.assertEqual({'test:forms', 'test:telegram'} | ci_test_map.SOURCE_READERS, selected - out)

    def test_a_widely_used_file_leaves_nothing_out(self):
        self.assertEqual(set(), left_out(DB)[1])

    def test_every_changed_file_counts(self):
        selected, out = left_out(FORM, SERVER)
        self.assertEqual({'test:forms', 'test:server', 'test:telegram'} | ci_test_map.SOURCE_READERS, selected - out)
        self.assertEqual(set(), left_out(FORM, DB)[1])

    def test_a_path_the_map_does_not_know_keeps_the_selection(self):
        for path in ('crates/axe-core/src/new.rs', 'crates/axe/tests/server.rs', 'crates/axe/tests/common/mod.rs',
                     'crates/axe-server/form/index.html', 'docs/user/index.md', 'Cargo.lock', 'unknown'):
            self.assertEqual(set(), left_out(path)[1], path)

    def test_every_program_that_reads_sources_as_text_is_listed(self):
        reads = re.compile(r'join\("(?:src|crates)"\)|"crates/[^"]*/src/')
        found = {p for path, p in WS.files.items() for text in [(WS.root / path).read_text()]
                 if 'CARGO_MANIFEST_DIR' in text and reads.search(text)}
        self.assertEqual(found, ci_test_map.SOURCE_READERS)


class LogTest(unittest.TestCase):
    def test_it_logs_what_the_map_would_leave_out(self):
        got = logged(a_map(), FORM)
        self.assertIn('test:server', got['skipped'])
        self.assertGreater(got['skipped_seconds'], 0)
        self.assertGreater(got['selected_seconds'], got['skipped_seconds'])

    def test_no_map_or_an_old_one_leaves_nothing_out(self):
        for the_map in (None, a_map(recorded_at=NOW - 51 * 3600), a_map(version=0)):
            got = logged(the_map, FORM)
            self.assertEqual(([], 0, None), (got['skipped'], got['skipped_seconds'], got['map']))
            self.assertGreater(got['selected'], 0)

    def test_it_never_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            broken = Path(tmp) / 'map.json'
            broken.write_text('{')
            with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(0, ci_test_map.main(['', 'log', str(broken)]))

    def test_nothing_in_ci_waits_for_it_or_can_fail_from_it(self):
        for workflow, job in (('ci.yml', 'test-map-trial'), ('release-gate.yml', 'test-map')):
            text = (ci_rust.ROOT / '.github/workflows' / workflow).read_text()
            body = re.search(rf'^  {job}:\n((?:    .*\n|\n)*)', text, re.M)[1]
            steps = re.split(r'^      - ', body, flags=re.M)
            self.assertIn('    continue-on-error: true\n', steps[0])
            for step in steps[1:]:
                self.assertIn('        continue-on-error: true\n', step)
            for needs in re.findall(r'needs: (.*)', text):
                self.assertNotIn(job, re.findall(r'[\w-]+', needs))


class RecordTest(unittest.TestCase):
    def test_a_file_ran_when_one_of_its_functions_did(self):
        summary = lambda n: {'functions': {'covered': n}}
        got = ci_test_map.covered({'data': [{'files': [
            {'filename': '/r/crates/a/src/x.rs', 'summary': summary(2)},
            {'filename': '/r/crates/a/tests/../src/y.rs', 'summary': summary(0)},
            {'filename': '/elsewhere/z.rs', 'summary': summary(1)}]}]}, '/r')
        self.assertEqual({'crates/a/src/x.rs': True, 'crates/a/src/y.rs': False}, got)

    def test_the_binaries_come_from_cargos_messages(self):
        messages = '\n'.join(['not json', *(json.dumps({'reason': 'compiler-artifact', 'executable': e, 'manifest_path': '/r/c/Cargo.toml', 'target': {
            'kind': [k], 'name': n}}) for e, k, n in (
                ('/t/axe', 'bin', 'axe'), ('/t/forms-1', 'test', 'forms'), (None, 'lib', 'axe')))])
        self.assertEqual(('/t/axe', {'test:forms': ('/t/forms-1', '/r/c')}), ci_test_map.executables(messages))


if __name__ == '__main__':
    unittest.main()
