"""Build the preset strategy valuation project for either execution mode."""

from __future__ import annotations

import re
from base64 import b64encode
from pathlib import Path
from typing import Literal
from uuid import uuid4

import pyarrow as pa
import pyarrow.parquet as pq
from calc_flow import ProjectDocument

_DATA_DIRECTORY = Path(__file__).resolve().with_name("example_data")
_INITIAL_POSITIONS = _DATA_DIRECTORY / "initial_positions.parquet"
_QUOTES = _DATA_DIRECTORY / "market_quotes"
_TRADES = _DATA_DIRECTORY / "trade_flows"
_TIMESTAMP = "timestamp[us, UTC]"
_FILE_CONNECTOR = {
    "provider": "calc-flow-connectors",
    "name": "file",
    "version": "2.0.0",
}
_PARQUET_FORMAT = {"name": "parquet", "version": "1"}
_MARKET_VALUE = """
SELECT *, position * price_cents * contract_multiplier AS market_value_cents
FROM input
"""
_SQL_TRADE_DELTAS = """
SELECT contract, event_time, sequence, quantity_delta,
       SUM(quantity_delta) OVER (
           PARTITION BY contract ORDER BY event_time, sequence
           ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
       ) AS cumulative_trade_delta
FROM input
"""


def load_initial_positions() -> tuple[tuple[str, int], ...]:
    """Read the opening cross-section without a timestamp or trade sequence."""
    snapshot = pq.read_table(_INITIAL_POSITIONS, partitioning=None)
    return tuple(
        (row["contract"], row["initial_position"]) for row in snapshot.to_pylist()
    )


def apply_initial_positions_sql(positions: tuple[tuple[str, int], ...]) -> str:
    """Embed the finite lookup in data-only SQL so a saved project carries it."""
    if len({contract for contract, _ in positions}) != len(positions):
        raise ValueError("The initial positions snapshot must have unique contracts.")
    rows = [
        "('{}', CAST({} AS BIGINT))".format(contract.replace("'", "''"), position)
        for contract, position in positions
    ]
    snapshot = (
        "VALUES " + ",\n           ".join(rows)
        if rows
        else "SELECT CAST(NULL AS VARCHAR), CAST(NULL AS BIGINT) WHERE FALSE"
    )
    return f"""\
-- Cross-sectional lookup loaded from initial_positions.parquet.
WITH initial_positions(contract, initial_position) AS (
    {snapshot}
), aligned AS (
    SELECT quote__event_time AS valuation_time, quote__contract AS contract,
           COALESCE(initial_position, CAST(0 AS BIGINT)) AS initial_position,
           COALESCE(trade__cumulative_trade_delta, CAST(0 AS BIGINT))
               AS cumulative_trade_delta,
           quote__price_cents AS price_cents,
           quote__contract_multiplier AS contract_multiplier
    FROM input LEFT JOIN initial_positions
        ON quote__contract = initial_positions.contract
)
SELECT valuation_time, contract, initial_position, cumulative_trade_delta,
       initial_position + cumulative_trade_delta AS position,
       price_cents, contract_multiplier
FROM aligned
"""


def _field(name: str, data_type: str, *, nullable: bool = False) -> dict:
    return {"name": name, "data_type": data_type, "nullable": nullable}


_IDENTITY = (
    _field("contract", "string"),
    _field("event_time", _TIMESTAMP),
    _field("sequence", "int64"),
)
_QUOTE_SCHEMA = (
    *_IDENTITY,
    _field("price_cents", "int64"),
    _field("contract_multiplier", "int64"),
)
_TRADE_SCHEMA = (*_IDENTITY, _field("quantity_delta", "int64"))
_TRADE_DELTA_SCHEMA = (
    *_TRADE_SCHEMA,
    _field("cumulative_trade_delta", "int64", nullable=True),
)
_ASOF_SCHEMA = tuple(
    _field(
        f"{prefix}__{field['name']}",
        field["data_type"],
        nullable=prefix == "trade" or field["nullable"],
    )
    for prefix, schema in (("quote", _QUOTE_SCHEMA), ("trade", _TRADE_DELTA_SCHEMA))
    for field in schema
)
_VALUATION_INPUT_SCHEMA = (
    _field("valuation_time", _TIMESTAMP),
    _field("contract", "string"),
    _field("initial_position", "int64"),
    _field("cumulative_trade_delta", "int64"),
    _field("position", "int64"),
    *_QUOTE_SCHEMA[-2:],
)
_MARK_SCHEMA = (
    *_VALUATION_INPUT_SCHEMA,
    _field("market_value_cents", "int64"),
)
_WINDOW_SCHEMA = (
    _field("window_start", _TIMESTAMP),
    _field("window_end", _TIMESTAMP),
    _field("strategy_market_value_cents", "int64", nullable=True),
)
_SOURCES = (
    ("input", _TRADES, _TRADE_SCHEMA),
    ("left", _QUOTES, _QUOTE_SCHEMA),
)
_OUTPUTS = ("contract_market_value", "strategy_market_value")


