#!/usr/bin/env python3
"""Unit tests for scripts/ci_rust.py: what a change selects, that no Rust test
program is lost between the shards, and that every repository file a Rust test
reads is mapped to it. They read the real workspace (`cargo metadata`)."""

import contextlib
import io
import json
import re
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import ci_rust

WS = ci_rust.Workspace.load()
EVERYTHING = WS.everything()
ALL_CHECKS = {f'check:{c}' for c in ci_rust.CHECKS}


def select(*paths):
    with contextlib.redirect_stdout(io.StringIO()):
        return ci_rust.select(WS, paths)


def plan(event, **kw):
    with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
        return ci_rust.plan(event, **kw)


def planned(out):
    return [set(s['programs'].split()) for s in json.loads(out['shards'])]


class SelectTest(unittest.TestCase):
    def test_docs_select_only_their_readers(self):
        self.assertEqual(select('docs/user/index.md', 'README.md', 'CHANGELOG.md'), {'test:doc_commands'})
        self.assertEqual(select('docs/user/reference/api.md'), {'test:doc_commands', 'test:service_ops'})
        self.assertEqual(select('docs/design/dashboard.md', 'CONTRIBUTING.md'), set())

    def test_web_and_desktop_select_nothing(self):
        self.assertEqual(select('web/app/page.tsx', 'desktop/src/main/index.ts', 'packages/ui/src/index.ts',
                                'package-lock.json'), set())
        out = plan('pull_request', changed=lambda: ['web/app/page.tsx'])
        self.assertEqual((out['shards'], out['checks']), ('[]', 'false'))

    def test_the_api_types_select_the_bindings_check(self):
        self.assertEqual(select('web/lib/api.ts'), {'check:bindings'})

    def test_axe_core_selects_everything_but_what_needs_nothing_of_it(self):
        self.assertEqual(select('crates/axe-core/src/db.rs'), EVERYTHING - WS.programs_of['axe-telemetry'] - WS.programs_of['axe-model'])

    def test_a_crate_selects_itself_and_what_depends_on_it(self):
        got = select('crates/axe-node/src/dispatch.rs')
        self.assertEqual({p.partition(':')[2] for p in got if p.startswith('unit:')}, {'axe-node', 'axe-server', 'axe-os'})
        self.assertLessEqual({'test:self_upgrade_mbt', 'test:telegram'} | ALL_CHECKS, got)
        self.assertNotIn('test:task_lifecycle_mbt', got)
        self.assertEqual({p for p in select('crates/axe/src/main.rs') if p.startswith('unit:')}, {'unit:axe-os'})

    def test_the_telemetry_crate_selects_itself_and_what_depends_on_it(self):
        for path in ('telemetry/events.proto', 'telemetry/src/lib.rs', 'telemetry/samples/v0.18-basic.batch'):
            self.assertLessEqual({'test:batches', 'test:telemetry_spec', 'unit:axe-core'}, select(path), path)
        self.assertEqual(select('telemetry/tests/batches.rs'), {'test:batches', 'check:fmt', 'check:clippy'})
        self.assertEqual(select('telemetry/README.md'), set())
        self.assertEqual(select('desktop/src/shared/telemetry-events.json'), {'test:telemetry_spec'})

    def test_a_test_file_selects_itself(self):
        lint = {'check:fmt', 'check:clippy'}
        self.assertEqual(select('crates/axe/tests/forms.rs'), {'test:forms'} | lint)
        self.assertEqual(select('crates/axe/tests/tunnel_e2e.rs'), {'test:tunnel_e2e', 'check:tunnel'} | lint)
        self.assertEqual(select('crates/axe/tests/ts_bindings.rs'), {'test:ts_bindings', 'check:bindings'} | lint)

    def test_shared_test_code_and_fixtures_select_their_package(self):
        for path in ('crates/axe/tests/common/mod.rs', 'crates/axe/tests/fixtures/wire_compat.json',
                     'crates/axe/tests/no_such_test.rs'):
            got = select(path)
            self.assertLessEqual(WS.programs_of['axe-os'], got, path)
            self.assertNotIn('test:task_lifecycle_mbt', got, path)

    def test_the_build_and_ci_select_everything(self):
        for path in ('Cargo.lock', 'Cargo.toml', 'crates/axe-node/Cargo.toml', 'crates/axe/build.rs',
                     'rust-toolchain.toml', '.cargo/config.toml', '.github/workflows/form-page.yml',
                     'scripts/ci_scope.py', 'scripts/ci_rust.py', 'scripts/test_ci_rust.py'):
            self.assertEqual(select('docs/user/index.md', path), EVERYTHING, path)

    def test_an_unknown_file_selects_everything(self):
        for path in ('Makefile', 'scripts/new.py', 'crates/new-crate/src/lib.rs', 'crates/README.md',
                     'skills/other/SKILL.md', 'README.md.orig', '"docs/user/caf\\303\\251.md"'):
            self.assertEqual(select(path), EVERYTHING, path)

    def test_code_built_into_a_crate_selects_the_crate(self):
        got = select('packages/sealed-form/sealed.js')
        self.assertLessEqual({'unit:axe-server', 'test:forms'}, got)

    def test_the_maps_name_real_programs_and_files(self):
        for prefix, readers in ci_rust.READERS:
            self.assertTrue((ci_rust.ROOT / prefix).exists(), prefix)
            for r in readers:
                self.assertIn(r, EVERYTHING | {f'package:{p}' for p in WS.programs_of}, prefix)
        for prefix in ci_rust.NO_READER:
            self.assertTrue((ci_rust.ROOT / prefix).exists(), prefix)
        self.assertLessEqual(set(ci_rust.SECONDS), WS.programs())


