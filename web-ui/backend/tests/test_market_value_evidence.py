from __future__ import annotations

import asyncio
from dataclasses import replace
from pathlib import Path

import pyarrow as pa
import pytest
from calc_flow import Batch

from calc_flow_studio.market_value_comparison import (
    MarketValueComparisonRun,
    compare_market_values,
)
from calc_flow_studio.market_value_evidence import (
    ReplayEvidence,
    verified_rows,
    verify_replay_outputs,
)
from calc_flow_studio.market_value_replay import ReplayCapture, _ReplayParquetSink
from calc_flow_studio.output_preview import ParquetSink, read_parquet_sink

_CONTRACTS = "contract_market_value.output"
_STRATEGY = "strategy_market_value.output"


def test_unreadable_early_commit_is_incomplete_even_if_visible_rows_match(
    tmp_path: Path,
) -> None:
    directory = tmp_path / "contract_market_value"
    target = ParquetSink(_CONTRACTS, directory)
    capture = ReplayCapture()
    sink = _ReplayParquetSink(directory, _CONTRACTS, capture)
    contracts = tuple(
        {
            "valuation_time": f"2026-01-01T09:00:0{second}+00:00",
            "contract": contract,
            "market_value_cents": 4_000,
        }
        for second in range(1, 5)
        for contract in ("ALPHA", "BETA")
    )
    strategy = tuple(
        {
            "valuation_time": f"2026-01-01T09:00:0{second}+00:00",
            "strategy_market_value_cents": 8_000,
        }
        for second in range(1, 5)
    )
    batch = {_CONTRACTS: contracts, _STRATEGY: strategy}

    async def commit_epochs() -> None:
        await sink.open()
        for epoch in range(1, 19):
            await sink.begin_epoch(epoch)
            if epoch == 1:
                extra = {**contracts[0], "contract": "EXTRA"}
                await sink.write(Batch.from_pyarrow(pa.Table.from_pylist([extra])))
            elif epoch == 18:
                await sink.write(
                    Batch.from_pyarrow(pa.Table.from_pylist(list(contracts)))
                )
            transaction = await sink.pre_commit(epoch)
            await sink.commit(epoch, transaction)

    asyncio.run(commit_epochs())
    epochs = tuple(capture.commits[_CONTRACTS].values())
    assert epochs[1].rows == 0 and not epochs[1].parts
    ids = MarketValueComparisonRun(preview_id="batch", job_id="stream")
    full = verified_rows(target, epochs, 18)
    compared = compare_market_values(
        ids, batch, {_CONTRACTS: full, _STRATEGY: strategy}, {}
    )
    assert compared.status == "different"
    assert compared.tables[0].differences[0].change == "extra"

    untracked = directory / "epoch=2" / "part-0042.parquet"
    untracked.touch()
    with pytest.raises(ValueError, match="Unexpected committed output"):
        verified_rows(target, epochs, 18)
    untracked.unlink()
    conflict = replace(epochs[0], rows=epochs[0].rows + 1)
    with pytest.raises(ValueError, match="does not match"):
        verified_rows(target, (conflict, *epochs[1:]), 18)

    (directory / "epoch=1" / "part-0000.parquet").unlink()
    visible = read_parquet_sink(target, 18, max_rows=100, max_bytes=16_384)
    assert visible is not None and not visible.truncated and visible.rows == contracts
    with pytest.raises(OSError):
        verified_rows(target, epochs, 18)
    evidence = ReplayEvidence(ids.job_id, {_CONTRACTS: epochs})
    stream, errors = verify_replay_outputs((target,), evidence, 18)
    compared = compare_market_values(
        ids, batch, {**stream, _STRATEGY: strategy}, errors
    )
    assert compared.status == "incomplete"
    assert compared.tables[0].reason == errors[_CONTRACTS]
    assert compared.tables[1].stream_complete
    assert not any(table.differences for table in compared.tables)


def test_complete_tables_report_missing_duplicate_and_exact_amount_differences() -> (
    None
):
    ids = MarketValueComparisonRun(preview_id="batch", job_id="stream")
    rows = tuple(
        {
            "valuation_time": f"2026-01-01T09:00:0{second}+00:00",
            "strategy_market_value_cents": 2**53 + second,
        }
        for second in range(1, 5)
    )
    changed_amount = {**rows[2], "strategy_market_value_cents": 2**53 + 4}
    batch = {_CONTRACTS: (), _STRATEGY: rows}
    stream = {_CONTRACTS: (), _STRATEGY: (rows[0], rows[0], changed_amount, rows[3])}
    compared = compare_market_values(ids, batch, stream, {})
    assert compared.status == "different"
    differences = compared.tables[1].differences
    assert [difference.change for difference in differences] == [
        "duplicate",
        "missing",
        "amount",
    ]
    assert differences[-1].batch_cents == str(2**53 + 3)
    assert differences[-1].stream_cents == str(2**53 + 4)
