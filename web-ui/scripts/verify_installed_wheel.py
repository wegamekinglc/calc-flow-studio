"""Smoke-test Studio and its bundled assets in a wheel-only environment."""

import re
import tomllib
from importlib.metadata import distribution, requires, version
from pathlib import Path
from tempfile import TemporaryDirectory

import calc_flow
from calc_flow_studio import create_app
from calc_flow_studio.market_value_example import market_value_example
from calc_flow_studio.market_value_python import market_value_python_source
from fastapi.testclient import TestClient
from packaging.requirements import Requirement


def main() -> None:
    project_file = Path(__file__).resolve().parents[1] / "backend/pyproject.toml"
    with project_file.open("rb") as stream:
        project = tomllib.load(stream)["project"]

    studio = distribution("calc-flow-studio")
    assert studio.version == project["version"]
    assert studio.entry_points["calc-flow-web"].value == "calc_flow_studio:serve"
    expected_core = next(
        requirement
        for requirement in map(Requirement, project["dependencies"])
        if requirement.name == "calc-flow-python"
    )
    assert expected_core in [Requirement(item) for item in studio.requires or []]
    assert version("calc-flow-python") in expected_core.specifier
    assert not hasattr(calc_flow, "web")
    core_names = {Requirement(item).name for item in requires("calc-flow-python") or []}
    assert core_names.isdisjoint({"fastapi", "uvicorn"})

    with TemporaryDirectory() as directory:
        root = Path(directory)
        app = create_app(
            project_directory=root / "projects",
            checkpoint_directory=root / "checkpoints",
        )
        with TestClient(app, base_url="http://127.0.0.1") as client:
            index = client.get("/")
            assert index.status_code == 200, index.text
            assets = re.findall(r'(?:src|href)="(/assets/[^"]+)"', index.text)
            assert any(asset.endswith(".js") for asset in assets), assets
            assert any(asset.endswith(".css") for asset in assets), assets
            for asset in assets:
                response = client.get(asset)
                assert response.status_code == 200 and response.content, asset

            openapi = client.get("/openapi.json").json()
            assert openapi["info"]["version"] == studio.version
            assert {
                "/api/v3/catalog",
                "/api/v3/projects",
                "/api/v3/previews",
                "/api/v3/jobs",
                "/api/v3/examples/strategy-market-value",
                "/api/v3/examples/strategy-market-value/python",
                "/api/v3/python/check",
                "/api/v3/python/compile",
                "/api/v3/sql/check",
            } <= openapi["paths"].keys()

        compile(market_value_python_source(), "market_value.py", "exec")
        runtime = calc_flow.Runtime()
        for mode in ("batch", "stream"):
            example = market_value_example(mode, root / "output")
            report = runtime.validation_report(example.canonical_json())
            assert report["valid"], report
            for source in example.root["sources"]:
                assert list(Path(source["options"]["path"]).glob("*.parquet"))


if __name__ == "__main__":
    main()
