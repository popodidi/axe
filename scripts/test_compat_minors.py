#!/usr/bin/env python3
"""Unit tests for scripts/compat_minors.py."""

import unittest

import compat_minors as cm

TAGS = ["edge", "v0.17.4", "v0.17.1", "v0.17.2", "v0.16.0", "stt-engines-1", "v0.15.0", "v0.14.0", "v0.13.0", "v0.1.0-rc.1"]


class Ends(unittest.TestCase):
    def test_previous_and_oldest(self):
        # v0.17 has no .0: its first published release stands for it.
        self.assertEqual(cm.ends("0.18.0", TAGS, 4), ["v0.17.1", "v0.14.0"])
        self.assertEqual(cm.ends("0.17.5", TAGS, 4), ["v0.16.0", "v0.13.0"])
        self.assertEqual(cm.ends("0.18.0-rc.1", TAGS, 4), ["v0.17.1", "v0.14.0"])

    def test_oldest_without_a_dot_zero(self):
        self.assertEqual(cm.ends("0.21.0", [*TAGS, "v0.20.0"], 4), ["v0.20.0", "v0.17.1"])

    def test_unpublished_minors_are_skipped(self):
        tags = [t for t in TAGS if t != "v0.14.0"]
        self.assertEqual(cm.ends("0.18.0", tags, 4), ["v0.17.1", "v0.15.0"])

    def test_a_published_version_is_the_next_minor_in_the_making(self):
        self.assertEqual(cm.ends("0.17.4", TAGS, 4), ["v0.17.1", "v0.14.0"])

    def test_one_release_in_range(self):
        self.assertEqual(cm.ends("0.2.0", ["v0.1.1", "v0.1.0"], 4), ["v0.1.0"])

    def test_nothing_in_range_fails(self):
        for version, tags in (("0.18.0", []), ("0.30.0", TAGS), ("1.0.0", TAGS), ("x", TAGS)):
            with self.assertRaises(ValueError):
                cm.ends(version, tags, 4)

    def test_reads_the_promise_from_the_server(self):
        self.assertGreaterEqual(cm.compat_minors(cm.VERSION_RS.read_text(encoding="utf-8")), 1)
        with self.assertRaises(ValueError):
            cm.compat_minors("")


if __name__ == "__main__":
    unittest.main()
