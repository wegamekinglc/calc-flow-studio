from __future__ import annotations

import asyncio
import json
from pathlib import Path

import pytest

from calc_flow_studio import market_value_replay
from calc_flow_studio.market_value_example import market_value_example
from calc_flow_studio.output_preview import parquet_sinks, read_parquet_sink


def test_paced_replay_cancels_during_input_and_keeps_checkpoint(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = market_value_example("stream", tmp_path)
    targets = {sink.directory.name: sink for sink in parquet_sinks(project.root)}
    monkeypatch.setattr(market_value_replay, "_REPLAY_SEGMENT_SECONDS", 0.05)
    native_next = market_value_replay._ParquetReplay.next

    async def exercise() -> None:
        release_input = asyncio.Event()

        async def hold_third_segment(source):
            if source._offset == 2:
                await release_input.wait()
            return await native_next(source)

        monkeypatch.setattr(
            market_value_replay._ParquetReplay, "next", hold_third_segment
        )
        runner = market_value_replay.market_value_replay_runner(
            project.canonical_json()
        )
        assert runner is not None
        job = await runner.start_async()
        while not all(
            sink["delivered_rows"] for sink in job.status()["sinks"].values()
        ):
            assert job.status()["state"] == "running"
            await asyncio.sleep(0.02)
        epoch = await job.trigger_checkpoint_async()
        outcome = await job.cancel_async()
        assert outcome.state == "cancelled"
        assert outcome.completed_epoch == epoch
        total = read_parquet_sink(
            targets["strategy_market_value"], epoch, max_rows=20, max_bytes=16_384
        )
        assert total is not None
        assert [row["strategy_market_value_cents"] for row in total.rows] == [25_000]

        release_input.set()
        recovered_runner = market_value_replay.market_value_replay_runner(
            project.canonical_json()
        )
        assert recovered_runner is not None
        recovered_job = await recovered_runner.start_async()
        recovered = await recovered_job.wait_async()
        assert recovered.state == "completed"
        assert recovered.completed_epoch is not None
        total = read_parquet_sink(
            targets["strategy_market_value"],
            recovered.completed_epoch,
            max_rows=20,
            max_bytes=16_384,
        )
        assert total is not None
        assert [row["strategy_market_value_cents"] for row in total.rows] == [
            25_000,
            20_500,
            24_000,
            33_000,
        ]

    asyncio.run(asyncio.wait_for(exercise(), timeout=10))


def test_paced_replay_leaves_edited_source_options_to_native_connector(
    tmp_path: Path,
) -> None:
    project = market_value_example("stream", tmp_path)
    document = project.root
    document["sources"][0]["options"]["max_batch_rows"] = 1
    assert market_value_replay.market_value_replay_runner(json.dumps(document)) is None
