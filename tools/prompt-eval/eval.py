#!/usr/bin/env python3
"""Runs the axe bot prompt against a real model on invented cases and reports
accuracy and speed. See README.md.

  eval.py run [--set nightly|full] [--case NAME] [--axe BIN | --ref COMMIT]
  eval.py report RUN
  eval.py compare BEFORE AFTER
"""
from __future__ import annotations

import argparse
import concurrent.futures as cf
import datetime as dt
import json
import os
import queue
import random
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

import cases as C
import stats
from sandbox import Axe, Runtime
from window import Window

REPO = Path(__file__).resolve().parents[2]
LOGS = "home/.local/state/axe/logs/bots"
SETS = {"nightly": ([c for c in C.CASES if c.nightly], 3), "full": (C.CASES, 5)}


def epoch(at: str) -> float:
    return dt.datetime.fromisoformat(at.replace("Z", "+00:00")).timestamp()


def free_port(want: int = 0) -> int:
    """`want` if it is free, else another port. Below the range the system
    gives to outgoing connections, which could take it before axe does."""
    while True:
        port = want or random.randrange(20000, 32000)
        with socket.socket() as s:
            try:
                s.bind(("127.0.0.1", port))
                return port
            except OSError:
                want = 0


def binary(args, out: Path) -> Path:
    """The axe under test: `--axe`, or built from `--ref` in a worktree of its own."""
    if args.axe:
        dst = out / "axe"
        shutil.copy2(args.axe, dst)
        return dst
    tree = Path(tempfile.mkdtemp(prefix="prompt-eval-")) / "axe"
    git = ["git", "-C", str(REPO)]
    subprocess.run([*git, "worktree", "add", "--quiet", "--detach", str(tree), args.ref], check=True)
    try:
        subprocess.run([str(tree / "scripts/cargo_shared.sh"), "build", "--locked", "--release", "-p", "axe-os"],
                       check=True, cwd=tree)
        cache = Path(os.environ.get("XDG_CACHE_HOME") or Path.home() / ".cache")
        shutil.copy2(cache / "axe-target/release/axe", out / "axe")
    finally:
        subprocess.run([*git, "worktree", "remove", "--force", str(tree)], check=True)
        tree.parent.rmdir()
    return out / "axe"


class Eval:
    def __init__(self, axe: Path, runtime: Runtime, out: Path, edits: list, timeout: float):
        self.axe, self.runtime, self.out, self.edits, self.timeout = axe, runtime, out, edits, timeout
        self.work = Path(tempfile.mkdtemp(prefix="prompt-eval-"))
        self.world = self.work / "world"

    def build_world(self) -> None:
        """Seeds the invented world once; every attempt starts from a copy."""
        a = Axe(self.axe, self.world, free_port(), self.runtime)
        try:
            a.start()
            self.chat = C.seed(a, self.runtime.use)
        finally:
            a.stop()
            self.runtime.forget(a.home)

    def attempt(self, case: C.Case, rep: int, port: int) -> dict:
        root = self.work / f"{case.name}-{rep}"
        shutil.copytree(self.world, root, symlinks=True)
        a = Axe(self.axe, root, port, self.runtime, self.edits)
        window = None
        try:
            a.start()
            window = Window(port, self.chat)
            a.wait(lambda: a.get("/api/rc/clients")["clients"], 10, "the window")
            a.wait(lambda: " ok," in a.cli("runtimes", "list"), 60, "a logged-in runtime")
            before = C.tasks(a)
            app = free_port()
            if case.setup:
                case.setup(a, before, app)
            runs = a.cli("bot", "log", C.BOT).count(" run_end")
            text = case.text.replace("{port}", str(app))
            if case.how == "wake":
                asked = time.time()
                a.cli("bot", "wake", C.BOT, "--in", "1s", "--chat", str(self.chat), "--note", text, actor=f"bot:{C.BOT}")
                asked += 1
            else:
                asked = epoch(C.say(a, text, self.chat, thread=case.how == "thread")["at"])
            timed_out = False
            try:
                a.wait(lambda: a.cli("bot", "log", C.BOT).count(" run_end") > runs and C.idle(a), self.timeout, "end of the run", 0.5)
            except TimeoutError:
                timed_out = True
            row = self.measure(a, asked)
            seen = C.Seen(a, window, before, row.pop("messages"), row.pop("commands"), app)
            failed = [] if not timed_out else [f"still running after {self.timeout:.0f}s"]
            for check in case.checks:
                failed += check(seen)
            self.keep(root, case, rep, seen)
        finally:
            if window:
                window.close()
            a.stop()
            shutil.rmtree(root, ignore_errors=True)
        return {"case": case.name, "rep": rep, "pass": not failed, "failed": failed,
                "invalid": bool(row["errors"]) and not row["output_tokens"], **row}

    def measure(self, a: Axe, asked: float) -> dict:
        messages = []
        for chat in a.json("chat", "list"):
            for m in a.json("chat", "log", str(chat["id"]), "--limit", "50"):
                if m["sender"] == f"bot:{C.BOT}" and epoch(m["at"]) > asked:
                    messages.append(m)
        messages.sort(key=lambda m: epoch(m["at"]))
        # The seeded runs' transcripts hold no model call.
        logs = sorted((a.root / LOGS / C.BOT).glob("*.log"), key=lambda p: int(p.stem))
        logs = [p for p in logs if '"conversation_id": "seed"' not in p.read_text()]
        got = stats.transcript("\n".join(p.read_text() for p in logs))
        first = logs[0].with_suffix("") if logs else None
        size = [Path(f"{first}.{k}.md").stat().st_size if first else 0 for k in ("system", "prompt")]
        at = [epoch(m["at"]) - asked for m in messages]
        return {**got, "runs": len(logs), "system_bytes": size[0], "prompt_bytes": size[1],
                "first_s": round(at[0], 1) if at else None, "last_s": round(at[-1], 1) if at else None,
                "replies": len(messages), "reply_chars": sum(len(m["text"]) for m in messages) or None,
                "messages": messages}

    def keep(self, root: Path, case: C.Case, rep: int, seen: C.Seen) -> None:
        """The transcript and messages, on this machine only."""
        d = self.out / "transcripts" / f"{case.name}-{rep}"
        d.mkdir(parents=True, exist_ok=True)
        for p in (root / LOGS / C.BOT).iterdir():
            if p.suffix in (".log", ".md"):
                shutil.copy2(p, d / p.name)
        (d / "messages.json").write_text(json.dumps(seen.messages, indent=1))
        (d / "window.json").write_text(json.dumps(seen.window.calls, indent=1))


