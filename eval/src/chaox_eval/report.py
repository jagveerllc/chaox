"""Scores and the Markdown report (the rules are in the README, "Scoring").

- **runs**: the final code ran every requested step (of every run the task asks for) without an error,
  within the arm's timeout.
- **behaves**: it runs and its behaviour check passed.
- **too slow**: a run timed out, or took longer than the time budget (``--slow-after``). A slow run that
  finished still has its behaviour checked; *behaves in budget* counts only those that weren't slow.
- ``@1``: the first attempt alone (no repairs), which compares the arms without their different repair loops.

Rates come with Wilson 95% intervals, which treat every trial as independent (repeats of a task aren't). With
two arms, a paired comparison by task (each task's rate in one arm minus the other) gives the difference with a
t-interval over tasks and a sign test: that is the number to quote.

A trial cut short by the provider, the harness or Ctrl-C isn't scored from that attempt on: its first
attempt still counts for ``@1`` if it got a reply. A run the provider's quota stopped (``config["stopped"]``) says so
at the top, with the trials it didn't run.
"""

from __future__ import annotations

import json
import math
import statistics
from collections.abc import Iterable
from typing import Any

from scipy import stats

from .loop import TrialResult


def wilson(hits: int, n: int, z: float = 1.96) -> tuple[float, float]:
    """The Wilson score interval for a proportion (95% by default)."""
    if n == 0:
        return (0.0, 1.0)
    p = hits / n
    centre = (p + z * z / (2 * n)) / (1 + z * z / n)
    half = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / (1 + z * z / n)
    return (max(0.0, centre - half), min(1.0, centre + half))


def _rate(hits: int, n: int) -> str:
    if not n:
        return "-"
    lo, hi = wilson(hits, n)
    return f"{hits}/{n} ({100 * hits / n:.0f}%, {100 * lo:.0f}–{100 * hi:.0f})"


def _mean(values: Iterable[float | None]) -> float | None:
    data = [v for v in values if v is not None]
    return statistics.fmean(data) if data else None


def _median(values: Iterable[float | None]) -> float | None:
    data = [v for v in values if v is not None]
    return statistics.median(data) if data else None


def score(trials: list[TrialResult]) -> dict[str, Any]:
    final = [t for t in trials if t.final_scored]
    first = [t for t in trials if t.first_scored]
    return {
        "trials": len(trials),
        "scored": len(final),
        "scored_first": len(first),
        "runs": sum(t.runs for t in final),
        "behaves": sum(t.behaves for t in final),
        "too_slow": sum(t.too_slow for t in final),
        "behaves_in_budget": sum(t.behaves_in_budget for t in final),
        "runs_first": sum(t.runs_first for t in first),
        "behaves_first": sum(t.behaves_first for t in first),
        "attempts_mean": _mean(len(t.attempts) for t in final),
        "input_tokens_mean": _mean(t.input_tokens for t in final),
        "output_tokens_mean": _mean(t.output_tokens for t in final),
        "seconds_mean": _mean(t.seconds for t in final),
        "model_seconds_mean": _mean(t.model_seconds for t in final),
        "run_seconds_median": _median(t.run_seconds for t in final if t.runs),
        "steps_per_second_median": _median(t.steps_per_second for t in final if t.runs),
        "infra_errors": len(trials) - len(final),
        "tool_errors": sum(t.tool_error for t in trials),
    }


def paired(trials: list[TrialResult], a: str, b: str, key: str) -> dict[str, Any]:
    """Each task's rate in arm ``b`` minus arm ``a`` (``key``: behaves, behaves_first, runs ...), over tasks."""
    by_task: dict[str, float] = {}
    for task in dict.fromkeys(t.task for t in trials):
        rates = []
        for arm in (a, b):
            ok = [t for t in trials if t.task == task and t.arm == arm and _scored_for(t, key)]
            rates.append(sum(bool(getattr(t, key)) for t in ok) / len(ok) if ok else None)
        if rates[0] is not None and rates[1] is not None:
            by_task[task] = rates[1] - rates[0]
    diffs = list(by_task.values())
    out: dict[str, Any] = {"key": key, "arms": [a, b], "tasks": len(diffs), "by_task": by_task}
    if not diffs:
        return out
    mean = statistics.fmean(diffs)
    out["mean"] = mean
    if len(diffs) > 1:
        sd = statistics.stdev(diffs)
        half = float(stats.t.ppf(0.975, len(diffs) - 1)) * sd / math.sqrt(len(diffs))
        out["ci95"] = [mean - half, mean + half]
    better, worse = sum(d > 0 for d in diffs), sum(d < 0 for d in diffs)
    out["sign"] = {"better": better, "worse": worse, "ties": len(diffs) - better - worse}
    if better + worse:
        out["sign"]["p"] = float(stats.binomtest(better, better + worse).pvalue)
    return out


