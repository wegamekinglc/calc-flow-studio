from __future__ import annotations

from base64 import b64decode
from datetime import UTC, datetime
from pathlib import Path
from time import monotonic, sleep

import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from studio_client import TestClient

from calc_flow_studio.app import create_app

EXAMPLE = "/api/v3/examples/strategy-market-value"
CONTRACT_OUTPUT = "contract_market_value"
STRATEGY_OUTPUT = "strategy_market_value"


def _finished(client: TestClient, path: str, *, status: str = "completed") -> dict:
    deadline = monotonic() + 20
    while monotonic() < deadline:
        response = client.get(path)
        assert response.status_code == 200, response.text
        result = response.json()
        if result["status"] not in {"pending", "running"}:
            assert result["status"] == status, result.get("error")
            return result
        sleep(0.025)
    raise AssertionError(f"Execution did not finish at {path}")


def _parquet_rows(output: Path) -> list[dict]:
    files = sorted(output.glob("epoch=*/part-*.parquet"))
    assert files, output
    return [row for path in files for row in pq.ParquetFile(path).read().to_pylist()]


def _preview_rows(preview: dict) -> list[dict]:
    assert preview["kind"] == "table"
    assert preview["total_rows"] == len(preview["rows"])
    assert not preview["truncated"]
    return [
        {**row, "valuation_time": datetime.fromisoformat(row["valuation_time"])}
        for row in preview["rows"]
    ]


