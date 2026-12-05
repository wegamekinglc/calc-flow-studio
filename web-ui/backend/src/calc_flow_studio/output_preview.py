from __future__ import annotations

import base64
import json
import math
import os
import stat
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import date, datetime, time
from decimal import Decimal
from enum import Enum
from io import BufferedReader, BytesIO
from pathlib import Path
from typing import Any

import pyarrow as pa
import pyarrow.parquet as pq
from pydantic import ValidationError

from calc_flow_studio.models import JSONValue, TableOutputPreview

_FILE_CONNECTOR = {
    "provider": "calc-flow-connectors",
    "name": "file",
    "version": "2.0.0",
}
_PREVIEW_EPOCHS = 16
_MAX_MANIFEST_BYTES = 256 * 1024
_MAX_PARQUET_FOOTER_BYTES = 256 * 1024
_MAX_ROW_GROUP_BYTES = 8 * 1024 * 1024
_MAX_SAFE_JSON_INTEGER = 2**53 - 1
_READ_ERRORS = (OSError, ValueError, pa.ArrowException, OverflowError, RecursionError)


def json_safe(value: Any, *, lossless_integers: bool = False) -> JSONValue:
    if lossless_integers and type(value) is int and abs(value) > _MAX_SAFE_JSON_INTEGER:
        return str(value)
    if value is None or type(value) in {bool, int, str}:
        return value
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, Decimal):
        return str(value)
    if isinstance(value, datetime | date | time):
        return value.isoformat()
    if isinstance(value, bytes):
        return base64.b64encode(value).decode("ascii")
    if isinstance(value, Enum):
        return json_safe(value.value, lossless_integers=lossless_integers)
    if isinstance(value, dict):
        return {
            str(key): json_safe(item, lossless_integers=lossless_integers)
            for key, item in value.items()
        }
    if isinstance(value, list | tuple):
        return [json_safe(item, lossless_integers=lossless_integers) for item in value]
    item = getattr(value, "item", None)
    if callable(item):
        return json_safe(item(), lossless_integers=lossless_integers)
    return str(value)


def schema_preview(schema: pa.Schema) -> list[dict[str, JSONValue]]:
    return [
        {"name": field.name, "type": str(field.type), "nullable": field.nullable}
        for field in schema
    ]


@dataclass(frozen=True, slots=True)
class ParquetSink:
    binding: str
    directory: Path


def parquet_sinks(document: dict[str, Any]) -> tuple[ParquetSink, ...]:
    """Capture only the native Parquet file sink destinations from the submission."""
    targets = []
    for sink in document.get("sinks", ()):
        if sink["connector"] != _FILE_CONNECTOR:
            continue
        options = sink.get("options", {})
        path, output = options.get("path"), options.get("output")
        if not (
            isinstance(path, str)
            and isinstance(output, str)
            and output not in {"", ".", ".."}
            and "/" not in output
            and "\\" not in output
            and Path(output).name == output
        ):
            continue
        try:
            directory = Path(path).resolve() / output
        except (OSError, ValueError, RuntimeError):
            continue
        targets.append(ParquetSink(sink["binding"], directory))
    return tuple(targets)


@contextmanager
def _open_regular_file(path: Path) -> Iterator[BufferedReader]:
    if not stat.S_ISREG(path.lstat().st_mode):
        raise OSError("expected a regular file")
    flags = (
        os.O_RDONLY
        | getattr(os, "O_BINARY", 0)
        | getattr(os, "O_NOFOLLOW", 0)
        | getattr(os, "O_NONBLOCK", 0)
    )
    with os.fdopen(os.open(path, flags), "rb") as file:
        if not stat.S_ISREG(os.fstat(file.fileno()).st_mode):
            raise OSError("expected a regular file")
        yield file


def _committed_parts(
    directory: Path, epoch: int, output: str
) -> tuple[int, tuple[Path, ...]]:
    if directory.resolve(strict=True) != directory:
        raise ValueError("unexpected sink directory path")
    with _open_regular_file(directory / "manifest.json") as file:
        data = file.read(_MAX_MANIFEST_BYTES + 1)
    if len(data) > _MAX_MANIFEST_BYTES:
        raise ValueError("sink manifest is too large")
    manifest = json.loads(data)
    if not isinstance(manifest, dict):
        raise ValueError("invalid sink manifest")
    number, rows, parts = (manifest.get(key) for key in ("epoch", "rows", "parts"))
    if (
        type(number) is not int
        or number != epoch
        or manifest.get("output") != output
        or type(rows) is not int
        or not 0 <= rows < 2**64
        or not isinstance(parts, list)
        or any(name != f"part-{index:04}.parquet" for index, name in enumerate(parts))
    ):
        raise ValueError("invalid sink manifest")
    paths = tuple(directory / name for name in parts)
    if any(not stat.S_ISREG(path.lstat().st_mode) for path in paths):
        raise ValueError("invalid Parquet part inventory")
    return rows, paths


