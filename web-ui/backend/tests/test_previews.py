from __future__ import annotations

import json
import time

import pytest
from studio_client import TestClient

from calc_flow_studio.app import create_app
from calc_flow_studio.run_manager import RunManager


def _project() -> dict:
    return {
        "format_version": 3,
        "id": "batch_preview",
        "name": "Batch preview",
        "runtime": {"mode": "batch", "options": {}},
        "graph": {
            "name": "Totals",
            "nodes": [
                {
                    "id": "calculate",
                    "operator": {"kind": "expression", "expression": "total = a + b"},
                }
            ],
        },
        "data_sources": [
            {
                "id": "sample",
                "input": "input",
                "format": "inline_json",
                "data": [{"a": 1, "b": 2}, {"a": 3, "b": 4}],
            }
        ],
    }


def _completed_preview(client, preview_id):
    deadline = time.monotonic() + 8
    while True:
        fetched = client.get(f"/api/v3/previews/{preview_id}")
        assert fetched.status_code == 200, fetched.text
        preview = fetched.json()
        if preview["status"] not in {"pending", "running"}:
            break
        assert time.monotonic() < deadline, preview
        time.sleep(0.05)
    assert preview["status"] == "completed", preview
    return preview


@pytest.mark.parametrize("mode", ["fixed", "auto_rows", "auto_plan"])
def test_batch_preview_runs_saved_data_in_a_worker(tmp_path, mode):
    app = create_app(project_directory=tmp_path / "projects")
    document = _project()
    document["graph"]["datafusion"] = {
        "parallelism_mode": mode,
        "collect_diagnostics": True,
    }
    with TestClient(app) as client:
        assert client.post("/api/v3/projects", json=document).status_code == 201
        submitted = client.post(
            "/api/v3/previews", json={"project_id": "batch_preview"}
        )
        assert submitted.status_code == 202, submitted.text
        preview_id = submitted.json()["id"]
        preview = _completed_preview(client, preview_id)
        assert preview["result"]["outputs"]["output"]["rows"] == [
            {"a": 1, "b": 2, "total": 3},
            {"a": 3, "b": 4, "total": 7},
        ]
        [metrics] = preview["result"]["datafusion_metrics"]
        assert metrics["parallelism_mode"] == mode
        assert (
            client.delete(f"/api/v3/previews/{preview_id}").json()["status"]
            == "completed"
        )


def test_preview_missing_resources_and_invalid_inputs_are_reported(tmp_path):
    app = create_app(project_directory=tmp_path / "projects")
    with TestClient(app) as client:
        assert (
            client.post("/api/v3/previews", json={"project_id": "missing"}).status_code
            == 404
        )
        assert client.get("/api/v3/previews/missing").status_code == 404
        assert client.delete("/api/v3/previews/missing").status_code == 404
        project = _project()
        project["runtime"]["options"] = {"max_rows": 1}
        assert client.post("/api/v3/projects", json=project).status_code == 201
        failed = client.post("/api/v3/previews", json={"project_id": "batch_preview"})
        assert failed.status_code == 422, failed.text


@pytest.mark.parametrize("format", ["inline_json", "json"])
def test_preview_preserves_sparse_columns_after_an_empty_first_row(tmp_path, format):
    project = _project()
    node = project["graph"]["nodes"][0]
    node["operator"] = {
        "kind": "sql",
        "query": "SELECT * FROM input",
        "aliases": ["input"],
    }
    records = [{}, {"a": 1}, {"a": 2, "b": 5}]
    project["data_sources"][0].update(
        format=format, data=json.dumps(records) if format == "json" else records
    )
    manager = RunManager(use_processes=False)
    app = create_app(project_directory=tmp_path / "projects", run_manager=manager)
    with TestClient(app) as client:
        response = client.post(
            "/api/v3/previews", json={"project_id": project["id"], "project": project}
        )
        assert response.status_code == 202, response.text
        preview = _completed_preview(client, response.json()["id"])
        table = preview["result"]["outputs"]["output"]
        assert [field["name"] for field in table["schema"]] == ["a", "b"]
        assert table["rows"] == [
            {"a": None, "b": None},
            {"a": 1, "b": None},
            {"a": 2, "b": 5},
        ]


def _uint64_project(content):
    project = _project()
    node = project["graph"]["nodes"][0]
    node["operator"] = {
        "kind": "sql",
        "query": "SELECT value FROM input",
        "aliases": ["input"],
    }
    node["input_ports"] = [
        {
            "name": "input",
            "kind": "table",
            "schema": [{"name": "value", "data_type": "uint64", "nullable": True}],
        }
    ]
    project["data_sources"][0].update(format="json", data=content)
    return project