def _scored_for(t: TrialResult, key: str) -> bool:
    return t.first_scored if key.endswith("_first") else t.final_scored


def summarize(trials: list[TrialResult], arms: list[str]) -> dict[str, Any]:
    tasks = list(dict.fromkeys(t.task for t in trials))
    difficulties = list(dict.fromkeys(t.difficulty for t in trials))
    out: dict[str, Any] = {
        "arms": {arm: score([t for t in trials if t.arm == arm]) for arm in arms},
        "by_difficulty": {
            d: {arm: score([t for t in trials if t.arm == arm and t.difficulty == d]) for arm in arms}
            for d in difficulties
        },
        "by_task": {
            task: {arm: score([t for t in trials if t.arm == arm and t.task == task]) for arm in arms} for task in tasks
        },
    }
    if len(arms) == 2:
        out["paired"] = {key: paired(trials, arms[0], arms[1], key) for key in ("behaves", "behaves_first", "runs")}
    return out


def _num(value: float | None, fmt: str = "{:.1f}") -> str:
    return "-" if value is None else fmt.format(value)


def _tokens(s: dict[str, Any]) -> str:
    if s["input_tokens_mean"] is None:
        return "-"
    return f"{s['input_tokens_mean']:,.0f} / {s['output_tokens_mean']:,.0f}"


def _pp(value: float) -> str:
    return f"{100 * value:+.0f} pp"


