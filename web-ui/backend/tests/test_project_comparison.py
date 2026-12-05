from __future__ import annotations

from copy import deepcopy
from pathlib import Path

from studio_client import TestClient

from calc_flow_studio.app import create_app
from calc_flow_studio.run_manager import RunManager


def test_compares_project_files_by_identity_without_writing(tmp_path: Path) -> None:
    app = create_app(
        project_directory=tmp_path / "projects",
        run_manager=RunManager(use_processes=False),
    )
    with TestClient(app) as client:
        example = client.get("/api/v3/examples/strategy-market-value?mode=batch").json()
        created = client.post("/api/v3/projects", json=example)
        assert created.status_code == 201, created.text
        saved = created.json()
        url = f"/api/v3/projects/{saved['id']}"
        yaml = client.get(f"{url}/export?format=yaml").content
        result = client.post(f"{url}/compare?format=yaml", content=yaml)
        assert result.status_code == 200, result.text
        assert result.json() == {"differences": [], "truncated": False}

        edited = deepcopy(saved)
        edited["graph"]["nodes"].reverse()
        edited["graph"]["edges"].reverse()
        edited["data_sources"].reverse()
        response = client.post(f"{url}/compare?format=json", json=edited)
        assert response.json() == {"differences": [], "truncated": False}

        edited["graph"]["edges"].pop()
        node = next(
            node for node in edited["graph"]["nodes"] if node["id"] == "asof_join"
        )
        node["input_ports"][0]["schema"].reverse()
        edited["data_sources"][0]["data"] = "private-contents"
        response = client.post(f"{url}/compare?format=json", json=edited)
        assert response.status_code == 200, response.text
        differences = response.json()["differences"]
        assert any("/graph/edges/" in change["path"] for change in differences)
        assert any(
            "/asof_join/input_ports/" in change["path"] for change in differences
        )
        assert any(
            change["path"].startswith("/data_sources/") and change["redacted"]
            for change in differences
        )
        assert "private-contents" not in response.text

        edited["graph"]["nodes"].extend(
            {**node, "id": f"extra_{index}"} for index in range(101)
        )
        partial = client.post(f"{url}/compare?format=json", json=edited).json()
        assert partial["truncated"]
        assert len(partial["differences"]) == 100

        unsafe = client.post(f"{url}/compare?format=yaml", content="!!python/object []")
        assert unsafe.status_code == 422
        assert client.get(url).json() == saved


def test_compare_returns_only_filter_change_status(tmp_path: Path) -> None:
    app = create_app(
        project_directory=tmp_path, run_manager=RunManager(use_processes=False)
    )
    document = {
        "format_version": 3,
        "id": "filter_comparison",
        "name": "Filter comparison",
        "runtime": {"mode": "batch", "options": {}},
        "graph": {
            "name": "Filter accounts",
            "nodes": [
                {
                    "id": "calculate",
                    "operator": {
                        "kind": "expression",
                        "expression": "result = account_id + 1",
                        "filter": "account_id != 8675309",
                    },
                }
            ],
        },
        "data_sources": [
            {
                "id": "accounts",
                "input": "input",
                "format": "inline_json",
                "data": [{"account_id": 1}],
            }
        ],
    }
    with TestClient(app) as client:
        created = client.post("/api/v3/projects", json=document)
        assert created.status_code == 201, created.text
        saved = created.json()
        edited = deepcopy(saved)
        edited["graph"]["nodes"][0]["operator"]["filter"] = "account_id != 9123456"
        path = "/api/v3/projects/filter_comparison"
        result = client.post(f"{path}/compare?format=json", json=edited)
        assert result.status_code == 200, result.text
        assert result.json()["differences"] == [
            {
                "path": "/graph/nodes/calculate/operator/filter",
                "change": "changed",
                "redacted": True,
                "before": None,
                "after": None,
            }
        ]
        assert "8675309" not in result.text and "9123456" not in result.text
        assert client.get(path).json() == saved
