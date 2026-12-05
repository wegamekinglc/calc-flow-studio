"""Compare exact market-value amounts only after both result sets are complete."""

from __future__ import annotations

from collections import defaultdict
from typing import Literal

from calc_flow_studio.models import JSONValue, StrictModel

_TABLES = (
    ("contract_market_value.output", "market_value_cents", ("ALPHA", "BETA")),
    ("strategy_market_value.output", "strategy_market_value_cents", ()),
)
_TIMES = tuple(f"2026-01-01T09:00:0{second}+00:00" for second in range(1, 5))
type Key = tuple[str, ...]


class MarketValueComparisonRun(StrictModel):
    preview_id: str
    job_id: str


class MarketValueDifference(StrictModel):
    key: tuple[str, ...]
    change: Literal["missing", "extra", "duplicate", "amount"]
    side: Literal["batch", "stream"] | None = None
    batch_cents: str | None = None
    stream_cents: str | None = None


class MarketValueTable(StrictModel):
    binding: str
    batch_complete: bool
    stream_complete: bool
    batch_rows: int | None
    stream_rows: int | None
    reason: str | None = None
    differences: tuple[MarketValueDifference, ...] = ()


class MarketValueComparison(MarketValueComparisonRun):
    status: Literal["pending", "incomplete", "match", "different"]
    reason: str | None = None
    tables: tuple[MarketValueTable, ...] = ()
    final_strategy_cents: str | None = None


def _amounts(
    rows: tuple[JSONValue, ...] | None, amount_field: str, has_contract: bool
) -> dict[Key, list[int]] | None:
    if rows is None:
        return None
    values = defaultdict(list)
    for row in rows:
        if not isinstance(row, dict):
            return None
        time, amount = row.get("valuation_time"), row.get(amount_field)
        contract = row.get("contract")
        if (
            not isinstance(time, str)
            or type(amount) is not int
            or (has_contract and not isinstance(contract, str))
        ):
            return None
        key = (time, contract) if has_contract else (time,)
        values[key].append(amount)
    return dict(values)


def _diff_amounts(
    batch: dict[Key, list[int]], stream: dict[Key, list[int]], expected: set[Key]
) -> list[MarketValueDifference]:
    differences = []
    for key in sorted(expected | batch.keys() | stream.keys()):
        for side, rows in (("batch", batch), ("stream", stream)):
            count = len(rows.get(key, ()))
            if key in expected and count == 0:
                differences.append(
                    MarketValueDifference(key=key, change="missing", side=side)
                )
            if key not in expected and count:
                differences.append(
                    MarketValueDifference(key=key, change="extra", side=side)
                )
            if count > 1:
                differences.append(
                    MarketValueDifference(key=key, change="duplicate", side=side)
                )
        left, right = batch.get(key, []), stream.get(key, [])
        if len(left) == len(right) == 1 and left != right:
            differences.append(
                MarketValueDifference(
                    key=key,
                    change="amount",
                    batch_cents=str(left[0]),
                    stream_cents=str(right[0]),
                )
            )
    return differences


def compare_market_values(
    ids: MarketValueComparisonRun,
    batch: dict[str, tuple[JSONValue, ...]],
    stream: dict[str, tuple[JSONValue, ...]],
    stream_errors: dict[str, str],
) -> MarketValueComparison:
    tables = []
    indexed = []
    for binding, field, contracts in _TABLES:
        left = _amounts(batch.get(binding), field, bool(contracts))
        right = _amounts(stream.get(binding), field, bool(contracts))
        reason = stream_errors.get(binding)
        if left is None:
            reason = ". ".join(
                filter(None, ("Batch table is unavailable or truncated", reason))
            )
        if right is None and reason is None:
            reason = "Stream table is unavailable"
        tables.append(
            MarketValueTable(
                binding=binding,
                batch_complete=left is not None,
                stream_complete=right is not None,
                batch_rows=len(batch[binding]) if left is not None else None,
                stream_rows=len(stream[binding]) if right is not None else None,
                reason=reason,
            )
        )
        if left is not None and right is not None:
            expected = (
                {(time, contract) for time in _TIMES for contract in contracts}
                if contracts
                else {(time,) for time in _TIMES}
            )
            indexed.append((left, right, expected))
    if len(indexed) != len(tables):
        return MarketValueComparison(
            **ids.model_dump(), status="incomplete", tables=tables
        )
    compared = [
        table.model_copy(update={"differences": tuple(_diff_amounts(*amounts))})
        for table, amounts in zip(tables, indexed, strict=True)
    ]
    if any(table.differences for table in compared):
        return MarketValueComparison(
            **ids.model_dump(), status="different", tables=compared
        )
    strategy = indexed[-1][0]
    return MarketValueComparison(
        **ids.model_dump(),
        status="match",
        tables=compared,
        final_strategy_cents=str(strategy[(_TIMES[-1],)][0]),
    )
