"""Convert a bounded browser upload to the existing Arrow IPC data source."""

from __future__ import annotations

import asyncio
import sys
from base64 import b64encode
from contextlib import suppress

import pyarrow as pa
import pyarrow.parquet as pq

from calc_flow_studio.models import StrictModel
from calc_flow_studio.output_preview import _MAX_PARQUET_FOOTER_BYTES
from calc_flow_studio.parquet_worker_limits import apply_memory_limit

MAX_PARQUET_UPLOAD_BYTES = 4 * 1024 * 1024
_MAX_DECODED_BYTES = 16 * 1024 * 1024
_MAX_IPC_BYTES = 6 * 1024 * 1024
_MAX_ROWS = 100_000
_MAX_COLUMNS = 128
_SAMPLE_ROWS = 8
_CONVERSION_SECONDS = 15
_LIMIT_SETUP_FAILED = 4


class ParquetImportLimit(ValueError):
    pass


class ParquetWorkerUnavailable(RuntimeError):
    pass


class ParquetImportErrorResponse(StrictModel):
    detail: str


class ParquetColumn(StrictModel):
    name: str
    type: str
    nullable: bool


class ParquetImportResponse(StrictModel):
    schema_fields: list[ParquetColumn]
    rows: list[list[str | None]]
    total_rows: int
    data: str


def convert_parquet(content: bytes) -> ParquetImportResponse:
    footer_size = int.from_bytes(content[-8:-4], "little")
    if (
        content[:4] != b"PAR1"
        or content[-4:] != b"PAR1"
        or not (0 < footer_size <= min(len(content) - 12, _MAX_PARQUET_FOOTER_BYTES))
    ):
        raise ValueError("Invalid or oversized Parquet footer")

    with pq.ParquetFile(
        pa.BufferReader(content),
        thrift_string_size_limit=_MAX_PARQUET_FOOTER_BYTES,
        thrift_container_size_limit=_MAX_PARQUET_FOOTER_BYTES,
        arrow_extensions_enabled=False,
        page_checksum_verification=True,
    ) as parquet:
        metadata = parquet.metadata
        if (
            metadata.num_rows > _MAX_ROWS
            or metadata.num_columns > _MAX_COLUMNS
            or sum(
                metadata.row_group(index).total_byte_size
                for index in range(metadata.num_row_groups)
            )
            > _MAX_DECODED_BYTES
        ):
            raise ParquetImportLimit("Parquet exceeds the decoded data limits")
        schema = parquet.schema_arrow
        if len(schema) > _MAX_COLUMNS:
            raise ParquetImportLimit("Parquet exceeds the column limit")

        stream = pa.BufferOutputStream()
        rows: list[list[str | None]] = []
        row_count = 0
        decoded_bytes = 0
        with pa.ipc.new_file(stream, schema) as writer:
            for batch in parquet.iter_batches(batch_size=64, use_threads=False):
                row_count += batch.num_rows
                decoded_bytes += batch.nbytes
                if decoded_bytes > _MAX_DECODED_BYTES or row_count > _MAX_ROWS:
                    raise ParquetImportLimit("Parquet exceeds the decoded data limits")
                writer.write_batch(batch)
                if stream.tell() > _MAX_IPC_BYTES:
                    raise ParquetImportLimit("Arrow IPC exceeds the 6 MiB output limit")
                for row in range(min(_SAMPLE_ROWS - len(rows), batch.num_rows)):
                    rows.append(
                        [
                            str(column[row])[:160] if column[row].is_valid else None
                            for column in batch.columns
                        ]
                    )
        if row_count != metadata.num_rows:
            raise ValueError("Parquet row count does not match its footer")
        if stream.tell() > _MAX_IPC_BYTES:
            raise ParquetImportLimit("Arrow IPC exceeds the 6 MiB output limit")
        return ParquetImportResponse(
            schema_fields=[
                ParquetColumn(
                    name=field.name, type=str(field.type), nullable=field.nullable
                )
                for field in schema
            ],
            rows=rows,
            total_rows=row_count,
            data=b64encode(stream.getvalue()).decode("ascii"),
        )


async def run_parquet_conversion(content: bytes) -> ParquetImportResponse:
    """Keep native decoding and its transient allocations outside the API process."""
    worker = await asyncio.create_subprocess_exec(
        sys.executable,
        "-m",
        __name__,
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
    )
    communication = asyncio.create_task(worker.communicate(content))
    try:
        async with asyncio.timeout(_CONVERSION_SECONDS):
            output, _ = await asyncio.shield(communication)
    finally:
        if worker.returncode is None:
            with suppress(ProcessLookupError):
                worker.kill()
        # Drain the subprocess pipes and reap it before returning the slot.
        await asyncio.gather(communication, return_exceptions=True)
        await worker.wait()
    if worker.returncode == _LIMIT_SETUP_FAILED:
        raise ParquetWorkerUnavailable("Could not secure the Parquet converter")
    if worker.returncode == 3:
        raise ParquetImportLimit(output.decode("utf-8"))
    if worker.returncode:
        raise ValueError("Parquet conversion worker did not complete")
    return ParquetImportResponse.model_validate_json(output)


def _worker_main() -> int:
    try:
        apply_memory_limit()
    except (AttributeError, OSError, ValueError):
        return _LIMIT_SETUP_FAILED

    content = sys.stdin.buffer.read(MAX_PARQUET_UPLOAD_BYTES + 1)
    try:
        if len(content) > MAX_PARQUET_UPLOAD_BYTES:
            raise ParquetImportLimit("Parquet exceeds the 4 MiB upload limit")
        output = convert_parquet(content)
    except (ParquetImportLimit, MemoryError) as error:
        message = str(error) or "Parquet decoder exceeded its memory limit"
        sys.stdout.buffer.write(message.encode("utf-8"))
        return 3
    except (pa.ArrowException, ValueError, OSError, OverflowError, RecursionError):
        return 2
    sys.stdout.buffer.write(output.model_dump_json().encode("utf-8"))
    return 0


if __name__ == "__main__":
    raise SystemExit(_worker_main())