def _port(name: str, schema: tuple[dict, ...]) -> dict:
    return {"name": name, "kind": "table", "required": True, "schema": list(schema)}


def _node(
    node_id: str,
    operator: dict,
    position: tuple[int, int],
    inputs: dict[str, tuple[dict, ...]],
    output: tuple[dict, ...] | None = None,
) -> dict:
    return {
        "id": node_id,
        "operator": operator,
        "input_ports": [_port(name, schema) for name, schema in inputs.items()],
        "output_ports": [] if output is None else [_port("output", output)],
        "position": {"x": position[0], "y": position[1]},
    }


def _sql(query: str) -> dict:
    return {"kind": "sql", "query": query.strip(), "aliases": ["input"]}


def _edge(source: str, target: str, port: str = "input") -> dict:
    return {"source_node": source, "target_node": target, "target_port": port}


def _graph(mode: Literal["batch", "stream"]) -> dict:
    streaming = mode == "stream"
    trade_delta_operator = (
        {
            "kind": "rolling",
            "spec": {
                "configuration_version": 1,
                "state_layout_version": 4,
                "partition_by": ["contract"],
                "event_time": "event_time",
                "sequence_by": ["sequence"],
                "outputs": [
                    {
                        "kind": "cumulative_sum",
                        "primitive_version": 1,
                        "input": "quantity_delta",
                        "output": "cumulative_trade_delta",
                        "min_periods": 1,
                    }
                ],
                "allowed_lateness_micros": 0,
                "late_policy": {"kind": "error", "scope": "envelope"},
                "value_policy": "stateful_numeric_v1",
            },
        }
        if streaming
        else _sql(_SQL_TRADE_DELTAS)
    )
    asof_identity = {
        "keys": ["contract"],
        "event_time": "event_time",
        "sequence_by": ["sequence"],
    }
    asof_operator = {
        "kind": "stream_asof_join",
        "spec": {
            "left": {**asof_identity, "prefix": "quote"},
            "right": {**asof_identity, "prefix": "trade"},
            "tolerance_micros": 86_400_000_000,
            "limits": {"max_state_rows": 10_000, "max_state_bytes": 16_777_216},
            "late_policy": "error",
        },
    }
    nodes = [
        _node(
            "positions",
            trade_delta_operator,
            (80, 100),
            {"input": _TRADE_SCHEMA},
            _TRADE_DELTA_SCHEMA,
        ),
        _node(
            "asof_join",
            asof_operator,
            (330, 100),
            {"left": _QUOTE_SCHEMA, "right": _TRADE_DELTA_SCHEMA},
            _ASOF_SCHEMA,
        ),
        _node(
            "apply_initial_positions",
            _sql(apply_initial_positions_sql(load_initial_positions())),
            (580, 100),
            {"input": _ASOF_SCHEMA},
            _VALUATION_INPUT_SCHEMA,
        ),
        _node(
            "mark_to_market",
            _sql(_MARKET_VALUE),
            (830, 100),
            {"input": _VALUATION_INPUT_SCHEMA},
            _MARK_SCHEMA,
        ),
        _node(
            "contract_market_value",
            _sql("SELECT * FROM input"),
            (1080, 30),
            {"input": _MARK_SCHEMA},
        ),
    ]
    edges = [
        _edge("positions", "asof_join", "right"),
        _edge("asof_join", "apply_initial_positions"),
        _edge("apply_initial_positions", "mark_to_market"),
        _edge("mark_to_market", "contract_market_value"),
    ]
    if streaming:
        window = {
            "kind": "window",
            "spec": {
                "event_time_column": "valuation_time",
                "group_by": [],
                "geometry": {"kind": "tumbling", "size_micros": 1},
                "aggregates": [
                    {
                        "function": "sum",
                        "column": "market_value_cents",
                        "output": "strategy_market_value_cents",
                    }
                ],
            },
        }
        nodes.extend(
            [
                _node(
                    "total_by_instant",
                    window,
                    (1080, 200),
                    {"input": _MARK_SCHEMA},
                    _WINDOW_SCHEMA,
                ),
                _node(
                    "strategy_market_value",
                    _sql(
                        "SELECT window_start AS valuation_time, "
                        "strategy_market_value_cents FROM input"
                    ),
                    (1330, 200),
                    {"input": _WINDOW_SCHEMA},
                ),
            ]
        )
        edges.extend(
            [
                _edge("mark_to_market", "total_by_instant"),
                _edge("total_by_instant", "strategy_market_value"),
            ]
        )
    else:
        nodes.append(
            _node(
                "strategy_market_value",
                _sql("""
                    SELECT valuation_time,
                           SUM(market_value_cents) AS strategy_market_value_cents
                    FROM input
                    GROUP BY valuation_time
                    ORDER BY valuation_time
                """),
                (1080, 200),
                {"input": _MARK_SCHEMA},
            )
        )
        edges.append(_edge("mark_to_market", "strategy_market_value"))
    return {"name": "strategy-market-value", "nodes": nodes, "edges": edges}


