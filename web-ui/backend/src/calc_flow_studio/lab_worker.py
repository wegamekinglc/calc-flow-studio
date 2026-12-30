"""Infer and materialize a schema in a short-lived, memory-limited process."""

from __future__ import annotations

import sys
from base64 import b64encode

import pyarrow as pa

from calc_flow_studio.lab_models import LabField, SourceDraft, SourceSample
from calc_flow_studio.output_preview import json_safe
from calc_flow_studio.parquet_worker_limits import apply_memory_limit
from calc_flow_studio.run_manager import _ARROW_TYPES, _decode_source


def infer_type(dtype: pa.DataType) -> str:
    for name, arrow in _ARROW_TYPES.items():
        if dtype == arrow:
            return name
    if pa.types.is_timestamp(dtype):
        return "timestamp[us, UTC]" if dtype.tz else "timestamp[us]"
    return "string"


def convert(draft: SourceDraft, *, preview_rows: int = 20) -> SourceSample:
    fields = draft.fields
    for field in fields:
        if field.data_type not in _ARROW_TYPES:
            raise ValueError(f"不支持的类型 {field.data_type}")
    if draft.kind == "stream":
        if not fields:
            raise ValueError("请至少定义一个流式字段")
        return SourceSample(fields=fields, rows=[], total=None, ipc="")
    table, _, _ = _decode_source(
        draft.format,
        draft.content,
        max_bytes=10 * 1024 * 1024,
        use_threads=False,
        record_limits=(100_000, 128),
    )
    if table.num_rows > 100000 or not 0 < table.num_columns <= 128:
        raise ValueError("每个数据源支持 1–128 列，最多 100,000 行")
    if not fields:
        fields = [
            LabField(
                name=f.name,
                data_type=infer_type(f.type),
                nullable=f.nullable,
                role="value",
                description="",
            )
            for f in table.schema
        ]
        if len(set(table.column_names)) != table.num_columns:
            raise ValueError("存在重复字段")
    if len(fields) != table.num_columns:
        raise ValueError("字段数量和原始数据不一致，请重新推断")
    arrays = []
    schema = []
    for column, field in zip(table.columns, fields, strict=True):
        dtype = _ARROW_TYPES[field.data_type]
        if not field.nullable and column.null_count:
            raise ValueError(f"{field.name} 有 {column.null_count} 个空值")
        try:
            arrays.append(column.cast(dtype, safe=True))
        except pa.ArrowException as error:
            raise ValueError(f"{field.name} 无法转换为 {dtype} · {error}") from error
        schema.append(pa.field(field.name, dtype, nullable=field.nullable))
    table = pa.Table.from_arrays(arrays, schema=pa.schema(schema))
    buffer = pa.BufferOutputStream()
    with pa.ipc.new_file(buffer, table.schema) as writer:
        writer.write_table(table)
    if buffer.tell() > 6 * 1024 * 1024:
        raise ValueError("转换后的 Arrow 文件超过 6 MiB")
    rows = json_safe(table.slice(0, preview_rows).to_pylist(), lossless_integers=True)
    return SourceSample(
        fields=fields,
        rows=rows,
        total=table.num_rows,
        ipc=b64encode(buffer.getvalue()).decode("ascii"),
    )


if __name__ == "__main__":
    pa.set_cpu_count(1)
    pa.set_io_thread_count(1)
    apply_memory_limit()
    try:
        sample = convert(SourceDraft.model_validate_json(sys.stdin.buffer.read()))
        sys.stdout.buffer.write(sample.model_dump_json().encode())
    except (
        RuntimeError,
        ValueError,
        TypeError,
        pa.ArrowException,
        OverflowError,
    ) as exc:
        sys.stdout.buffer.write(str(exc)[:1000].encode())
        sys.exit(2)