def cmd_run(args) -> int:
    chosen, reps = SETS[args.set]
    if args.case:
        names = {c.name: c for c in C.CASES}
        unknown = set(args.case) - set(names)
        if unknown:
            raise SystemExit(f"no case {', '.join(sorted(unknown))}; cases: {', '.join(names)}")
        chosen = [names[n] for n in args.case]
    edits, args.broken = [], getattr(args, "break")
    if args.broken:
        edits, must_fail = C.BREAKS[args.broken]
        chosen = [c for c in C.CASES if c.name in must_fail] if not args.case else chosen
    reps = args.reps or reps
    out = Path(args.out or tempfile.mkdtemp(prefix="prompt-eval-run-")).resolve()
    out.mkdir(parents=True, exist_ok=True)
    if (out / "attempts.jsonl").exists():
        raise SystemExit(f"{out} already holds a run")
    axe = binary(args, out)
    runtime = Runtime(args.runtime, args.login and Path(args.login).expanduser())
    version = subprocess.run([axe, "--version"], capture_output=True, text=True, check=True).stdout.strip()
    meta = {"axe": version, "runtime": args.runtime, "cli": runtime.version(), "set": args.set, "reps": reps,
            "break": args.broken, "started": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds")}
    print(f"{version}, {args.runtime} ({meta['cli']}): {len(chosen)} cases x {reps}, results in {out}", flush=True)
    ev = Eval(axe, runtime, out, edits, args.timeout)

    def interrupted(signum, _) -> None:
        # The sandboxes die with this process; the copied logins must go too.
        shutil.rmtree(ev.work, ignore_errors=True)
        os._exit(128 + signum)

    signal.signal(signal.SIGTERM, interrupted)
    signal.signal(signal.SIGINT, interrupted)
    began, rows, lock, stop = time.time(), [], threading.Lock(), threading.Event()
    slots: queue.Queue = queue.Queue()
    for _ in range(args.parallel):
        slots.put(free_port())

    def one(job) -> None:
        case, rep = job
        if stop.is_set():
            return
        # A slot keeps its port: it is in the prompt, so a new one costs the cache.
        port = free_port(slots.get())
        try:
            row = ev.attempt(case, rep, port)
        except Exception as e:  # the harness failed, not the bot
            row = {"case": case.name, "rep": rep, "pass": False, "failed": [f"harness: {e}"], "invalid": True}
        finally:
            slots.put(port)
        with lock:
            rows.append(row)
            with open(out / "attempts.jsonl", "a") as f:
                f.write(json.dumps(row) + "\n")
            why = "" if row["pass"] else "  " + "; ".join(row["failed"])
            print(f"{len(rows):3} {'pass' if row['pass'] else 'FAIL'} {case.name}#{rep} "
                  f"last={row.get('last_s')}s run={row.get('run_s')}s{why}", flush=True)
            if (row.get("quota") or 0) >= args.max_quota:
                stop.set()

    try:
        ev.build_world()
        with cf.ThreadPoolExecutor(args.parallel) as ex:
            list(ex.map(one, [(c, r) for r in range(1, reps + 1) for c in chosen]))
    finally:
        shutil.rmtree(ev.work, ignore_errors=True)
    valid = [r for r in rows if not r["invalid"]]
    meta |= {"minutes": round((time.time() - began) / 60, 1), "attempts": len(rows), "invalid": len(rows) - len(valid),
             "models": sorted({r["model"] for r in valid if r.get("model")}),
             "tokens": sum(r["all_tokens"] for r in valid), "fresh_tokens": sum(r["fresh_tokens"] for r in valid),
             "stopped": stop.is_set()}
    (out / "meta.json").write_text(json.dumps(meta, indent=1))
    show(out)
    if stop.is_set():
        print(f"\nStopped early: the login's weekly quota reached {args.max_quota:.0%}.")
    if args.broken:
        missed = [c.name for c in chosen if (k := stats.passes([r for r in valid if r["case"] == c.name]))[0] * 2 >= k[1]]
        print(f"\nBroken prompt {args.broken}: " + (f"NOT caught by {', '.join(missed)}" if missed else "every case caught it"))
        return 1 if missed else 0
    return 2 if stop.is_set() or len(valid) < len(rows) else 0


def load(d: str) -> tuple[dict, list]:
    p = Path(d)
    rows = [json.loads(l) for l in open(p / "attempts.jsonl")]
    order = [c.name for c in C.CASES]
    rows = sorted((r for r in rows if not r["invalid"]), key=lambda r: (order.index(r["case"]), r["rep"]))
    return json.loads((p / "meta.json").read_text()), rows


def show(d: Path) -> None:
    meta, rows = load(str(d))
    print(f"\n# {meta['axe']}, {meta['runtime']}\n\nModel {', '.join(meta['models'])}, CLI {meta['cli']}, "
          f"{meta['attempts']} attempts ({meta['invalid']} invalid) in {meta['minutes']} min, "
          f"{meta['tokens']:,} tokens ({meta['fresh_tokens']:,} not from cache).\n")
    if rows:
        print("\n".join(stats.report(rows)))


def cmd_compare(args) -> int:
    (ma, a), (mb, b) = load(args.before), load(args.after)
    print(f"Before: {ma['axe']}, {ma['runtime']}. After: {mb['axe']}, {mb['runtime']}.\n")
    lines, same = stats.compare(a, b)
    print("\n".join(lines))
    print("\nNo change beyond the noise." if same else "\nSomething changed beyond the noise.")
    return 0 if same else 1


def main() -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("run", help="run cases and report")
    r.add_argument("--set", choices=SETS, default="full")
    r.add_argument("--case", action="append", help="only this case (repeat)")
    r.add_argument("--reps", type=int, help="attempts per case (nightly 3, full 5)")
    r.add_argument("--axe", help="the axe binary to test, instead of building --ref")
    r.add_argument("--ref", default="HEAD", help="the commit to build and test (default HEAD)")
    r.add_argument("--runtime", default="claude-code:opus:medium", help="harness[:model[:effort]]")
    r.add_argument("--login", help="folder of a logged-in axe runtime (default: the first in ~/.config/axe/runtimes)")
    r.add_argument("--parallel", type=int, default=4)
    r.add_argument("--timeout", type=float, default=300, help="seconds one attempt may take")
    r.add_argument("--max-quota", type=float, default=0.9, help="stop when the login's weekly quota is this full")
    r.add_argument("--out", help="where results go (default: a new temporary folder)")
    r.add_argument("--break", choices=C.BREAKS, help="break the prompt on purpose and expect its cases to fail")
    s = sub.add_parser("report", help="print a run's report again")
    s.add_argument("run")
    c = sub.add_parser("compare", help="compare two runs; exit 1 when they differ beyond noise")
    c.add_argument("before")
    c.add_argument("after")
    args = p.parse_args()
    if args.cmd == "run":
        return cmd_run(args)
    if args.cmd == "compare":
        return cmd_compare(args)
    show(Path(args.run))
    return 0


if __name__ == "__main__":
    sys.exit(main())
