"""Reads transcripts and turns attempts into numbers: medians, spread, pass
rates, and the smallest change a comparison can tell from noise."""
from __future__ import annotations

import json
import math
from collections import defaultdict
from statistics import mean, median, stdev

# Speed and size of an attempt. All are compared as ratios.
METRICS = {
    "first_s": "first reply, s",
    "last_s": "last reply, s",
    "run_s": "whole run, s",
    "model_calls": "model calls",
    "tool_calls": "tool calls",
    "output_tokens": "output tokens",
    "prompt_tokens": "prompt at the first call, tokens",
    "reply_chars": "reply length, characters",
}
# How far the model service's own speed moves between two runs, in log units:
# measured over four full runs of one commit in one hour (2 to 5%). Counts,
# tokens and lengths varied no more than their attempts explain.
DRIFT = {"first_s": 0.035, "last_s": 0.035, "run_s": 0.035}
# 95% confidence and 80% power, two-sided: 1.96 + 0.84.
Z_NOISE, Z_POWER = 1.96, 2.8


def transcript(text: str) -> dict:
    """Counts of one run's stream-json (Claude Code or Antigravity)."""
    calls, commands, out = {}, [], defaultdict(int)
    tools, seconds, model, quota, errors = 0, 0.0, None, None, []
    for line in text.splitlines():
        try:
            e = json.loads(line)
        except ValueError:
            continue
        if not isinstance(e, dict):
            continue
        # Antigravity: {"event": KIND, KIND: {...}}; Claude Code: {"type": KIND, ...}.
        kind = e.get("type") or e.get("event")
        e = e.get(kind) if "event" in e and isinstance(e.get(kind), dict) else e
        if kind == "system" and e.get("subtype") == "init":
            model = e.get("model") or model
        elif kind == "init":
            model = e.get("model") or model
        elif kind == "assistant":
            m = e["message"]
            u = m.get("usage") or {}
            size = sum(u.get(k) or 0 for k in ("input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"))
            calls.setdefault(m["id"], size)
            for b in m.get("content") or []:
                if b.get("type") == "tool_use":
                    tools += 1
                    commands.append(str((b.get("input") or {}).get("command") or b.get("name")))
        elif kind == "step_update" and e.get("state") == "DONE":
            if e.get("step_type") == "tool":
                tools += 1
                commands.append(str(((e.get("tool_info") or {}).get("parameters") or {}).get("CommandLine") or e.get("tool_name")))
            elif e.get("step_type") == "agent_response":
                u = e.get("usage") or {}
                calls[len(calls)] = (u.get("input_tokens") or 0) + (u.get("cache_read_tokens") or 0)
        elif kind == "rate_limit_event":
            info = e.get("rate_limit_info") or {}
            weeks = (info.get("unifiedWindows") or {}).get("seven_day") or {}
            quota = weeks.get("utilization", quota)
        elif kind == "result":
            u = e.get("usage") or {}
            out["output"] += u.get("output_tokens") or 0
            out["all"] += sum(u.get(k) or 0 for k in ("input_tokens", "cache_read_input_tokens", "cache_read_tokens",
                                                       "cache_creation_input_tokens", "output_tokens"))
            out["fresh"] += sum(u.get(k) or 0 for k in ("input_tokens", "cache_creation_input_tokens", "output_tokens"))
            seconds += (e.get("duration_ms") or 1000 * (e.get("duration_seconds") or 0)) / 1000
            if e.get("is_error") or e.get("status") not in (None, "SUCCESS"):
                errors.append(str(e.get("result") or e.get("error") or e.get("status"))[:300])
    first = next(iter(calls.values()), None)
    return {"model": model, "model_calls": len(calls), "tool_calls": tools, "commands": commands,
            "output_tokens": out["output"], "all_tokens": out["all"], "fresh_tokens": out["fresh"],
            "prompt_tokens": first, "run_s": round(seconds, 1), "quota": quota, "errors": errors}


def quartiles(xs: list) -> tuple:
    xs = sorted(xs)

    def q(p: float) -> float:
        i = p * (len(xs) - 1)
        lo = int(i)
        return xs[lo] + (xs[min(lo + 1, len(xs) - 1)] - xs[lo]) * (i - lo)
    return q(0.25), median(xs), q(0.75)


def by_case(rows: list) -> dict:
    out = defaultdict(list)
    for r in rows:
        out[r["case"]].append(r)
    return dict(out)


def level(rows: list, metric: str) -> dict[str, tuple]:
    """Per case: the mean log of `metric`, its variance and count."""
    out = {}
    for case, rs in by_case(rows).items():
        logs = [math.log(r[metric]) for r in rs if r.get(metric)]
        if logs:
            out[case] = (mean(logs), stdev(logs) ** 2 if len(logs) > 1 else None, len(logs))
    return out


def spread(rows: list, metric: str) -> float | None:
    """The pooled spread of one attempt around its case, in log units."""
    parts = [(v, n - 1) for _, v, n in level(rows, metric).values() if v is not None]
    df = sum(n for _, n in parts)
    return math.sqrt(sum(v * n for v, n in parts) / df) if df else None


