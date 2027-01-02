from __future__ import annotations

import unittest

from verify_browser_shards import verify


def report(shard: int | None, *ids: str) -> dict:
    return {
        "config": {"shard": {"current": shard, "total": 2} if shard else None},
        "errors": [],
        "suites": [
            {
                "specs": [],
                "suites": [
                    {
                        "specs": [
                            {
                                "id": name,
                                "tests": [
                                    {
                                        "projectId": "",
                                        "status": "expected" if shard else "skipped",
                                        "results": [{"status": "passed"}]
                                        if shard
                                        else [],
                                    }
                                ],
                            }
                            for name in ids
                        ]
                    }
                ],
            }
        ],
    }


class BrowserShardsTests(unittest.TestCase):
    def test_all_cases_run_once_with_existing_retry_policy(self):
        first = report(1, "a")
        test = first["suites"][0]["suites"][0]["specs"][0]["tests"][0]
        test.update(
            status="flaky", results=[{"status": "failed"}, {"status": "passed"}]
        )
        verify(report(None, "a", "b"), [first, report(2, "b")])

    def test_incomplete_or_invalid_reports_fail(self):
        for second in (
            report(2),
            report(2, "a", "b"),
            report(2, "c"),
            report(1, "b"),
            {**report(2, "b"), "errors": [{"message": "server failed"}]},
            {**report(None, "b"), "config": report(2)["config"]},
        ):
            with self.subTest(second=second), self.assertRaises(ValueError):
                verify(report(None, "a", "b"), [report(1, "a"), second])
