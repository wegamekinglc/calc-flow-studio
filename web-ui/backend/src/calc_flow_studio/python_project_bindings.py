"""Resolve data schemas and keep connector configuration outside Python drafts."""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any

from calc_flow import ProjectDocument

from calc_flow_studio.models import RunOptions
from calc_flow_studio.run_manager import (
    _ARROW_TYPES,
    RunManagerError,
    _decode_source,
    _input_contracts,
)

_TYPE_NAMES = {data_type: name for name, data_type in _ARROW_TYPES.items()}
_PARQUET_FORMAT = {"name": "parquet", "version": "1"}
_FILE_CONNECTOR = {
    "provider": "calc-flow-connectors",
    "name": "file",
    "version": "2.0.0",
}
_MARKET_VALUE_NAMES = {
    "input": "trade_flows",
    "left": "market_quotes",
}


@dataclass(frozen=True, slots=True)
class InputTable:
    binding: str
    schema: list[dict[str, Any]]
    event_time: str | None
    sequence_by: tuple[str, ...]


def _batch_schema(source: dict, options: RunOptions) -> list[dict[str, Any]]:
    try:
        table, _, _ = _decode_source(
            source["format"], source["data"], max_bytes=options.max_input_bytes
        )
    except RunManagerError as error:
        raise ValueError(f"Input {source['input']!r}: {error}") from error
    fields = []
    for field in table.schema:
        name = _TYPE_NAMES.get(field.type)
        if name is None:
            raise ValueError(
                f"Input {source['input']!r} field {field.name!r} has an unsupported "
                f"Arrow type {field.type}. Configure its type on the input port."
            )
        fields.append(
            {"name": field.name, "data_type": name, "nullable": field.nullable}
        )
    return fields


def _logical_name(binding: str, known: set[str], *, market_value: bool) -> str:
    if binding.startswith("python_input_") and binding.endswith(".input"):
        return binding.removeprefix("python_input_").removesuffix(".input")
    if market_value and binding in _MARKET_VALUE_NAMES:
        return _MARKET_VALUE_NAMES[binding]
    logical = binding.removesuffix(".input")
    return binding if logical in known else logical


def _single_input_alias(graph: dict) -> str | None:
    connected = {edge["target_node"] for edge in graph.get("edges", [])}
    names = [
        node["id"].removeprefix("python_input_")
        for node in graph["nodes"]
        if node["id"].startswith("python_input_") and node["id"] not in connected
    ]
    return names[0] if len(names) == 1 else None


def input_tables(project: dict) -> dict[str, InputTable]:
    """Read declared schemas, with bounded inference from saved batch fixtures."""
    streaming = project["runtime"]["mode"] == "stream"
    collection, key = ("sources", "binding") if streaming else ("data_sources", "input")
    configured = project.get(collection, [])
    known = {source[key] for source in configured}
    contracts = _input_contracts(ProjectDocument.model_validate(project))
    market_value = re.fullmatch(r"market_value_[0-9a-f]{32}", project["id"]) is not None
    single_alias = _single_input_alias(project["graph"]) if known == {"input"} else None
    options = RunOptions.model_validate(
        {} if streaming else project["runtime"].get("options", {})
    )
    tables = {}
    for source in configured:
        binding = source[key]
        logical = single_alias or _logical_name(
            binding, known, market_value=market_value
        )
        if logical in tables:
            raise ValueError(f"Project contains duplicate Python input {logical!r}.")
        contract = contracts.get(binding, {})
        if contract.get("kind", "table") != "table":
            raise ValueError(
                f"Input {binding!r} must be a table for Python calculations."
            )
        schema = (source.get("schema", []) if streaming else []) or contract.get(
            "schema", []
        )
        if not schema and not streaming:
            schema = _batch_schema(source, options)
        if not schema:
            raise ValueError(
                f"Configure a schema for input {binding!r} in the project."
            )
        fields = {field["name"] for field in schema}
        event_time = (source.get("watermark") or {}).get("column")
        if event_time not in fields:
            event_time = "event_time" if "event_time" in fields else None
        sequence_by = ("sequence",) if "sequence" in fields else ()
        tables[logical] = InputTable(binding, schema, event_time, sequence_by)
    return tables


def _sink_format(sink: dict, output_format: str | None) -> dict | None:
    configured = sink.get("format")
    if output_format is None:
        return configured
    if sink["connector"] == _FILE_CONNECTOR:
        if output_format != "parquet":
            raise ValueError("The native file sink writes Parquet output.")
        return _PARQUET_FORMAT
    if configured is None or configured["name"] != output_format:
        raise ValueError(
            f"Configure format {output_format!r} for sink {sink['binding']!r} "
            "in the project."
        )
    return configured


def _stream_sinks(project: dict, outputs: dict[str, str | None]) -> list[dict]:
    existing = {sink["binding"]: sink for sink in project.get("sinks", [])}
    bindings = {}
    for name, output_format in outputs.items():
        qualified = f"{name}.output"
        binding = "output" if len(outputs) == 1 else qualified
        sink = existing.get(qualified) or existing.get(binding)
        if sink is None and len(outputs) == len(existing) == 1:
            sink = next(iter(existing.values()))
        if sink is None:
            raise ValueError(
                f"Configure a stream sink for Python output {name!r} in the project."
            )
        bindings[sink["binding"]] = {
            **sink,
            "binding": binding,
            "format": _sink_format(sink, output_format),
        }
    unused = existing.keys() - bindings.keys()
    if unused:
        raise ValueError(
            "Remove or rebind stream sinks with no Python output: "
            f"{', '.join(sorted(unused))}."
        )
    return list(bindings.values())


def rebind_project(
    project: dict,
    graph: dict,
    sources: dict[str, str],
    outputs: dict[str, str | None],
) -> dict:
    """Move configured input and output bindings to the compiled graph."""
    streaming = project["runtime"]["mode"] == "stream"
    collection, key = ("sources", "binding") if streaming else ("data_sources", "input")
    configured = project.get(collection, [])
    unused = {source[key] for source in configured} - sources.keys()
    if unused:
        raise ValueError(
            "Python calculation must use the configured inputs: "
            f"{', '.join(sorted(unused))}."
        )
    result = {
        **project,
        "graph": {**project["graph"], "nodes": graph["nodes"], "edges": graph["edges"]},
        collection: [{**source, key: sources[source[key]]} for source in configured],
    }
    if streaming:
        result["sinks"] = _stream_sinks(project, outputs)
    return result