@pytest.mark.parametrize("authoring", ["sql", "python"])
def test_market_value_example_uses_same_parquet_inputs_and_outputs_in_both_modes(
    tmp_path: Path,
    authoring: str,
) -> None:
    output = tmp_path / "example-outputs"
    app = create_app(
        project_directory=tmp_path / "projects",
        checkpoint_directory=tmp_path / "checkpoints",
        example_output_directory=output,
    )
    with TestClient(app) as client:
        assert client.get(EXAMPLE, params={"mode": "invalid"}).status_code == 422
        batch_response = client.get(EXAMPLE, params={"mode": "batch"})
        stream_response = client.get(EXAMPLE, params={"mode": "stream"})
        assert batch_response.status_code == stream_response.status_code == 200
        assert batch_response.headers["cache-control"] == "no-store"
        batch, stream = batch_response.json(), stream_response.json()
        repeat = client.get(EXAMPLE, params={"mode": "stream"}).json()
        assert len({batch["id"], stream["id"], repeat["id"]}) == 3
        assert client.get("/api/v3/projects").json() == []

        parquet_by_binding = {
            source["binding"]: Path(source["options"]["path"])
            for source in stream["sources"]
        }
        assert {path.name for path in parquet_by_binding.values()} == {
            "market_quotes",
            "trade_flows",
        }
        data_root = parquet_by_binding["input"].parent
        snapshot = pq.read_table(data_root / "initial_positions.parquet")
        assert snapshot.column_names == ["contract", "initial_position"]
        assert snapshot.to_pylist() == [
            {"contract": "ALPHA", "initial_position": 3},
            {"contract": "BETA", "initial_position": -2},
        ]
        assert len(stream["sources"]) == 2
        assert all(
            source["watermark"]["column"] == "event_time"
            for source in stream["sources"]
        )
        assert len(batch["data_sources"]) == 2
        for source in batch["data_sources"]:
            assert source["format"] == "arrow_ipc"
            path = parquet_by_binding[source["input"]]
            assert len(list(path.glob("*.parquet"))) > 1
            embedded = pa.ipc.open_stream(b64decode(source["data"])).read_all()
            assert embedded.equals(pq.read_table(path), check_metadata=True)

        python_source = client.get(f"{EXAMPLE}/python").json()["source"]
        assert "def calculate(inputs):" in python_source
        compiled_projects = []
        for project in (batch, stream):
            if authoring == "python":
                payload = {"source": python_source, "project": project}
                compiled = client.post("/api/v3/python/compile", json=payload)
                assert compiled.status_code == 200, compiled.text
                project = compiled.json()
                if project["runtime"]["mode"] == "stream":
                    rebuilt = client.post(
                        "/api/v3/python/compile", json={**payload, "project": project}
                    )
                    assert rebuilt.status_code == 200, rebuilt.text
                    assert rebuilt.json()["graph"] == project["graph"]
                    invalid_source = python_source.replace(
                        'format="parquet"', 'format="csv"', 1
                    )
                    assert invalid_source != python_source
                    rejected = client.post(
                        "/api/v3/python/compile",
                        json={**payload, "source": invalid_source},
                    )
                    assert rejected.status_code == 422, rejected.text
                    assert "parquet" in rejected.json()["detail"].lower()
            assert any(
                node["operator"]["kind"] == "stream_asof_join"
                for node in project["graph"]["nodes"]
            )
            lookup = next(
                node
                for node in project["graph"]["nodes"]
                if node["id"] == "apply_initial_positions"
            )
            assert lookup["operator"]["aliases"] == ["input"]
            assert "LEFT JOIN initial_positions" in lookup["operator"]["query"].replace(
                '"', ""
            )
            compiled_projects.append(project)

        batch, stream = compiled_projects
        preview = client.post(
            "/api/v3/previews", json={"project_id": batch["id"], "project": batch}
        )
        assert preview.status_code == 202, preview.text
        finished = _finished(client, f"/api/v3/previews/{preview.json()['id']}")
        results = finished["result"]["outputs"]
        job = client.post(
            "/api/v3/jobs", json={"project_id": stream["id"], "project": stream}
        )
        assert job.status_code == 202, job.text
        job_id = job.json()["id"]
        job_path = f"/api/v3/jobs/{job_id}"
        _finished(client, job_path)
        stream_preview = client.get(f"{job_path}/outputs")
        assert stream_preview.status_code == 200, stream_preview.text
        assert stream_preview.headers["cache-control"] == "no-store"
        stream_results = stream_preview.json()["outputs"]
        assert stream_results.keys() == results.keys()
        missing = client.get("/api/v3/jobs/missing/outputs")
        assert missing.status_code == 404
        assert isinstance(missing.json()["detail"], str)
        assert client.get("/api/v3/projects").json() == []

    def collect_rows(name: str) -> list[dict]:
        binding = f"{name}.output"
        batch_rows = _preview_rows(results[binding])
        stream_rows = _parquet_rows(output / stream["id"] / "runs" / job_id / name)
        sort_key = (
            ("valuation_time", "contract")
            if name == CONTRACT_OUTPUT
            else ("valuation_time",)
        )
        ordered = sorted(
            batch_rows, key=lambda row: tuple(row[key] for key in sort_key)
        )
        assert ordered == sorted(
            stream_rows, key=lambda row: tuple(row[key] for key in sort_key)
        )
        assert ordered == sorted(
            _preview_rows(stream_results[binding]),
            key=lambda row: tuple(row[key] for key in sort_key),
        )
        return ordered

    assert [
        (
            row["contract"],
            row["initial_position"],
            row["cumulative_trade_delta"],
            row["position"],
            row["market_value_cents"],
        )
        for row in collect_rows(CONTRACT_OUTPUT)
    ] == [
        ("ALPHA", 3, 2, 5, 50_000),
        ("BETA", -2, 0, -2, -25_000),
        ("ALPHA", 3, 2, 5, 55_000),
        ("BETA", -2, -1, -3, -34_500),
        ("ALPHA", 3, 2, 5, 60_000),
        ("BETA", -2, -1, -3, -36_000),
        ("ALPHA", 3, 1, 4, 46_000),
        ("BETA", -2, 1, -1, -13_000),
    ]
    assert [
        (row["valuation_time"], row["strategy_market_value_cents"])
        for row in collect_rows(STRATEGY_OUTPUT)
    ] == [
        (datetime(2026, 1, 1, 9, 0, second, tzinfo=UTC), value)
        for second, value in enumerate((25_000, 20_500, 24_000, 33_000), start=1)
    ]


