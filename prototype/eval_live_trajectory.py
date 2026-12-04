"""Run MOSS trajectory evaluations against a scripted or live chat provider."""

from __future__ import annotations

import argparse
import asyncio
from collections import defaultdict
from datetime import datetime, timezone
from inspect import isawaitable
import json
from math import ceil
from pathlib import Path
import re
from statistics import fmean
from time import perf_counter
from traceback import extract_tb
from urllib.parse import urlsplit

from testkit.live_trajectory_runtime import (
    OFFLINE_ROUTING_PROFILE,
    MockHermes,
    isolated_session,
    provider_settings,
    restrict_network,
    safe_report_value,
)
from testkit.live_trajectory_tasks import check_read_only_trace, durable_task_state


RUNS = Path(__file__).resolve().parent / "runs"


async def _run_task(session, task):
    if task.setup is not None:
        prepared = task.setup(session)
        if isawaitable(prepared):
            await prepared
    initial = durable_task_state(session) if task.read_only else None
    if task.scenario is None:
        outcomes = []
        for turn in task.turns:
            prompt = turn.prompt(session) if callable(turn.prompt) else turn.prompt
            actions = turn.actions(session) if callable(turn.actions) else turn.actions
            outcomes.append(await session.turn(prompt, actions, turn.response, owner=turn.owner, **turn.options))
    else:
        outcomes = await task.scenario(session)
    if initial is not None:
        final = durable_task_state(session)
        changed = [table for table, data in initial.items() if final[table] != data]
        assert not changed, f"Read-only task changed durable tables: {changed}"
        check_read_only_trace(outcomes)
    graded = task.grade(session, outcomes)
    if isawaitable(graded):
        await graded


def _estimated_tokens(frames, outputs):
    # Offline fixtures have no provider tokenizer. Count UTF-8 bytes using a stable approximation.
    total = 0
    for (messages, tools, required), response in zip(frames, outputs):
        raw = json.dumps([messages, tools, required, response], ensure_ascii=False, separators=(",", ":"))
        total += ceil(len(raw.encode("utf-8")) / 4)
    return total


def _trajectory(session):
    turns = []
    hallucinations = []
    total_tokens = 0
    for obs, outputs in session.observations:
        if violation := obs.unsupported_action():
            hallucinations.append(violation)
        token_usage = obs.row.get("token_usage", {})
        total_tokens += _estimated_tokens(obs.frames, outputs) if session.offline else int(token_usage.get("total", 0))
        turns.append({
            "user": obs.row["user"], "owner": obs.row["owner_code"], "reply": obs.reply,
            "model_requests": [{"messages": messages, "tools": tools, "required_tool": required, "output": output}
                               for (messages, tools, required), output in zip(obs.frames, outputs)],
            "tool_trace": obs.row.get("tool_trace", []), "trace": obs.row.get("trace", {}),
            "token_usage": token_usage,
        })
    if session.state.get("hallucination"):
        hallucinations.append("unsupported_fact")
    return turns, hallucinations, total_tokens


async def _trial(task, run_index, args, mock, settings, network_attempts, task_fixtures):
    started = perf_counter()
    error = ""
    previous_attempts = len(network_attempts)
    async with isolated_session(mock, args.mode, args.provider, settings) as session:
        try:
            with task_fixtures(session, task):
                await _run_task(session, task)
        except Exception as exc:
            location = extract_tb(exc.__traceback__)[-1]
            error = f"{type(exc).__name__} at {Path(location.filename).name}:{location.lineno}: {exc or location.line}"
        turns, hallucinations, tokens = _trajectory(session)
        if unexpected := network_attempts[previous_attempts:]:
            error = f"Unexpected network destinations {unexpected}. {error}".strip()
        return safe_report_value({
            "trial": run_index, "passed": not (error or hallucinations), "error": error,
            "hallucinations": hallucinations, "tokens": tokens,
            "latency_ms": round((perf_counter() - started) * 1000, 2),
            "turns": turns, "http": session.http_transcript, "hermes": session.hermes_requests,
            "ground_truth": session.state_evidence,
        })


def _metrics(tasks):
    trials = [trial for task in tasks for trial in task["trials"]]
    total = len(tasks)
    passed = sum(any(trial["passed"] for trial in task["trials"]) for task in tasks)
    passed_every_time = sum(all(trial["passed"] for trial in task["trials"]) for task in tasks)
    latencies = sorted(trial["latency_ms"] for trial in trials)
    return {
        "passed": passed, "total": total, "trials": len(trials),
        "pass_at_k": passed / total, "pass_pow_k": passed_every_time / total,
        "hallucination_rate": sum(bool(trial["hallucinations"]) for trial in trials) / len(trials),
        "avg_tokens": round(fmean(trial["tokens"] for trial in trials), 1),
        "p50_ms": latencies[ceil(0.50 * len(latencies)) - 1], "p95_ms": latencies[ceil(0.95 * len(latencies)) - 1],
    }


