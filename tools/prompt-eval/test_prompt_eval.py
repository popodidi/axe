"""Tests of the harness that need no model: `python3 -m unittest discover -s tools/prompt-eval`."""
import json
import math
import re
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import cases
import stats
from window import Window


def attempts(case, passed, seconds):
    return [{"case": case, "rep": i, "pass": p, "last_s": s} for i, (p, s) in enumerate(zip(passed, seconds))]


class Stats(unittest.TestCase):
    def test_a_claude_transcript(self):
        use = {"input_tokens": 2, "cache_read_input_tokens": 100, "cache_creation_input_tokens": 8, "output_tokens": 1}
        call = {"type": "tool_use", "name": "Bash", "input": {"command": "axe chat log"}}
        lines = [
            {"type": "system", "subtype": "init", "model": "m-1"},
            # One model call arrives as one line per content block.
            {"type": "assistant", "message": {"id": "a", "usage": use, "content": [{"type": "thinking"}]}},
            {"type": "assistant", "message": {"id": "a", "usage": use, "content": [call]}},
            {"type": "rate_limit_event", "rate_limit_info": {"unifiedWindows": {"seven_day": {"utilization": 0.5}}}},
            {"type": "assistant", "message": {"id": "b", "usage": use, "content": [{"type": "text", "text": "done"}]}},
            {"type": "result", "duration_ms": 4200, "is_error": False, "usage": {**use, "output_tokens": 50}},
        ]
        got = stats.transcript("not json\n" + "\n".join(map(json.dumps, lines)))
        self.assertEqual((got["model"], got["model_calls"], got["tool_calls"], got["commands"]), ("m-1", 2, 1, ["axe chat log"]))
        self.assertEqual((got["prompt_tokens"], got["output_tokens"], got["run_s"], got["quota"]), (110, 50, 4.2, 0.5))

    def test_the_same_run_does_not_differ(self):
        a = attempts("x", [1, 1, 0], [5, 6, 7]) + attempts("y", [1, 1, 1], [10, 12, 14])
        lines, same = stats.compare(a, a)
        self.assertTrue(same, lines)

    def test_a_slower_run_and_a_failing_one_differ(self):
        a = [r for c in "abcd" for r in attempts(c, [1] * 5, [5, 5.5, 6, 5.2, 5.8])]
        slow = [{**r, "last_s": r["last_s"] * 1.5} for r in a]
        ratio, se = stats.change(a, slow, "last_s")
        self.assertAlmostEqual(ratio, 1.5)
        self.assertGreater(math.log(ratio), stats.Z_NOISE * se)
        self.assertFalse(stats.compare(a, slow)[1])
        broken = [{**r, "pass": r["case"] != "a" and r["case"] != "b"} for r in a]
        self.assertFalse(stats.compare(a, broken)[1])

    def test_only_shared_cases_are_compared(self):
        a = attempts("x", [1, 1], [5, 5.1]) + attempts("y", [0, 0], [90, 91])
        lines, same = stats.compare(a, attempts("x", [1, 1], [5, 5.1]))
        self.assertTrue(same, lines)
        self.assertIn("| passed | 2/2 | 2/2 |", lines[2])

    def test_fisher(self):
        # The lady tasting tea.
        self.assertAlmostEqual(stats.fisher(3, 4, 1, 4), 0.4857, places=3)

    def test_more_attempts_show_smaller_drops(self):
        few, many = (attempts("x", [1] * n, [1] * n) for n in (10, 100))
        self.assertGreater(stats.smallest_pass_drop(few), stats.smallest_pass_drop(many))


class Cases(unittest.TestCase):
    def test_names_are_unique_and_every_case_has_a_break(self):
        names = [c.name for c in cases.CASES]
        self.assertEqual(len(names), len(set(names)))
        broken = {n for _, must_fail in cases.BREAKS.values() for n in must_fail}
        self.assertLessEqual(broken, set(names))
        # Plain look-ups: a break of the prompt does not touch them.
        self.assertEqual(set(names) - broken, {"quick-question", "status-question"})

    def test_the_breaks_match_the_prompt(self):
        core = Path(__file__).resolve().parents[2] / "crates/axe-core/src"
        text = {"system": (core / "bot_protocol.md").read_text(), "first": (core / "bot.rs").read_text()}
        for name, (edits, _) in cases.BREAKS.items():
            for where, pattern, _ in edits:
                if where == "system":
                    self.assertRegex(text[where], re.compile(pattern, re.S), name)


class FakeWindow(unittest.TestCase):
    def window(self):
        w = Window.__new__(Window)
        w.state, w.chat, w.calls, w.rev, w.next_pane = {"workspace.focus": "pane_1", "workspace.zoom": None}, 1, [], 1, 2
        w.panes = [{"id": "pane_1", "widget": "axe.doc", "state": "ready"}]
        return w

    def test_a_step_reads_the_one_before(self):
        w = self.window()
        got = w.steps([{"do": "workspace.pane.split", "args": {"widget": "axe.tasks", "targetPaneId": "pane_1"}},
                       {"wait": "@1.paneId"}, {"set": {"workspace.focus": "@1.paneId"}}])
        self.assertEqual((got["done"], w.state["workspace.focus"]), (3, "pane_2"))

    def test_a_wrong_step_stops_the_list(self):
        w = self.window()
        got = w.steps([{"do": "workspace.pane.open", "args": {"widget": "nope"}}, {"set": {"workspace.zoom": "pane_1"}}])
        self.assertEqual((got["done"], got["failed"]["step"], len(w.panes)), (0, 1, 1))


if __name__ == "__main__":
    unittest.main()
