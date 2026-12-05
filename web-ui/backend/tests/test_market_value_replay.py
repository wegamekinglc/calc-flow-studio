from __future__ import annotations

import asyncio
import errno
import json
import multiprocessing
import os
from pathlib import Path

import pyarrow as pa
import pytest
from calc_flow import Batch

from calc_flow_studio import market_value_replay
from calc_flow_studio.market_value_example import market_value_example
from calc_flow_studio.output_preview import parquet_sinks, read_parquet_sink


def _exit_during_checkpoint(
    project_json: str, output: Path, retry_before_exit: bool
) -> None:
    sync_directory = market_value_replay._sync_directory
    commit = market_value_replay._ReplayParquetSink.commit
    replay_next = market_value_replay._ParquetReplay.next
    market_value_replay._REPLAY_SEGMENT_SECONDS = 0.05

    def fail_output_sync(path: Path) -> None:
        if path == output:
            raise OSError(errno.EIO, "injected directory sync failure")
        sync_directory(path)

    async def fault_then_exit(sink, epoch, manifest) -> None:
        if sink._directory != output:
            await commit(sink, epoch, manifest)
            return
        market_value_replay._sync_directory = fail_output_sync
        try:
            await commit(sink, epoch, manifest)
        except OSError as error:
            assert error.errno == errno.EIO
        else:
            raise AssertionError("Expected directory sync to fail after rename")
        finally:
            market_value_replay._sync_directory = sync_directory

        if retry_before_exit:
            await commit(sink, epoch, manifest)
        # The runtime has yet to record that the sink commit returned.
        os._exit(73)

    async def hold_third_segment(source):
        if source._offset == 2:
            await asyncio.Event().wait()
        return await replay_next(source)

    market_value_replay._ReplayParquetSink.commit = fault_then_exit
    market_value_replay._ParquetReplay.next = hold_third_segment

    async def exercise() -> None:
        runner = market_value_replay.market_value_replay_runner(project_json)
        assert runner is not None
        job = await runner.start_async()
        while not all(
            sink["delivered_rows"] for sink in job.status()["sinks"].values()
        ):
            assert job.status()["state"] == "running"
            await asyncio.sleep(0.02)
        await job.trigger_checkpoint_async()
        raise AssertionError("Expected the checkpoint process to exit")

    asyncio.run(asyncio.wait_for(exercise(), timeout=10))


@pytest.mark.parametrize("retry_before_exit", [False, True])
def test_paced_replay_recovers_after_directory_sync_failure_and_process_exit(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, retry_before_exit: bool
) -> None:
    if not hasattr(os, "O_DIRECTORY"):
        pytest.skip("directory fsync is unavailable")
    try:
        market_value_replay._sync_directory(tmp_path)
    except OSError as error:
        if error.errno in {errno.EINVAL, errno.ENOTSUP}:
            pytest.skip("filesystem does not support directory fsync")
        raise

    project = market_value_example("stream", tmp_path)
    project_json = project.canonical_json()
    target = next(
        sink
        for sink in parquet_sinks(project.root)
        if sink.directory.name == "strategy_market_value"
    )
    process = multiprocessing.get_context("spawn").Process(
        target=_exit_during_checkpoint,
        args=(project_json, target.directory, retry_before_exit),
    )
    process.start()
    try:
        process.join(timeout=15)
        assert process.exitcode == 73
    finally:
        if process.is_alive():
            process.kill()
            process.join()
        process.close()

    [existing_part] = target.directory.glob("epoch=*/part-*.parquet")
    original_data = existing_part.read_bytes()
    state = Path(project.root["state"]["root"])
    [pending_checkpoint] = state.rglob("epoch-*.json")
    sync_directory = market_value_replay._sync_directory
    synced: list[Path] = []

    def record_sync(path: Path) -> None:
        sync_directory(path)
        synced.append(path)

    monkeypatch.setattr(market_value_replay, "_sync_directory", record_sync)
    monkeypatch.setattr(market_value_replay, "_REPLAY_SEGMENT_SECONDS", 0.05)

    async def restart() -> None:
        runner = market_value_replay.market_value_replay_runner(project_json)
        assert runner is not None
        job = await runner.start_async()
        assert target.directory in synced
        assert target.directory / ".staging" in synced
        assert existing_part.read_bytes() == original_data
        recovered = await job.wait_async()
        assert recovered.state == "completed"
        assert recovered.completed_epoch is not None
        assert pending_checkpoint.is_file()
        preview = read_parquet_sink(
            target, recovered.completed_epoch, max_rows=20, max_bytes=16_384
        )
        assert preview is not None
        assert [row["strategy_market_value_cents"] for row in preview.rows] == [
            25_000,
            20_500,
            24_000,
            33_000,
        ]

    asyncio.run(asyncio.wait_for(restart(), timeout=10))


@pytest.mark.parametrize("directory_name", [".staging", "result"])
def test_replay_commit_retries_directory_sync_after_rename(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, directory_name: str
) -> None:
    output = tmp_path / "result"
    capture = market_value_replay.ReplayCapture()
    sink = market_value_replay._ReplayParquetSink(output, "result", capture)
    sync_directory = market_value_replay._sync_directory
    synced: list[Path] = []

    def fail_once(path: Path) -> None:
        if path.name == directory_name and path not in synced:
            synced.append(path)
            raise OSError(errno.EIO, "injected directory sync failure")
        sync_directory(path)
        synced.append(path)

    async def exercise() -> None:
        await sink.open()
        await sink.begin_epoch(1)
        await sink.write(Batch.from_pyarrow(pa.table({"value": [1]})))
        manifest = await sink.pre_commit(1)
        monkeypatch.setattr(market_value_replay, "_sync_directory", fail_once)

        with pytest.raises(OSError, match="injected directory sync failure"):
            await sink.commit(1, manifest)
        assert (output / "epoch=1").is_dir()
        assert not capture.commits

        before_retry = len(synced)
        await sink.commit(1, manifest)
        assert synced[before_retry:] == [output / ".staging", output]
        assert capture.commits["result"][1].rows == 1

    asyncio.run(exercise())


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
