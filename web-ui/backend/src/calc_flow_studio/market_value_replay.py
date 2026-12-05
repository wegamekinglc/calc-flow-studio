"""Pace the shipped Parquet replay while preserving native stream checkpoints."""

from __future__ import annotations

import asyncio
import json
import os
import shutil
from datetime import timedelta
from hashlib import sha256
from io import BytesIO
from pathlib import Path

import pyarrow.parquet as pq
from calc_flow import (
    Batch,
    BoundedOutOfOrderness,
    Cursor,
    Data,
    DeliveryGuarantee,
    EdgeBudget,
    ManagedCheckpointRuntime,
    NativeWatermarkCapability,
    ReplayPositioning,
    Runtime,
    SinkBinding,
    SinkRecovery,
    SourceBinding,
    SourceBoundedness,
    SourceCapabilities,
    SourceDeliveryCapability,
    StreamingRunner,
    StreamRequirements,
    StreamRuntimeConfig,
)

from calc_flow_studio.market_value_evidence import (
    MAX_EPOCHS,
    MAX_PART_BYTES,
    MAX_PARTS,
    CommittedEpoch,
    CommittedPart,
    ReplayEvidence,
)
from calc_flow_studio.market_value_example import is_market_value_replay
from calc_flow_studio.output_preview import _committed_parts, parquet_sinks

_REPLAY_SEGMENT_SECONDS = 2.0


class ReplayCapture:
    def __init__(self) -> None:
        self.eof: set[str] = set()
        self.commits: dict[str, dict[int, CommittedEpoch]] = {}

    def evidence(self, job_id: str) -> ReplayEvidence | None:
        if len(self.eof) != 2:
            return None
        return ReplayEvidence(
            job_id,
            {
                binding: tuple(epochs[number] for number in sorted(epochs))
                for binding, epochs in self.commits.items()
            },
        )


class _ParquetReplay:
    def __init__(
        self, directory: Path, binding: str, capture: ReplayCapture | None
    ) -> None:
        self._binding = binding
        self._capture = capture
        parts = [part.read_bytes() for part in sorted(directory.glob("*.parquet"))]
        self._tables = tuple(pq.ParquetFile(BytesIO(part)).read() for part in parts)
        self._snapshot = sha256(
            b"".join(sha256(part).digest() for part in parts)
        ).hexdigest()
        self._offset = 0
        self._next_at = 0.0

    def capabilities(self) -> SourceCapabilities:
        return SourceCapabilities(
            ReplayPositioning.EXACT_PAUSE_REPORT_AND_SEEK,
            SourceDeliveryCapability.LOSSLESS,
            max_batch_rows=max(table.num_rows for table in self._tables),
            max_batch_bytes=max(table.nbytes for table in self._tables),
            schema=self._tables[0].schema,
            native_watermarks=NativeWatermarkCapability.NEVER_EMITS,
            boundedness=SourceBoundedness.BOUNDED,
        )

    async def open(self, cursor: Cursor | None) -> None:
        if self._capture is not None:
            self._capture.eof.discard(self._binding)
        if cursor is None:
            self._offset = 0
        else:
            offset = cursor.payload["offset"]
            if (
                cursor.payload.get("snapshot") != self._snapshot
                or type(offset) is not int
                or not 0 <= offset <= len(self._tables)
            ):
                raise ValueError(
                    "The bundled Parquet replay does not match its checkpoint."
                )
            self._offset = offset
        self._next_at = asyncio.get_running_loop().time() + _REPLAY_SEGMENT_SECONDS

    async def next(self) -> Data | None:
        if self._offset == len(self._tables):
            if self._capture is not None:
                self._capture.eof.add(self._binding)
            return None
        loop = asyncio.get_running_loop()
        await asyncio.sleep(max(0, self._next_at - loop.time()))
        batch = Batch.from_pyarrow(self._tables[self._offset])
        self._offset += 1
        self._next_at = loop.time() + _REPLAY_SEGMENT_SECONDS
        return Data(
            batch,
            Cursor(
                self._offset.to_bytes(8, "big"),
                {"offset": self._offset, "snapshot": self._snapshot},
            ),
        )

    async def close(self) -> None:
        pass


def _sync_directory(path: Path) -> None:
    if hasattr(os, "O_DIRECTORY"):
        fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


