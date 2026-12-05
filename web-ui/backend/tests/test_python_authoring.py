from __future__ import annotations

from pathlib import Path
from time import monotonic, sleep

import pytest
from fastapi.testclient import TestClient as UnauthenticatedClient
from studio_client import TestClient

from calc_flow_studio import python_authoring
from calc_flow_studio.app import create_app
from calc_flow_studio.code_diagnostics import MAX_CODE_LENGTH
from calc_flow_studio.market_value_example import market_value_example

_CHECK_URL = "/api/v3/python/check"
_COMPILE_URL = "/api/v3/python/compile"


@pytest.mark.parametrize("mode", ["batch", "stream"])
def test_python_build_compiles_projects_without_saving(
    tmp_path: Path, mode: str
) -> None:
    project = market_value_example(mode, tmp_path / "output").root
    app = create_app(
        project_directory=tmp_path / "projects",
        checkpoint_directory=tmp_path / "checkpoints",
    )
    source = """\
from calc_flow import ProjectDocument

def build(project):
    print("Output from the Python worker stays separate from the project")
    project["name"] = "Built with Python"
    return ProjectDocument.model_validate(project)
"""
    with TestClient(app) as client:
        response = client.post(
            _COMPILE_URL, json={"source": source, "project": project}
        )
        assert response.status_code == 200, response.text
        assert response.headers["cache-control"] == "no-store"
        result = response.json()
        assert result["id"] == project["id"]
        assert result["name"] == "Built with Python"
        assert result["runtime"]["mode"] == mode
        assert result["graph"] == project["graph"]
        assert client.get("/api/v3/projects").json() == []


@pytest.mark.parametrize("binding", ["input", "prices"])
def test_python_calculation_uses_saved_input_and_runs_in_batch(
    tmp_path: Path, binding: str
) -> None:
    project = {
        "format_version": 3,
        "id": "python_calculation",
        "name": "Python calculation",
        "runtime": {"mode": "batch", "options": {}},
        "graph": {
            "name": "python-calculation",
            "nodes": [
                {
                    "id": "calculate",
                    "operator": {
                        "kind": "sql",
                        "query": f"SELECT * FROM {binding}",
                        "aliases": [binding],
                    },
                }
            ],
        },
        "data_sources": [
            {
                "id": "sample",
                "input": binding,
                "format": "inline_json",
                "data": [{"a": 2, "b": 100}, {"a": 3, "b": 200}],
            }
        ],
    }
    source = f"""\
def calculate(inputs):
    values = inputs[{binding!r}]
    doubled = values.select("a", doubled=values["a"] * 2)
    return {{"doubled_values": output(doubled, format="parquet")}}
"""
    app = create_app(project_directory=tmp_path / "projects")
    with TestClient(app) as client:
        payload = {"source": source, "project": project}
        compiled = client.post(_COMPILE_URL, json=payload)
        assert compiled.status_code == 200, compiled.text
        result = compiled.json()
        assert result["id"] == project["id"]
        assert result["runtime"]["mode"] == "batch"
        assert result["data_sources"][0]["data"] == project["data_sources"][0]["data"]
        nodes = result["graph"]["nodes"]
        assert any(node["id"] == "doubled_values" for node in nodes)
        assert all(node["position"] is not None for node in nodes)

        rebuilt = client.post(_COMPILE_URL, json={**payload, "project": result})
        assert rebuilt.status_code == 200, rebuilt.text
        assert rebuilt.json()["graph"] == result["graph"]

        saved = client.post("/api/v3/projects", json=result)
        assert saved.status_code == 201, saved.text
        submitted = client.post("/api/v3/previews", json={"project_id": project["id"]})
        assert submitted.status_code == 202, submitted.text
        path = f"/api/v3/previews/{submitted.json()['id']}"
        deadline = monotonic() + 10
        while monotonic() < deadline:
            response = client.get(path)
            assert response.status_code == 200, response.text
            preview = response.json()
            if preview["status"] not in {"pending", "running"}:
                break
            sleep(0.025)
        else:
            pytest.fail("The Python batch preview did not finish")

    assert preview["status"] == "completed", preview
    [table] = preview["result"]["outputs"].values()
    assert [(field["name"], field["type"]) for field in table["schema"]] == [
        ("a", "int64"),
        ("doubled", "int64"),
    ]
    assert table["rows"] == [{"a": 2, "doubled": 4}, {"a": 3, "doubled": 6}]


def test_python_syntax_check_never_executes_source(tmp_path: Path) -> None:
    sentinel = tmp_path / "executed"
    source = f"from pathlib import Path\nPath({str(sentinel)!r}).touch()"
    with TestClient(create_app(project_directory=tmp_path / "projects")) as client:
        valid = client.post(_CHECK_URL, json={"source": source})
        assert valid.status_code == 200
        assert valid.json() == {"diagnostics": []}
        invalid = client.post(_CHECK_URL, json={"source": "x = 1\n  y = 2"})
        assert invalid.status_code == 200
        [diagnostic] = invalid.json()["diagnostics"]
        assert diagnostic["message"] == "unexpected indent"
        assert diagnostic["line"] == 2
        assert diagnostic["column"] > 0
    assert not sentinel.exists()


