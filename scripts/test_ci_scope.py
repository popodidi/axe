#!/usr/bin/env python3
"""Unit tests for scripts/ci_scope.py: which jobs a changed path selects."""

import contextlib
import io
import os
import unittest
from unittest import mock

import ci_scope


class ScopeTest(unittest.TestCase):
    def jobs(self, *paths):
        needs = {'ui': ci_scope.needs_ui, 'desktop': ci_scope.needs_desktop, 'electron': ci_scope.needs_electron,
                 'mobile': ci_scope.needs_mobile}
        return {name for name, needed in needs.items() if needed(paths)}

    def test_server_and_node_code_select_the_electron_suite_alone(self):
        for path in ('crates/axe-server/src/server/node_gate.rs', 'crates/axe-core/src/db.rs',
                     'crates/axe-node/src/lib.rs', 'crates/axe/src/main.rs',
                     'crates/axe-server/form/app.js', 'scripts/install_electron.mjs'):
            self.assertEqual(self.jobs(path), {'electron'}, path)

    def test_what_the_phone_does_over_its_connection_runs_with_a_real_axe(self):
        for path in ('mobile/src/server.e2e.ts', 'mobile/src/session.ts', 'mobile/src/writing.ts'):
            self.assertEqual(self.jobs(path), {'electron', 'mobile'}, path)
        self.assertEqual(self.jobs('mobile/src/app/search.tsx'), {'mobile'})

    def test_desktop_selects_its_checks_and_the_electron_suite(self):
        for path in ('desktop/src/main/index.ts', 'desktop/tests/electron/rc.spec.ts', 'web/lib/api.ts',
                     'telemetry/events.json', 'telemetry/dictionaries/1.zdict', 'crates/axe-model/src/chat.rs'):
            self.assertLessEqual({'desktop', 'electron'}, self.jobs(path), path)
        self.assertNotIn('ui', self.jobs('desktop/src/main/index.ts'))

    def test_shared_packages_the_build_and_ci_select_everything(self):
        self.assertEqual(self.jobs('package-lock.json'), {'ui', 'desktop', 'electron'})
        for path in ('packages/ui/src/index.ts', 'Cargo.lock', 'crates/axe/Cargo.toml',
                     '.github/actions/electron-e2e/action.yml', 'scripts/ci_scope.py'):
            self.assertEqual(self.jobs(path), {'ui', 'desktop', 'electron', 'mobile'}, path)

    def test_the_phone_app_selects_its_own_jobs(self):
        self.assertEqual(self.jobs('mobile/src/home.tsx'), {'mobile'})
        self.assertIn('mobile', self.jobs('web/lib/api.ts'))
        self.assertIn('mobile', self.jobs('crates/axe-model/src/app/phone.rs'))
        self.assertNotIn('mobile', self.jobs('desktop/src/main/index.ts'))

    def test_docs_rust_tests_and_the_dashboard_leave_the_electron_suite_off(self):
        self.assertEqual(self.jobs('docs/user/index.md', 'README.md', 'CHANGELOG.md'), set())
        self.assertEqual(self.jobs('crates/axe/tests/push_dispatch.rs'), set())
        self.assertEqual(self.jobs('web/app/page.tsx'), {'ui'})

    def test_one_selecting_path_among_others_is_enough(self):
        self.assertEqual(self.jobs('docs/user/index.md', 'crates/axe-core/src/db.rs'), {'electron'})

    def scope(self, event, paths=()):
        out = io.StringIO()
        with mock.patch.dict(os.environ, {'GITHUB_EVENT_NAME': event}), \
                mock.patch.object(ci_scope, 'changed_paths', return_value=list(paths)), \
                contextlib.redirect_stdout(out):
            os.environ.pop('GITHUB_OUTPUT', None)
            self.assertEqual(ci_scope.scope(), 0)
        return out.getvalue().split()

    def test_scope_writes_one_output_per_job(self):
        self.assertEqual(self.scope('pull_request', ['crates/axe-core/src/db.rs']),
                         ['ui=false', 'desktop=false', 'electron=true', 'mobile=false'])
        self.assertEqual(self.scope('push'), ['ui=true', 'desktop=true', 'electron=true', 'mobile=true'])


if __name__ == '__main__':
    unittest.main()