class PlanTest(unittest.TestCase):
    def assert_everything(self, out):
        self.assertEqual(set().union(*planned(out)), WS.programs())
        self.assertTrue(all(out[c] == 'true' for c in ci_rust.CHECKS + ('checks',)))

    def test_only_a_pull_request_is_selective(self):
        for event in ('push', 'workflow_dispatch', 'full'):
            self.assert_everything(plan(event, changed=lambda: ['web/app/page.tsx']))

    def test_an_error_in_the_selection_runs_everything(self):
        self.assert_everything(plan('pull_request', changed=mock.Mock(side_effect=OSError('no base'))))
        out = plan('pull_request', load=mock.Mock(side_effect=OSError('no cargo')))
        self.assertEqual(planned(out), [{ci_rust.EVERYTHING}])
        self.assertEqual(out['checks'], 'true')
        self.assertEqual(ci_rust.commands([ci_rust.EVERYTHING], False, None), [({}, ['--workspace'])])


class SplitTest(unittest.TestCase):
    def test_every_program_is_in_exactly_one_shard(self):
        # From the files, not from what ci_rust makes of `cargo metadata`.
        files = {f'test:{p.stem}' for p in ci_rust.ROOT.glob('crates/*/tests/*.rs')}
        files |= {f'test:{p.stem}' for p in ci_rust.ROOT.glob('telemetry/tests/*.rs')}
        units = {f'{k}:{p}' for k in ('unit', 'doc') for p in WS.programs_of}
        for full in (True, False):
            shards = ci_rust.split(WS.programs(), full)
            self.assertEqual(len(shards), ci_rust.SHARDS)
            self.assertEqual(sorted(p for s in shards for p in s), sorted(files | units))

    def test_a_shard_runs_each_of_its_programs_once(self):
        for full in (True, False):
            for shard in ci_rust.split(WS.programs(), full):
                args = [a for _, c in ci_rust.commands(shard, full, WS) for a in c]
                tests = [args[i + 1] for i, a in enumerate(args) if a == '--test']
                self.assertEqual(sorted(tests), sorted(p[5:] for p in shard if p.startswith('test:')))
                self.assertEqual(args.count('--lib'), any(p.startswith('unit:') for p in shard))
                self.assertEqual(args.count('--doc'), any(p.startswith('doc:') for p in shard))

    def test_the_shards_are_balanced_and_the_slowest_programs_apart(self):
        for full in (True, False):
            shards = ci_rust.split(WS.programs(), full)
            took = [sum(ci_rust.seconds(p, full) for p in s) for s in shards]
            self.assertLess(max(took) - min(took), 0.1 * max(took))
            slowest = sorted(WS.programs(), key=lambda p: -ci_rust.seconds(p, full))[:3]
            self.assertEqual([sum(p in s for p in slowest) for s in shards], [1, 1, 1])

    def test_a_short_selection_takes_one_job(self):
        self.assertEqual(ci_rust.split({'test:doc_commands', 'test:bots'}, False),
                         [['test:bots', 'test:doc_commands']])
        self.assertEqual(ci_rust.split(set(), False), [])