class _ReplayParquetSink:
    """Publish the native file sink's epoch layout from a Python-owned graph."""

    def __init__(
        self, directory: Path, binding: str, capture: ReplayCapture | None
    ) -> None:
        self._binding = binding
        self._capture = capture
        self._written: list[CommittedPart] = []
        self._directory = directory
        self._staging = directory / ".staging"
        self._epoch = 0
        self._parts: list[str] = []
        self._rows = 0

    def _stage(self, epoch: int) -> Path:
        return self._staging / f"epoch={epoch}"

    async def open(self) -> None:
        if self._staging.resolve() != self._staging:
            raise ValueError("The replay output directory cannot be a symbolic link.")
        self._staging.mkdir(parents=True, exist_ok=True)

    async def begin_epoch(self, epoch: int) -> None:
        stage = self._stage(epoch)
        if stage.exists():
            shutil.rmtree(stage)
        stage.mkdir()
        self._epoch = epoch
        self._parts = []
        self._written = []
        self._rows = 0

    async def write(self, batch: Batch) -> None:
        table = batch.to_pyarrow()
        name = f"part-{len(self._parts):04}.parquet"
        with (self._stage(self._epoch) / name).open("x+b") as output:
            pq.write_table(table, output)
            output.flush()
            os.fsync(output.fileno())
            if self._capture is not None:
                if len(self._written) >= MAX_PARTS or output.tell() > MAX_PART_BYTES:
                    raise ValueError("Example output exceeds the part evidence limit")
                output.seek(0)
                self._written.append(
                    CommittedPart(
                        name, table.num_rows, sha256(output.read()).hexdigest()
                    )
                )
        self._parts.append(name)
        self._rows += table.num_rows

    async def pre_commit(self, epoch: int) -> dict:
        stage = self._stage(epoch)
        manifest = {
            "epoch": epoch,
            "output": self._directory.name,
            "rows": self._rows,
            "parts": self._parts.copy(),
        }
        with (stage / "manifest.json").open("x", encoding="utf-8") as output:
            json.dump(manifest, output)
            output.flush()
            os.fsync(output.fileno())
        _sync_directory(stage)
        return manifest

    async def commit(self, epoch: int, pre_commit: dict) -> None:
        stage = self._stage(epoch)
        final = self._directory / f"epoch={epoch}"
        written = final if final.exists() else stage
        rows, parts = _committed_parts(written, epoch, self._directory.name)
        if pre_commit != {
            "epoch": epoch,
            "output": self._directory.name,
            "rows": rows,
            "parts": [part.name for part in parts],
        } or {path.name for path in written.iterdir()} != {
            "manifest.json",
            *(part.name for part in parts),
        }:
            raise ValueError(
                f"Replay output for epoch {epoch} does not match its checkpoint."
            )
        if written == stage:
            stage.rename(final)
        # A previous attempt may have renamed the epoch before either sync failed.
        _sync_directory(self._staging)
        _sync_directory(self._directory)
        if self._capture is not None:
            commits = self._capture.commits.setdefault(self._binding, {})
            existing = commits.get(epoch)
            if existing is not None and written == final:
                if rows != existing.rows or tuple(part.name for part in parts) != tuple(
                    part.name for part in existing.parts
                ):
                    raise ValueError("Conflicting example commit evidence")
                return
            if (
                epoch > MAX_EPOCHS
                or self._epoch != epoch
                or (
                    tuple(part.name for part in self._written)
                    != tuple(part.name for part in parts)
                )
            ):
                raise ValueError("Missing or oversized example commit evidence")
            record = CommittedEpoch(epoch, rows, tuple(self._written))
            if commits.setdefault(epoch, record) != record:
                raise ValueError("Conflicting example commit evidence")

    async def abort(self, epoch: int, pre_commit: dict | None) -> None:
        stage = self._stage(epoch)
        if stage.exists():
            shutil.rmtree(stage)

    async def recover(self, recovery: SinkRecovery) -> None:
        if recovery.pre_commit:
            await self.commit(recovery.epoch, dict(recovery.pre_commit))
        elif (
            self._stage(recovery.epoch).exists()
            or (self._directory / f"epoch={recovery.epoch}").exists()
        ):
            raise ValueError(
                f"Replay epoch {recovery.epoch} has no checkpoint evidence."
            )

    async def close(self) -> None:
        pass


def market_value_replay_runner(
    project_json: str, capture: ReplayCapture | None = None
) -> StreamingRunner | None:
    """Use the paced host bindings only for the built-in Parquet example."""
    project = json.loads(project_json)
    if not is_market_value_replay(project):
        return None
    sources = project["sources"]
    for source in sources:
        if (
            source["options"]
            != {
                "path": source["options"]["path"],
                "format": "parquet",
                "max_batch_rows": 2,
            }
            or source["watermark"]["policy"] != "bounded_out_of_orderness"
        ):
            return None
    if any(
        sink.get("format") != {"name": "parquet", "version": "1"}
        or set(sink["options"]) != {"path", "output"}
        for sink in project["sinks"]
    ):
        return None
    output_targets = parquet_sinks(project)
    if not output_targets or len({sink.directory for sink in output_targets}) != len(
        project["sinks"]
    ):
        return None

    source_bindings = {}
    for source in sources:
        watermark = source["watermark"]
        idle_timeout = watermark.get("idle_timeout_ms")
        source_bindings[source["binding"]] = SourceBinding(
            _ParquetReplay(Path(source["options"]["path"]), source["binding"], capture),
            watermark_policy=BoundedOutOfOrderness(
                watermark["column"],
                timedelta(milliseconds=watermark["delay_ms"]),
                timedelta(milliseconds=watermark["emit_interval_ms"]),
                timedelta(milliseconds=idle_timeout)
                if idle_timeout is not None
                else None,
            ),
        )
    sinks = {
        sink.binding: [
            SinkBinding.transactional(
                f"market-value-replay-{index}",
                _ReplayParquetSink(sink.directory, sink.binding, capture),
            )
        ]
        for index, sink in enumerate(output_targets)
    }
    requirements = StreamRequirements(
        {
            sink["binding"]: DeliveryGuarantee(sink["delivery"])
            for sink in project["sinks"]
        }
    )
    graph_only = {**project, "sources": [], "sinks": []}
    plan = Runtime()._compile_stream_graph_project(
        json.dumps(graph_only), requirements=requirements
    )
    options = project["runtime"]["options"]
    return StreamingRunner(
        plan,
        source_bindings,
        sinks,
        ManagedCheckpointRuntime(project["state"]["root"]),
        config=StreamRuntimeConfig(
            checkpoint_interval=timedelta(
                milliseconds=options["checkpoint_interval_ms"]
            ),
            edge_budget=EdgeBudget(
                options["max_batch_rows"], options["max_batch_bytes"]
            ),
            retained_epochs=project["state"]["retention"],
        ),
    )