def render(config: dict[str, Any], trials: list[TrialResult], summary: dict[str, Any]) -> str:
    arms = list(summary["arms"])
    provider = config["provider"]
    budget = config.get("slow_after", 60)
    out: list[str] = [f"# Chaox AI eval: {provider['provider']} {provider['model']}", ""]
    out.append(
        f"{config['started_at']} · arms {', '.join(arms)} · {len(config['tasks'])} tasks × {config['repeats']} "
        f"repeat(s) · up to {config['retries']} repair(s) per trial"
        + (" · **stopped early (partial results)**" if config.get("interrupted") else "")
        + (" · **stopped: the provider's quota is used up (partial results)**" if config.get("stopped") else "")
    )
    stopped = config.get("stopped")
    if stopped:
        out += [
            "",
            f"**Stopped early: the provider's quota or credit is used up.** After {stopped['quota_errors']} quota "
            f"errors in a row from the provider, no new model calls were made and {stopped['trials_not_run']} "
            "trial(s) weren't run; trials it cut short aren't scored. Add quota or credit with the provider (or wait "
            "for a daily quota to reset) and run the eval again. The last error:",
            "",
            "~~~~~~text",
            stopped["message"],
            "~~~~~~",
        ]
    out += [
        "",
        "Rates show hits/trials (rate, Wilson 95% interval). The Wilson intervals treat every trial as independent, "
        "but repeats of a task aren't: the task matters more than the repeat. To compare the arms, quote the "
        "paired comparison by task below.",
        "",
    ]
    out += ["## Summary", "", "| | " + " | ".join(arms) + " |", "|---|" + "---|" * len(arms)]
    s = summary["arms"]
    rows = [
        ("Runs", lambda a: _rate(s[a]["runs"], s[a]["scored"])),
        ("Behaves", lambda a: _rate(s[a]["behaves"], s[a]["scored"])),
        ("Runs, first attempt", lambda a: _rate(s[a]["runs_first"], s[a]["scored_first"])),
        ("Behaves, first attempt", lambda a: _rate(s[a]["behaves_first"], s[a]["scored_first"])),
        (f"Too slow (timed out, or over {budget:g} s)", lambda a: _rate(s[a]["too_slow"], s[a]["scored"])),
        (f"Behaves within {budget:g} s", lambda a: _rate(s[a]["behaves_in_budget"], s[a]["scored"])),
        ("Simulation time of a run that ran (median)", lambda a: _num(s[a]["run_seconds_median"], "{:.1f} s")),
        ("Steps per second (median)", lambda a: _num(s[a]["steps_per_second_median"], "{:,.0f}")),
        ("Attempts per trial (mean)", lambda a: _num(s[a]["attempts_mean"], "{:.2f}")),
        ("Tokens per trial (in / out, mean)", lambda a: _tokens(s[a])),
        ("Model time per trial (mean)", lambda a: _num(s[a]["model_seconds_mean"], "{:.1f} s")),
        ("Wall time per trial (mean)", lambda a: _num(s[a]["seconds_mean"], "{:.1f} s")),
        ("Cut short by the provider, harness or Ctrl-C (not scored)", lambda a: str(s[a]["infra_errors"])),
        ("Tool errors (chaox, compiler or engine broke)", lambda a: str(s[a]["tool_errors"])),
    ]
    for label, cell in rows:
        out.append(f"| {label} | " + " | ".join(cell(a) for a in arms) + " |")

    if "paired" in summary:
        a, b = arms
        out += ["", f"## Paired by task ({b} − {a})", ""]
        out += [
            "Each task's rate in one arm minus the other, averaged over tasks: the number to quote when comparing "
            "the arms. The interval is a t-interval over tasks; the sign test counts tasks that got better or worse.",
            "",
        ]
        out += ["| Measure | Tasks | Mean difference | 95% interval | Sign test |", "|---|---|---|---|---|"]
        for key, label in (("behaves", "Behaves"), ("behaves_first", "Behaves, first attempt"), ("runs", "Runs")):
            p = summary["paired"][key]
            if "mean" not in p:
                continue
            ci = f"{_pp(p['ci95'][0])} to {_pp(p['ci95'][1])}" if "ci95" in p else "-"
            sign = p["sign"]
            test = f"{sign['better']} better, {sign['worse']} worse, {sign['ties']} tied"
            if "p" in sign:
                test += f" (p = {sign['p']:.3g})"
            out.append(f"| {label} | {p['tasks']} | {_pp(p['mean'])} | {ci} | {test} |")

    out += [
        "",
        "## By difficulty",
        "",
        "| Difficulty | " + " | ".join(f"{a} runs | {a} behaves" for a in arms) + " |",
        "|---|" + "---|---|" * len(arms),
    ]
    for difficulty, by_arm in summary["by_difficulty"].items():
        cells = " | ".join(
            f"{_rate(by_arm[a]['runs'], by_arm[a]['scored'])} | {_rate(by_arm[a]['behaves'], by_arm[a]['scored'])}"
            for a in arms
        )
        out.append(f"| {difficulty} | {cells} |")

    out += [
        "",
        "## By task",
        "",
        "| Task | Difficulty | Arm | Runs | Behaves | Runs@1 | Behaves@1 | Too slow | Steps/s | Attempts | "
        "Tokens in / out | Time |",
        "|---|---|---|---|---|---|---|---|---|---|---|---|",
    ]
    difficulty_of = {t.task: t.difficulty for t in trials}
    for task, by_arm in summary["by_task"].items():
        for arm in arms:
            x = by_arm[arm]
            if not x["trials"]:
                continue
            out.append(
                f"| {task} | {difficulty_of[task]} | {arm} | {_rate(x['runs'], x['scored'])} | "
                f"{_rate(x['behaves'], x['scored'])} | {_rate(x['runs_first'], x['scored_first'])} | "
                f"{_rate(x['behaves_first'], x['scored_first'])} | {_rate(x['too_slow'], x['scored'])} | "
                f"{_num(x['steps_per_second_median'], '{:,.0f}')} | {_num(x['attempts_mean'], '{:.2f}')} | "
                f"{_tokens(x)} | {_num(x['seconds_mean'], '{:.0f} s')} |"
            )

    failed = [t for t in trials if not t.behaves_in_budget]
    out += ["", "## Trials that didn't behave (or were too slow)", ""]
    if not failed:
        out.append("None.")
    else:
        out += ["| Task | Arm | Repeat | Attempts | Why | Transcript |", "|---|---|---|---|---|---|"]
        for t in sorted(failed, key=lambda t: (t.task, t.arm, t.repeat)):
            why = t.reason() or f"too slow: {t.run_seconds:g} s of simulation (budget {budget:g} s)"
            why = why.replace("|", "\\|").replace("\n", " ")
            if len(why) > 300:
                why = why[:297] + "..."
            link = f"[transcript](trials/{t.task}/{t.arm}-r{t.repeat}/transcript.md)"
            out.append(f"| {t.task} | {t.arm} | {t.repeat} | {len(t.attempts)} | {why} | {link} |")

    out += ["", "## Settings", "", "```json", json.dumps(config, indent=2, sort_keys=True, default=str), "```", ""]
    return "\n".join(out)