class RandomTestsTest(unittest.TestCase):
    MBT = sorted({p for p in WS.programs() if p.endswith('_mbt')} | set(ci_rust.UNIT_MBT))

    def test_the_count_of_every_program_is_found(self):
        self.assertGreaterEqual(len(self.MBT), 10)
        for program in self.MBT:
            self.assertIsNotNone(ci_rust.mbt_cases(program, WS), program)

    def test_a_program_that_does_not_read_the_variable_keeps_its_count(self):
        with mock.patch.object(ci_rust, 'CASES', re.compile('(no match)')):
            self.assertEqual(ci_rust.commands(['test:chat_mbt'], False, WS),
                             [({}, ['--workspace', '--test', 'chat_mbt'])])

    def test_full_never_sets_the_count(self):
        self.assertTrue(all(env == {} for env, _ in ci_rust.commands(sorted(WS.programs()), True, WS)))
        self.assertIn(({'AXE_MBT_CASES': '100'}, ['--workspace', '--test', 'chat_mbt']),
                      ci_rust.commands(['test:chat_mbt'], False, WS))

    def test_a_unit_program_with_random_tests_runs_a_share_too(self):
        for programs in (['unit:axe-server'], sorted(p for p in WS.programs() if p.startswith('unit:'))):
            [(env, _)] = ci_rust.commands(programs, False, WS)
            self.assertEqual(env, {'AXE_MBT_CASES': '60'})
        self.assertEqual(ci_rust.commands(['unit:axe-node', 'doc:axe-server'], False, WS)[0][0], {})
        self.assertLess(ci_rust.seconds('unit:axe-server', False), ci_rust.seconds('unit:axe-server', True))

    def test_what_the_models_reached_goes_on_the_summary_page(self):
        with tempfile.TemporaryDirectory() as tmp:
            page = Path(tmp) / 'summary'

            def cargo(argv, cwd, env):
                (Path(env['AXE_MBT_REPORT']) / 'a.md').write_text('## Reached\n')
                return mock.Mock(returncode=0)

            with mock.patch.dict('os.environ', GITHUB_STEP_SUMMARY=str(page)), \
                    mock.patch('subprocess.run', cargo), contextlib.redirect_stdout(io.StringIO()), \
                    mock.patch.object(ci_rust.Workspace, 'load', return_value=WS):
                self.assertEqual(ci_rust.run(['unit:axe-server'], False), 0)
            self.assertIn('## Reached', page.read_text())

    def test_the_seed_reaches_the_random_model_tests(self):
        def env(**extra):
            with mock.patch.dict('os.environ', extra), mock.patch('subprocess.run') as ran, \
                    mock.patch.object(ci_rust.Workspace, 'load', return_value=WS), \
                    contextlib.redirect_stdout(io.StringIO()):
                ran.return_value.returncode = 0
                self.assertEqual(ci_rust.run(['test:chat_mbt', 'test:node_isolation'], True), 0)
            return ran.call_args.kwargs['env']

        with mock.patch.dict('os.environ'):
            for name in ('MBT_SEED', 'PROPTEST_RNG_SEED', 'AXE_MBT_SEED'):
                ci_rust.os.environ.pop(name, None)
            self.assertEqual(env(MBT_SEED='42')['PROPTEST_RNG_SEED'], '42')
            # node_isolation keeps its fixed seed.
            self.assertNotIn('AXE_MBT_SEED', env(MBT_SEED='42'))
            self.assertNotIn('PROPTEST_RNG_SEED', env(MBT_SEED=''))


class ReadsTest(unittest.TestCase):
    def test_every_repository_file_a_test_reads_is_mapped_to_it(self):
        self.assertEqual(ci_rust.uncovered_reads(WS), [],
                         'map these in READERS (scripts/ci_rust.py), or a pull request that changes the file '
                         'does not run the test')

    def reads(self, text, source='crates/axe/tests/new.rs'):
        return ci_rust.repo_reads(source, text, ci_rust.ROOT, {'crates', 'docs', 'web', 'tools', 'install.sh'})

    def test_the_ways_to_name_a_repository_file(self):
        root = 'Path::new(env!("CARGO_MANIFEST_DIR"))'
        self.assertEqual(self.reads('include_str!("../../../docs/user/index.md")'), {'docs/user/index.md'})
        self.assertEqual(self.reads(f'{root}.join("../../web/lib/api.ts")'), {'web/lib/api.ts'})
        for up in (f'{root}.join("../..")', 'concat!(env!("CARGO_MANIFEST_DIR"), "/../..")',
                   f'{root}\n    .parent()\n    .unwrap()\n    .parent()\n    .unwrap()',
                   f'{root}.join("..").join("..")'):
            self.assertEqual(self.reads(f'let r = {up}; r.join("install.sh")'), {'install.sh'}, up)
            self.assertEqual(self.reads(f'let r = {up}; let key = "tools";'), set(), up)
        self.assertEqual(self.reads('sh("../../go"); get("../x"); p.join("docs/user")'), set())

    def test_a_read_outside_the_map_is_reported(self):
        readers = tuple(r for r in ci_rust.READERS if r[0] != 'docs/user/reference/api.md')
        with mock.patch.object(ci_rust, 'READERS', readers):
            self.assertEqual(ci_rust.uncovered_reads(WS),
                             ['crates/axe/tests/service_ops.rs reads docs/user/reference/api.md'])


class SummaryTest(unittest.TestCase):
    def problems(self, tests, checks, shards='[{"shard": 1}]', wants_checks='true', scope='success'):
        return ci_rust.problems({
            'rust-scope': {'result': scope, 'outputs': {'shards': shards, 'checks': wants_checks}},
            'rust-tests': {'result': tests, 'outputs': {}}, 'rust-checks': {'result': checks, 'outputs': {}}})

    def test_green_when_all_passed_or_were_left_out(self):
        self.assertEqual(self.problems('success', 'success'), [])
        self.assertEqual(self.problems('skipped', 'skipped', '[]', 'false'), [])
        self.assertEqual(self.problems('success', 'skipped', wants_checks='false'), [])

    def test_red_when_a_needed_job_did_not_pass(self):
        for result in ('failure', 'cancelled', 'skipped'):
            self.assertEqual(self.problems(result, 'success'), [f'rust-tests: {result}'])
            self.assertEqual(self.problems('success', result), [f'rust-checks: {result}'])
        self.assertEqual(self.problems('skipped', 'skipped', scope='failure'), ['rust-scope: failure'])


if __name__ == '__main__':
    unittest.main()