def _preview_part(
    path: Path,
    rows: list[JSONValue],
    *,
    max_rows: int,
    max_bytes: int,
    include_schema: bool,
) -> tuple[pa.Schema, int]:
    with _open_regular_file(path) as file:
        return preview_parquet_part(
            file,
            rows,
            max_rows=max_rows,
            max_bytes=max_bytes,
            include_schema=include_schema,
            lossless_integers=True,
        )


def preview_parquet_part(
    file: BufferedReader | BytesIO,
    rows: list[JSONValue],
    *,
    max_rows: int,
    max_bytes: int,
    include_schema: bool,
    lossless_integers: bool = False,
) -> tuple[pa.Schema, int]:
    size = file.seek(-8, os.SEEK_END)
    footer = file.read(8)
    footer_bytes = int.from_bytes(footer[:4], "little")
    if footer[4:] != b"PAR1" or not 0 < footer_bytes <= min(
        size - 4, _MAX_PARQUET_FOOTER_BYTES
    ):
        raise ValueError("invalid or oversized Parquet footer")
    with pq.ParquetFile(
        file,
        thrift_string_size_limit=_MAX_PARQUET_FOOTER_BYTES,
        thrift_container_size_limit=_MAX_PARQUET_FOOTER_BYTES,
        arrow_extensions_enabled=False,
    ) as parquet:
        schema = parquet.schema_arrow
        if include_schema:
            max_bytes -= _json_byte_size(schema_preview(schema))
            if max_bytes < 0:
                raise ValueError("Parquet schema exceeds preview byte limit")
        for group in range(parquet.num_row_groups):
            if len(rows) >= max_rows or max_bytes <= 0:
                break
            if parquet.metadata.row_group(group).total_byte_size > _MAX_ROW_GROUP_BYTES:
                break
            for batch in parquet.iter_batches(
                row_groups=[group],
                batch_size=min(64, max_rows - len(rows)),
                use_threads=False,
            ):
                if batch.nbytes > _MAX_ROW_GROUP_BYTES:
                    return schema, 0
                for record in batch.to_pylist():
                    row = json_safe(record, lossless_integers=lossless_integers)
                    size = _json_byte_size(row) + 1
                    if size > max_bytes:
                        return schema, 0
                    rows.append(row)
                    max_bytes -= size
                    if len(rows) == max_rows:
                        return schema, max_bytes
        return schema, max_bytes


def _json_byte_size(value: object) -> int:
    return len(json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode())


def read_parquet_sink(
    sink: ParquetSink, completed_epoch: int, *, max_rows: int, max_bytes: int
) -> TableOutputPreview | None:
    """Preview bounded rows from the most recent completed checkpoint epochs."""
    schema = None
    total_rows = 0
    available: list[int] = []
    previews: list[list[JSONValue]] = []
    row_budget = max_rows
    for epoch in range(completed_epoch, max(0, completed_epoch - _PREVIEW_EPOCHS), -1):
        rows: list[JSONValue] = []
        remaining_bytes = max_bytes
        epoch_schema = schema
        try:
            count, parts = _committed_parts(
                sink.directory / f"epoch={epoch}", epoch, sink.directory.name
            )
            if count == 0:
                continue
            for part in parts:
                if epoch_schema is not None and (
                    len(rows) >= row_budget or remaining_bytes <= 0
                ):
                    break
                candidate, remaining_bytes = _preview_part(
                    part,
                    rows,
                    max_rows=row_budget,
                    max_bytes=remaining_bytes,
                    include_schema=epoch_schema is None,
                )
                if epoch_schema is not None and not epoch_schema.equals(candidate):
                    raise ValueError("Parquet part schema changed")
                epoch_schema = candidate
            if not parts or len(rows) > count:
                continue
        except _READ_ERRORS:
            continue
        schema = epoch_schema
        total_rows += count
        available.append(epoch)
        previews.append(rows)
        row_budget -= len(rows)
        max_bytes = remaining_bytes
    if schema is None:
        return None
    try:
        return TableOutputPreview.model_validate(
            {
                "schema": schema_preview(schema),
                "total_rows": total_rows,
                "truncated": total_rows > max_rows - row_budget,
                "rows": [row for rows in reversed(previews) for row in rows],
                "metadata": {"first_epoch": available[-1], "last_epoch": available[0]},
            }
        )
    except ValidationError:
        return None
