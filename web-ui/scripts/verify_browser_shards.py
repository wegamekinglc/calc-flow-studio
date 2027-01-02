"""Check the two Playwright jobs against unsharded discovery at the same revision."""

from __future__ import annotations

import json
import sys
from collections.abc import Iterator
from pathlib import Path


def cases(report: dict) -> Iterator[tuple[str, dict]]:
    for suite in report.get("suites", []):
        for spec in suite["specs"]:
            for test in spec["tests"]:
                yield spec["id"], test
        yield from cases(suite)


def verify(inventory: dict, shards: list[dict]) -> None:
    if (
        inventory["errors"]
        or inventory["config"]["shard"] is not None
        or len(shards) != 2
    ):
        raise ValueError("expected unsharded discovery and two Playwright reports")
    expected = [(key, test["projectId"]) for key, test in cases(inventory)]
    if not expected or len(set(expected)) != len(expected):
        raise ValueError("empty or duplicate Playwright inventory")
    observed = []
    for number, shard in enumerate(shards, start=1):
        if shard["errors"] or shard["config"]["shard"] != {
            "current": number,
            "total": 2,
        }:
            raise ValueError(f"invalid Playwright shard {number}")
        for key, test in cases(shard):
            if (
                test["status"] not in {"expected", "flaky"}
                or not test["results"]
                or test["results"][-1]["status"] != "passed"
            ):
                raise ValueError(f"missing or unsuccessful Playwright result for {key}")
            observed.append((key, test["projectId"]))
    if sorted(expected) != sorted(observed):
        raise ValueError("missing, duplicate or unexpected Playwright cases")
    print(f"Verified {len(observed)} Playwright cases across both shards")


if __name__ == "__main__":
    inventory, *reports = [
        json.loads(Path(path).read_text(encoding="utf-8")) for path in sys.argv[1:]
    ]
    verify(inventory, reports)