def change(a: list, b: list, metric: str) -> tuple | None:
    """The mean ratio b/a over the cases both have, and its standard error in
    log units. The spread is pooled over cases and both sides; times also
    carry the service's drift, which more attempts do not remove."""
    la, lb = level(a, metric), level(b, metric)
    both = sorted(set(la) & set(lb))
    sa, sb = spread(a, metric), spread(b, metric)
    if not both or sa is None or sb is None:
        return None
    s2 = (sa * sa + sb * sb) / 2
    diff = mean(lb[c][0] - la[c][0] for c in both)
    attempts = sum(s2 / la[c][2] + s2 / lb[c][2] for c in both) / len(both) ** 2
    return math.exp(diff), math.sqrt(attempts + 2 * DRIFT.get(metric, 0) ** 2)


def smallest(rows: list, metric: str) -> float | None:
    """The smallest change (0.1 is 10%) two runs of this size tell from noise
    with 95% confidence and 80% power."""
    got = change(rows, rows, metric)
    return math.exp(Z_POWER * got[1]) - 1 if got else None


def passes(rows: list) -> tuple[int, int]:
    return sum(r["pass"] for r in rows), len(rows)


def smallest_pass_drop(rows: list) -> float:
    """The smallest drop of the pass rate two runs of this size show."""
    k, n = passes(rows)
    p0 = (k + 1) / (n + 2)
    drop = 0.0
    while drop < p0:
        p1 = p0 - drop
        if drop >= Z_POWER * math.sqrt((p0 * (1 - p0) + p1 * (1 - p1)) / n):
            return drop
        drop += 0.005
    return p0


def fisher(k1: int, n1: int, k2: int, n2: int) -> float:
    """Two-sided p of two pass counts (Fisher's exact test)."""
    k, n = k1 + k2, n1 + n2

    def p(x: int) -> float:
        return math.comb(n1, x) * math.comb(n2, k - x) / math.comb(n, k)
    seen = p(k1)
    return min(1.0, sum(p(x) for x in range(max(0, k - n2), min(k, n1) + 1) if p(x) <= seen * (1 + 1e-9)))


def compare(a: list, b: list) -> tuple[list[str], bool]:
    """Markdown lines for b against a over the cases both have, and whether
    nothing differs beyond noise."""
    both = set(by_case(a)) & set(by_case(b))
    a, b = ([r for r in rows if r["case"] in both] for rows in (a, b))
    if not both:
        raise SystemExit("the two runs share no case")
    (ka, na), (kb, nb) = passes(a), passes(b)
    p = fisher(ka, na, kb, nb)
    same = p >= 0.05
    lines = ["| | before | after | change | noise (95%) | differs |", "|---|---|---|---|---|---|",
             f"| passed | {ka}/{na} | {kb}/{nb} | {100 * (kb / nb - ka / na):+.0f} points | p = {p:.2f} | {'no' if same else 'YES'} |"]
    for m, name in METRICS.items():
        got = change(a, b, m)
        if not got:
            continue
        ratio, se = got
        noise = math.exp(Z_NOISE * se) - 1
        off = abs(math.log(ratio)) > max(Z_NOISE * se, 0.01)  # under 1% never matters
        same &= not off
        ma, mb = (median([r[m] for r in rs if r.get(m)]) for rs in (a, b))
        lines.append(f"| {name} | {num(ma)} | {num(mb)} | {100 * (ratio - 1):+.0f}% | ±{100 * noise:.0f}% | {'YES' if off else 'no'} |")
    ca, cb = by_case(a), by_case(b)
    for c in sorted(both):
        (k1, n1), (k2, n2) = passes(ca[c]), passes(cb[c])
        if abs(k1 / n1 - k2 / n2) >= 0.5:
            lines.append(f"| case {c} | {k1}/{n1} | {k2}/{n2} | | look at it | |")
    return lines, same


def num(x) -> str:
    if x is None:
        return "-"
    return f"{x:,.0f}" if x >= 100 or float(x).is_integer() else f"{x:.1f}"


def report(rows: list) -> list[str]:
    """Markdown lines for one run: totals, then a line per case."""
    k, n = passes(rows)
    lines = [f"**{k} of {n} attempts passed ({100 * k / n:.0f}%).** Two runs of this size show a drop of "
             f"{100 * smallest_pass_drop(rows):.0f} points or more.", "",
             "| | median | middle half | smallest change it shows |", "|---|---|---|---|"]
    for m, name in METRICS.items():
        xs = [r[m] for r in rows if r.get(m)]
        if xs:
            lo, mid, hi = quartiles(xs)
            s = smallest(rows, m)
            lines.append(f"| {name} | {num(mid)} | {num(lo)} to {num(hi)} | {'-' if s is None else f'{100 * s:.0f}%'} |")
    lines += ["", "| case | passed | first reply, s | last reply, s | model calls | tool calls | output tokens | reply characters |",
              "|---|---|---|---|---|---|---|---|"]
    for case, rs in by_case(rows).items():
        (kc, nc) = passes(rs)
        cells = []
        for m in ("first_s", "last_s", "model_calls", "tool_calls", "output_tokens", "reply_chars"):
            xs = [r[m] for r in rs if r.get(m)]
            cells.append(num(median(xs)) if xs else "-")
        lines.append(f"| {case} | {kc}/{nc} | " + " | ".join(cells) + " |")
    bad = [r for r in rows if not r["pass"]]
    if bad:
        lines += ["", "Failed attempts:", ""] + [f"- {r['case']} #{r['rep']}: {'; '.join(r['failed'])}" for r in bad]
    return lines