@pytest.mark.parametrize("shape", ["records", "columns", "jsonl"])
def test_preview_reads_declared_uint64_before_signed_inference(tmp_path, shape):
    values = [None, 1.0, 2**63 - 1, 2**63, 2**64 - 1]
    records = [{"value": value} for value in values]
    if shape == "columns":
        content = json.dumps({"value": values})
    elif shape == "jsonl":
        content = "\n".join(map(json.dumps, records))
    else:
        content = json.dumps(records)
    manager = RunManager(use_processes=False)
    app = create_app(project_directory=tmp_path / "projects", run_manager=manager)
    project = _uint64_project(content)
    with TestClient(app) as client:
        response = client.post(
            "/api/v3/previews", json={"project_id": project["id"], "project": project}
        )
        assert response.status_code == 202, response.text
        preview = _completed_preview(client, response.json()["id"])
        table = preview["result"]["outputs"]["output"]
        assert table["schema"][0]["type"] == "uint64"
        assert table["rows"] == [
            {"value": value}
            for value in (None, 1, str(2**63 - 1), str(2**63), str(2**64 - 1))
        ]


@pytest.mark.parametrize("number", [2**64, -1, 1.5])
def test_preview_rejects_out_of_range_uint64_with_field_location(tmp_path, number):
    app = create_app(project_directory=tmp_path / "projects")
    project = _uint64_project(json.dumps([{"value": 0}, {"value": number}]))
    with TestClient(app, raise_server_exceptions=False) as client:
        response = client.post(
            "/api/v3/previews", json={"project_id": project["id"], "project": project}
        )
        assert response.status_code == 422, response.text
        detail = response.json()["detail"]
        assert "value" in detail and "row 2" in detail and "uint64" in detail


@pytest.mark.parametrize("shape", ["records", "columns", "jsonl"])
@pytest.mark.parametrize(
    ("token", "expected"),
    [
        ("9007199254740993e0", "9007199254740993"),
        ("18446744073709551615.0", "18446744073709551615"),
        ("9007199254740992.5", None),
        ("1e-400", None),
        ("1e400", None),
    ],
)
def test_preview_validates_exact_uint64_tokens(tmp_path, shape, token, expected):
    maximum = "18446744073709551615"
    if shape == "columns":
        content = f'{{"value":[{maximum},{token}]}}'
    else:
        rows = [f'{{"value":{number}}}' for number in (maximum, token)]
        content = "\n".join(rows) if shape == "jsonl" else "[" + ",".join(rows) + "]"
    project = _uint64_project(content)
    app = create_app(
        project_directory=tmp_path, run_manager=RunManager(use_processes=False)
    )
    with TestClient(app) as client:
        response = client.post(
            "/api/v3/previews", json={"project_id": project["id"], "project": project}
        )
        if expected is None:
            assert response.status_code == 422, response.text
            detail = response.json()["detail"]
            assert "value" in detail and "row 2" in detail and "uint64" in detail
        else:
            assert response.status_code == 202, response.text
            preview = _completed_preview(client, response.json()["id"])
            assert preview["result"]["outputs"]["output"]["rows"] == [
                {"value": maximum},
                {"value": expected},
            ]


def test_preview_keeps_arrow_jsonl_timestamps_alongside_uint64(tmp_path):
    project = _uint64_project(
        '{"id":1,"ts":"2026-01-01T00:00:00Z"}\n{"id":2,"ts":"2026-01-01T00:00:01Z"}'
    )
    node = project["graph"]["nodes"][0]
    node["operator"]["query"] = "SELECT * FROM input"
    node["input_ports"][0]["schema"] = [
        {"name": "id", "data_type": "uint64", "nullable": True},
        {"name": "ts", "data_type": "timestamp[us]", "nullable": True},
    ]
    app = create_app(
        project_directory=tmp_path, run_manager=RunManager(use_processes=False)
    )
    with TestClient(app) as client:
        response = client.post(
            "/api/v3/previews", json={"project_id": project["id"], "project": project}
        )
        assert response.status_code == 202, response.text
        preview = _completed_preview(client, response.json()["id"])
        assert preview["result"]["outputs"]["output"]["rows"] == [
            {"id": 1, "ts": "2026-01-01T00:00:00"},
            {"id": 2, "ts": "2026-01-01T00:00:01"},
        ]


@pytest.mark.parametrize("content", ["", 'null\n{"value":1}'])
def test_preview_rejects_invalid_json_lines_with_declared_uint64(tmp_path, content):
    project = _uint64_project(content)
    app = create_app(
        project_directory=tmp_path, run_manager=RunManager(use_processes=False)
    )
    with TestClient(app) as client:
        response = client.post(
            "/api/v3/previews", json={"project_id": project["id"], "project": project}
        )
        assert response.status_code == 422, response.text
        assert "JSON input" in response.json()["detail"]
