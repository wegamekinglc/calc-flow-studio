from __future__ import annotations

from base64 import b64decode
from datetime import UTC, datetime
from pathlib import Path

import pyarrow as pa
import pyarrow.parquet as pq
from studio_client import TestClient

from calc_flow_studio.app import create_app
from calc_flow_studio.run_manager import RunManager


def test_parquet_import_preserves_arrow_values_and_bounds_requests(
    tmp_path: Path,
) -> None:
    table = pa.table(
        {
            "value": pa.array([2**53 + 1, None, *range(10)], type=pa.int64()),
            "ts": pa.array(
                [datetime(2026, 1, 1, tzinfo=UTC)] * 12,
                type=pa.timestamp("us", tz="UTC"),
            ),
        }
    )
    parquet = pa.BufferOutputStream()
    pq.write_table(table, parquet)
    path = "/api/v3/data-sources/parquet"
    app = create_app(
        project_directory=tmp_path, run_manager=RunManager(use_processes=False)
    )
    with TestClient(app) as client:
        assert client.post(path, headers={"X-Calc-Flow-Session": ""}).status_code == 403
        response = client.post(path, content=parquet.getvalue().to_pybytes())
        assert response.status_code == 200, response.text
        result = response.json()
        assert result["rows"][0][0] == str(2**53 + 1)
        assert result["rows"][1][0] is None
        assert result["total_rows"] == 12
        assert len(result["rows"]) < 12
        with pa.ipc.open_file(b64decode(result["data"])) as reader:
            assert reader.read_all().equals(table)
        assert client.post(path, content=b"broken").status_code == 422
        assert (
            client.post(path, content=b"x" * (4 * 1024 * 1024 + 1)).status_code == 413
        )

        oversized = pa.BufferOutputStream()
        pq.write_table(pa.table({"value": ["x" * (17 * 1024 * 1024)]}), oversized)
        assert (
            client.post(path, content=oversized.getvalue().to_pybytes()).status_code
            == 413
        )

        too_much_ipc = pa.BufferOutputStream()
        pq.write_table(pa.table({"value": ["x" * (7 * 1024 * 1024)]}), too_much_ipc)
        assert (
            client.post(path, content=too_much_ipc.getvalue().to_pybytes()).status_code
            == 413
        )