def test_python_authoring_post_requires_launch_token(tmp_path: Path) -> None:
    project = market_value_example("batch", tmp_path / "output").root
    sentinel = tmp_path / "executed"
    source = f"from pathlib import Path\nPath({str(sentinel)!r}).touch()"
    with UnauthenticatedClient(
        create_app(project_directory=tmp_path / "projects"), base_url="http://127.0.0.1"
    ) as client:
        build = client.post(_COMPILE_URL, json={"source": source, "project": project})
        assert build.status_code == 403, build.text
        check = client.post(_CHECK_URL, json={"source": source})
        assert check.status_code == 403, check.text
    assert not sentinel.exists()


@pytest.mark.parametrize(
    ("source", "expected"),
    [
        ("def build(project)\n    return project", "SyntaxError at line 1"),
        ("x = 1", "Define a callable build(project)"),
        (
            "def build(project):\n    raise ValueError('bad')",
            "ValueError at line 2: bad",
        ),
        ("def build(project):\n    return 3", "must return a dict or ProjectDocument"),
        (
            'def build(project):\n    return project | {"id": "other"}',
            "must preserve the project id",
        ),
        (
            'def build(project):\n    project["runtime"] = {"mode": "stream"}\n'
            '    project["data_sources"] = []\n    return project',
            "must preserve the selected runtime mode",
        ),
        ("import os\ndef build(project):\n    os._exit(7)", "exit code 7"),
    ],
)
def test_python_build_surfaces_worker_and_project_errors(
    tmp_path: Path, source: str, expected: str
) -> None:
    project = market_value_example("batch", tmp_path / "output").root
    with TestClient(create_app(project_directory=tmp_path / "projects")) as client:
        response = client.post(
            _COMPILE_URL, json={"source": source, "project": project}
        )
        assert response.status_code == 422, response.text
        assert expected in response.json()["detail"]
        assert client.get("/api/v3/projects").status_code == 200


def test_python_build_times_out_and_server_remains_available(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(python_authoring, "_BUILD_TIMEOUT_SECONDS", 1)
    project = market_value_example("batch", tmp_path / "output").root
    source = (
        "from time import sleep\ndef build(project):\n    sleep(60)\n    return project"
    )
    with TestClient(create_app(project_directory=tmp_path / "projects")) as client:
        response = client.post(
            _COMPILE_URL, json={"source": source, "project": project}
        )
        assert response.status_code == 504, response.text
        assert "timed out" in response.json()["detail"]
        assert client.post(_CHECK_URL, json={"source": "x = 1"}).status_code == 200


@pytest.mark.parametrize("route", [_CHECK_URL, _COMPILE_URL])
def test_python_request_rejects_an_oversized_body_before_parsing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, route: str
) -> None:
    monkeypatch.setattr(python_authoring, "_MAX_HTTP_BODY_BYTES", 100)
    with TestClient(create_app(project_directory=tmp_path / "projects")) as client:
        response = client.post(
            route,
            content=b"x" * 101,
            headers={"Content-Type": "application/json"},
        )
        assert response.status_code == 413, response.text
        assert "size limit" in response.json()["detail"]


def test_python_compile_reports_unavailable_worker(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def unavailable(*_args, **_kwargs):
        raise OSError("injected worker startup failure")

    monkeypatch.setattr(python_authoring, "_run_build", unavailable)
    project = market_value_example("batch", tmp_path / "output").root
    with TestClient(create_app(project_directory=tmp_path / "projects")) as client:
        response = client.post(
            _COMPILE_URL, json={"source": "x = 1", "project": project}
        )

    assert response.status_code == 503, response.text
    assert response.json() == {"detail": "Could not run the Python build worker."}


def test_python_compile_schema_covers_request_validation_context(
    tmp_path: Path,
) -> None:
    project = market_value_example("batch", tmp_path / "output").root
    with TestClient(create_app(project_directory=tmp_path / "projects")) as client:
        response = client.post(
            _COMPILE_URL,
            json={"source": "x" * (MAX_CODE_LENGTH + 1), "project": project},
        )
        schema = client.get("/openapi.json").json()

    assert response.status_code == 422, response.text
    [detail] = response.json()["detail"]
    assert detail["ctx"]["max_length"] == MAX_CODE_LENGTH
    models = schema["components"]["schemas"]
    request_error = models["RequestError"]
    assert detail.keys() <= request_error["properties"].keys()
    assert {"$ref": "#/components/schemas/RequestError"} in [
        option.get("items")
        for option in models["PythonCompileInvalidResponse"]["properties"]["detail"][
            "anyOf"
        ]
    ]
