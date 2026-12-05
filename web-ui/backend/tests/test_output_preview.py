import json
from pathlib import Path

import pyarrow as pa
import pyarrow.parquet as pq

from calc_flow_studio.output_preview import (
    ParquetSink,
    parquet_sinks,
    read_parquet_sink,
)


def _commit(root: Path, epoch: int, *parts: list[str]) -> Path:
    directory = root / f"epoch={epoch}"
    directory.mkdir(parents=True)
    names = []
    for index, values in enumerate(parts):
        name = f"part-{index:04}.parquet"
        pq.write_table(pa.table({"value": values}), directory / name)
        names.append(name)
    (directory / "manifest.json").write_text(
        json.dumps(
            {
                "epoch": epoch,
                "output": "result",
                "rows": sum(map(len, parts)),
                "parts": names,
            }
        ),
        encoding="utf-8",
    )
    return directory


def test_parquet_targets_capture_submitted_binding_and_destination(tmp_path: Path):
    options = {"path": str(tmp_path), "output": "result"}
    document = {
        "sinks": [
            {
                "binding": "marked_market_value",
                "connector": {
                    "name": "file",
                    "provider": "calc-flow-connectors",
                    "version": "2.0.0",
                },
                "options": options,
            },
            {
                "binding": "external",
                "connector": {
                    "name": "kafka",
                    "provider": "calc-flow-connectors",
                    "version": "2.0.0",
                },
                "options": options,
            },
        ]
    }
    captured = parquet_sinks(document)
    options["output"] = "../other"

    assert captured == (ParquetSink("marked_market_value", tmp_path / "result"),)
    assert parquet_sinks(document) == ()


def test_preview_uses_complete_checkpoint_epochs_and_manifests(tmp_path: Path):
    root = tmp_path / "result"
    _commit(root, 1, ["one"], ["two"])
    _commit(root, 2, ["three"])
    _commit(root, 3)
    incomplete = _commit(root, 4, ["removed"])
    (incomplete / "part-0000.parquet").unlink()
    _commit(root / ".staging", 5, ["staged"])
    _commit(root, 6, ["future"])

    preview = read_parquet_sink(
        ParquetSink("market_value", root), 5, max_rows=100, max_bytes=4096
    )

    assert preview is not None
    assert preview.rows == ({"value": "one"}, {"value": "two"}, {"value": "three"})
    assert preview.total_rows == 3
    assert not preview.truncated
    assert preview.metadata == {"first_epoch": 1, "last_epoch": 2}


def test_preview_caps_rows_and_bytes_without_changing_total(tmp_path: Path):
    root = tmp_path / "result"
    _commit(root, 1, ["old"])
    _commit(root, 2, ["new", "large" * 100])
    sink = ParquetSink("market_value", root)

    row_limited = read_parquet_sink(sink, 2, max_rows=1, max_bytes=512)
    byte_limited = read_parquet_sink(sink, 2, max_rows=100, max_bytes=128)

    for preview in (row_limited, byte_limited):
        assert preview is not None
        assert preview.rows == ({"value": "new"},)
        assert preview.total_rows == 3
        assert preview.truncated