def example_tables() -> dict[Path, pa.Table]:
    """The finite inputs used by the calculation and the sample catalog."""
    return {
        path: pq.read_table(path, partitioning=None)
        for path in (_QUOTES, _TRADES, _INITIAL_POSITIONS)
    }


def encode_example_table(table: pa.Table) -> str:
    """Keep the catalog and the project-v3 example byte-identical for lineage."""
    buffer = pa.BufferOutputStream()
    with pa.ipc.new_stream(buffer, table.schema) as writer:
        writer.write_table(table)
    return b64encode(buffer.getvalue()).decode("ascii")


def _batch_source(binding: str, path: Path) -> dict:
    return {
        "id": path.name,
        "input": binding,
        "format": "arrow_ipc",
        "data": encode_example_table(pq.read_table(path, partitioning=None)),
    }


def _stream_source(binding: str, path: Path, schema: tuple[dict, ...]) -> dict:
    return {
        "binding": binding,
        "connector": _FILE_CONNECTOR,
        "format": _PARQUET_FORMAT,
        "options": {"path": str(path), "format": "parquet", "max_batch_rows": 2},
        "schema": list(schema),
        "watermark": {
            "policy": "bounded_out_of_orderness",
            "column": "event_time",
            "delay_ms": 1,
            "emit_interval_ms": 1,
        },
    }


def is_market_value_replay(document: dict) -> bool:
    """Recognize a Stream preset still replaying its two packaged input files."""
    if re.fullmatch(r"market_value_[0-9a-f]{32}", document["id"]) is None:
        return False
    sources = document.get("sources", [])
    return (
        document["runtime"]["mode"] == "stream"
        and len(sources) == 2
        and all(
            source["connector"] == _FILE_CONNECTOR
            and isinstance(source["options"].get("path"), str)
            for source in sources
        )
        and {source["options"].get("path") for source in sources}
        == {str(_QUOTES), str(_TRADES)}
    )


def isolate_market_value_outputs(document: dict, job_id: str) -> None:
    """Point a single replay at fresh file destinations without editing the project."""
    for sink in document.get("sinks", []):
        path = sink["options"].get("path")
        if sink["connector"] == _FILE_CONNECTOR and isinstance(path, str):
            sink["options"]["path"] = str(Path(path) / "runs" / job_id)


def market_value_example(
    mode: Literal["batch", "stream"], output_directory: Path
) -> ProjectDocument:
    """Create an editable project from the bundled strategy input fixtures."""
    project_id = f"market_value_{uuid4().hex}"
    engine = "Streaming" if mode == "stream" else "SQL (batch)"
    document = {
        "format_version": 3,
        "id": project_id,
        "name": f"Strategy market value · {engine}",
        "description": (
            "Load initial positions from a Parquet cross-section. Replay market "
            "quotes and trade flows as independent event streams. Backward ASOF JOIN "
            "matches each quote to the cumulative trade delta at or before its time. "
            "Add that delta to the initial position for the contract. "
            "Signed position × price in cents × contract multiplier gives the "
            "contract market value. The sum across contracts gives the strategy total."
        ),
        "graph": _graph(mode),
        "runtime": {
            "mode": mode,
            "options": {"checkpoint_interval_ms": 4_500} if mode == "stream" else {},
        },
    }
    if mode == "stream":
        root = output_directory.resolve() / project_id
        document["sources"] = [_stream_source(*source) for source in _SOURCES]
        document["sinks"] = [
            {
                "binding": f"{name}.output",
                "connector": _FILE_CONNECTOR,
                "format": _PARQUET_FORMAT,
                "options": {"path": str(root), "output": name},
                "delivery": "at_least_once",
            }
            for name in _OUTPUTS
        ]
        document["state"] = {"root": str(root / "state"), "retention": 3}
    else:
        document["data_sources"] = [
            _batch_source(binding, path) for binding, path, _ in _SOURCES
        ]
    return ProjectDocument.model_validate(document)