def test_stream_example_can_cancel_after_ingestion_and_replay_again(
    tmp_path: Path,
) -> None:
    output = tmp_path / "example-outputs"
    app = create_app(
        project_directory=tmp_path / "projects",
        checkpoint_directory=tmp_path / "checkpoints",
        example_output_directory=output,
    )
    with TestClient(app) as client:
        project = client.get(EXAMPLE, params={"mode": "stream"}).json()
        project_id = project["id"]
        validation = client.post(
            f"/api/v3/projects/{project_id}/validate", json={"project": project}
        )
        assert validation.status_code == 200 and validation.json()["valid"]
        payload = {"project_id": project_id, "project": project}
        mismatch = client.post("/api/v3/jobs", json={**payload, "project_id": "other"})
        assert mismatch.status_code == 409

        first = client.post("/api/v3/jobs", json=payload)
        assert first.status_code == 202, first.text
        first_id = first.json()["id"]
        first_path = f"/api/v3/jobs/{first_id}"
        deadline = monotonic() + 12
        while monotonic() < deadline:
            assert client.get(first_path).json()["status"] == "running"
            if any(
                event.throughput_rows
                for event in app.state.run_manager.events(first_id)
            ):
                break
            sleep(0.025)
        else:
            pytest.fail("The replay did not ingest any rows")
        cancelled = client.post(f"{first_path}/cancel")
        assert cancelled.status_code == 200, cancelled.text
        _finished(client, first_path, status="cancelled")

        second = client.post("/api/v3/jobs", json=payload)
        assert second.status_code == 202, second.text
        second_id = second.json()["id"]
        assert second_id != first_id
        _finished(client, f"/api/v3/jobs/{second_id}")
        total_rows = _parquet_rows(
            output / project_id / "runs" / second_id / STRATEGY_OUTPUT
        )
        assert sorted(row["strategy_market_value_cents"] for row in total_rows) == [
            20_500,
            24_000,
            25_000,
            33_000,
        ]
        assert client.get("/api/v3/projects").json() == []


def test_comparison_verifies_paired_market_value_runs(tmp_path, monkeypatch) -> None:
    from calc_flow_studio import market_value_replay
    from calc_flow_studio.run_manager import RunManager

    monkeypatch.setattr(market_value_replay, "_REPLAY_SEGMENT_SECONDS", 0.01)
    app = create_app(
        project_directory=tmp_path / "projects",
        example_output_directory=tmp_path / "outputs",
        run_manager=RunManager(
            use_processes=False, checkpoint_directory=tmp_path / "checkpoints"
        ),
    )
    with TestClient(app) as client:
        started = client.post(f"{EXAMPLE}/comparison")
        assert started.status_code == 202, started.text
        ids = started.json()
        job_id = ids["job_id"]
        _finished(client, f"/api/v3/previews/{ids['preview_id']}")
        job = _finished(client, f"/api/v3/jobs/{job_id}")
        url = f"/api/v3/jobs/{job_id}/market-value-comparison"
        result = client.get(url).json()
        assert result["status"] == "match", result
        assert result["preview_id"] == ids["preview_id"]
        assert result["job_id"] == job_id
        assert [table["batch_rows"] for table in result["tables"]] == [8, 4]
        assert [table["stream_rows"] for table in result["tables"]] == [8, 4]
        assert result["final_strategy_cents"] == "33000"

        output = tmp_path / "outputs" / job["project_id"] / "runs" / job_id
        part = next(output.glob("*/epoch=*/part-*.parquet"))
        part.write_bytes(part.read_bytes() + b"unexpected bytes")
        incomplete = client.get(url).json()
        assert incomplete["status"] == "incomplete"
        assert any(not table["stream_complete"] for table in incomplete["tables"])
