"""Record and verify the bounded output of a single managed example replay."""

from __future__ import annotations

import os
from dataclasses import dataclass
from hashlib import sha256
from io import BytesIO
from pathlib import Path

import pyarrow as pa

from calc_flow_studio.models import JSONValue
from calc_flow_studio.output_preview import (
    ParquetSink,
    _committed_parts,
    _open_regular_file,
    preview_parquet_part,
)

MAX_EPOCHS = 64
MAX_PARTS = 64
MAX_PART_BYTES = 512 * 1024
_MAX_SINK_BYTES = 2 * 1024 * 1024
_MAX_ROWS = 1000


@dataclass(frozen=True, slots=True)
class CommittedPart:
    name: str
    rows: int
    digest: str


@dataclass(frozen=True, slots=True)
class CommittedEpoch:
    number: int
    rows: int
    parts: tuple[CommittedPart, ...]


@dataclass(frozen=True, slots=True)
class ReplayEvidence:
    job_id: str
    bindings: dict[str, tuple[CommittedEpoch, ...]]


def _check_inventory(
    directory: Path, expected: set[str], *, allow_staging: bool = False
) -> None:
    if directory.resolve(strict=True) != directory:
        raise ValueError("Unexpected output directory")
    seen = set()
    with os.scandir(directory) as entries:
        for entry in entries:
            if allow_staging and entry.name == ".staging":
                if entry.is_dir(follow_symlinks=False):
                    continue
                raise ValueError("Unexpected staging directory")
            if entry.name not in expected:
                raise ValueError("Unexpected committed output entry")
            seen.add(entry.name)
    if seen != expected:
        raise ValueError("Missing committed output entry")


def verified_rows(
    sink: ParquetSink, epochs: tuple[CommittedEpoch, ...], completed_epoch: int
) -> tuple[JSONValue, ...]:
    if not 0 < completed_epoch <= MAX_EPOCHS or tuple(
        entry.number for entry in epochs
    ) != tuple(range(1, completed_epoch + 1)):
        raise ValueError("Incomplete epoch commit records")
    _check_inventory(
        sink.directory,
        {f"epoch={entry.number}" for entry in epochs},
        allow_staging=True,
    )
    records: list[JSONValue] = []
    remaining_bytes = _MAX_SINK_BYTES
    preview_bytes = MAX_PART_BYTES
    schema = None
    for epoch in epochs:
        directory = sink.directory / f"epoch={epoch.number}"
        count, paths = _committed_parts(directory, epoch.number, sink.directory.name)
        parts = epoch.parts
        if (
            count != epoch.rows
            or count != sum(part.rows for part in parts)
            or tuple(path.name for path in paths) != tuple(part.name for part in parts)
            or len(parts) > MAX_PARTS
            or len(records) + count > _MAX_ROWS
        ):
            raise ValueError("Committed epoch does not match the manifest")
        _check_inventory(directory, {"manifest.json", *(part.name for part in parts)})
        for path, part in zip(paths, parts, strict=True):
            limit = min(MAX_PART_BYTES, remaining_bytes)
            with _open_regular_file(path) as file:
                content = file.read(limit + 1)
            if len(content) > limit or sha256(content).hexdigest() != part.digest:
                raise ValueError(
                    "Committed Parquet part failed its checksum or size check"
                )
            remaining_bytes -= len(content)
            before = len(records)
            candidate, preview_bytes = preview_parquet_part(
                BytesIO(content),
                records,
                max_rows=before + part.rows + 1,
                max_bytes=preview_bytes,
                include_schema=schema is None,
            )
            if (
                preview_bytes <= 0
                or len(records) - before != part.rows
                or (schema is not None and not schema.equals(candidate))
            ):
                raise ValueError("Committed Parquet part could not be read completely")
            schema = candidate
    return tuple(records)


def verify_replay_outputs(
    sinks: tuple[ParquetSink, ...], evidence: ReplayEvidence | None, epoch: int
) -> tuple[dict[str, tuple[JSONValue, ...]], dict[str, str]]:
    stream_rows = {}
    errors = {}
    for sink in sinks:
        epochs = evidence.bindings.get(sink.binding) if evidence else None
        if epochs is None:
            errors[sink.binding] = "No replay commit evidence after both inputs ended"
            continue
        try:
            stream_rows[sink.binding] = verified_rows(sink, epochs, epoch)
        except (OSError, ValueError, pa.ArrowException, OverflowError, RecursionError):
            errors[sink.binding] = (
                "A committed epoch or Parquet part could not be verified"
            )
    return stream_rows, errors
