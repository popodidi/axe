#!/usr/bin/env python3
"""Unit tests for scripts/check_telemetry.py."""

import subprocess
import tempfile
import unittest
from pathlib import Path

import check_telemetry


class CheckTelemetryTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.write('numbers.lock', b'Op.op = 1 Operation\nOp.ms = 2 float\n')
        self.write('dictionaries/1.zdict', b'\x37\xa4\xff')
        self.write('samples/v1.batch', b'\x00\xff')
        self.git('init', '-q')
        self.git('add', '-A')
        self.git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'base')

    def git(self, *args):
        subprocess.run(('git',) + args, cwd=self.root, check=True)

    def write(self, name, data):
        path = self.root / 'telemetry' / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)

    def problems(self):
        return check_telemetry.problems('HEAD', self.root)

    def test_growing_is_fine(self):
        self.write('numbers.lock', b'Op.count = 3 uint32\nOp.ms = 2 float\nOp.op = 1 Operation\n')
        self.write('dictionaries/2.zdict', b'new')
        self.write('samples/v2.batch', b'new')
        self.assertEqual(self.problems(), [])

    def test_a_changed_or_removed_number_is_not(self):
        self.write('numbers.lock', b'Op.op = 1 Operation\nOp.ms = 2 uint32\n')
        self.assertEqual(self.problems(), ["telemetry/numbers.lock: 'Op.ms = 2 float' is gone or changed"])
        (self.root / 'telemetry/numbers.lock').unlink()
        self.assertEqual(self.problems(), ['telemetry/numbers.lock: is gone'])

    def test_a_changed_or_removed_dictionary_or_sample_is_not(self):
        self.write('dictionaries/1.zdict', b'other')
        (self.root / 'telemetry/samples/v1.batch').unlink()
        self.assertEqual(self.problems(), ['telemetry/dictionaries/1.zdict: changed',
                                           'telemetry/samples/v1.batch: is gone'])

    def test_a_base_without_the_folder_has_nothing_to_keep(self):
        self.git('rm', '-rq', '--cached', 'telemetry')
        self.git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'none')
        self.assertEqual(self.problems(), [])


if __name__ == '__main__':
    unittest.main()