async def run_evaluation(args):
    from testkit.live_trajectory_tasks import TASKS, task_fixtures

    started = perf_counter()
    settings = provider_settings(args.mode, args.provider)
    cloud = settings[2].get(args.provider)
    provider_host = urlsplit(cloud.url).hostname if cloud else None
    tasks = []
    categories = defaultdict(list)
    with restrict_network(provider_host) as network_attempts:
        async with MockHermes().running() as mock:
            for task in TASKS[:args.limit]:
                results = [await _trial(task, i + 1, args, mock, settings, network_attempts, task_fixtures) for i in range(args.k)]
                row = {"id": task.id, "category": task.category, "trials": results}
                tasks.append(row)
                categories[task.category].append(row)
                for trial in results:
                    if not trial["passed"]:
                        reason = trial["error"] or f"unsupported claims {trial['hallucinations']}"
                        print(f"[FAIL] {task.id} trial {trial['trial']}: {reason}", flush=True)
    return {
        "mode": args.mode, "provider": "ModelScript" if args.mode == "offline" else args.provider,
        "routing_profile": OFFLINE_ROUTING_PROFILE if args.mode == "offline" else args.provider,
        "tag": args.tag, "k": args.k,
        "elapsed_s": round(perf_counter() - started, 3),
        "tokens_source": "estimated" if args.mode == "offline" else "provider_reported",
        **_metrics(tasks), "categories": {name: _metrics(rows) for name, rows in categories.items()},
        "tasks": tasks,
    }


def _write_reports(result):
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    directory = RUNS / f"live-eval-{result['mode']}-{result['tag']}-{stamp}"
    directory.mkdir(parents=True)
    (directory / "report.json").write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    k = result["k"]
    lines = [
        "# MOSS trajectory evaluation", "",
        f"Mode `{result['mode']}` · provider `{result['provider']}` · routing `{result['routing_profile']}` · "
        f"{result['elapsed_s']:.2f}s", "",
        f"{result['passed']}/{result['total']} tasks passed at least once. "
        f"Pass@{k} {result['pass_at_k']:.1%}, pass^{k} {result['pass_pow_k']:.1%}. "
        f"Unsupported claims in {result['hallucination_rate']:.1%} of trials.", "",
        f"Mean tokens per trial {result['avg_tokens']} ({result['tokens_source'].replace('_', ' ')}). "
        f"Latency p50 {result['p50_ms']} ms, p95 {result['p95_ms']} ms.", "",
        f"| Category | Tasks passed | Pass@{k} | Pass^{k} |", "| --- | ---: | ---: | ---: |",
    ]
    lines.extend(f"| {name} | {stats['passed']}/{stats['total']} | {stats['pass_at_k']:.1%} | {stats['pass_pow_k']:.1%} |"
                 for name, stats in result["categories"].items())
    failures = [task["id"] for task in result["tasks"] if not all(trial["passed"] for trial in task["trials"])]
    if failures:
        lines.extend(["", "Failed at least one trial", "", *(f"- `{name}`" for name in failures)])
    lines.extend(["", "[Trial transcripts](report.json)", "",
                  "[Anthropic agent evaluations](https://www.anthropic.com/research/demystifying-evals-for-ai-agents) · "
                  "[Sierra τ-bench](https://arxiv.org/abs/2406.12045)", ""])
    (directory / "summary.md").write_text("\n".join(lines), encoding="utf-8")
    return directory


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--mode", choices=("offline", "live"), default="offline")
    parser.add_argument("--provider", choices=("aliyun", "deepseek", "kimi", "local"), default="aliyun",
                        help="Live chat provider. Offline uses ModelScript with the aliyun routing profile.")
    parser.add_argument("--k", type=int, default=1, help="Independent attempts per task")
    parser.add_argument("--limit", type=int, default=50, help="Maximum number of tasks to run")
    parser.add_argument("--tag", default="v111")
    args = parser.parse_args(argv)
    if args.k < 1 or args.limit < 1:
        parser.error("--k and --limit must be positive")
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,40}", args.tag):
        parser.error("--tag must be 1–40 letters, numbers, hyphens or underscores")
    try:
        result = asyncio.run(run_evaluation(args))
    except ValueError as exc:
        parser.exit(2, f"{exc}\n")
    directory = _write_reports(result)
    print(f"REPORT {directory / 'report.json'}")
    print(f"{result['passed']}/{result['total']} passed | pass@{args.k}={result['pass_at_k']:.3f} | "
          f"pass^{args.k}={result['pass_pow_k']:.3f} | hallucination_rate={result['hallucination_rate']:.3f} | "
          f"{result['elapsed_s']:.2f}s")
    return int(result["pass_at_k"] < 1.0)


if __name__ == "__main__":
    raise SystemExit(main())
