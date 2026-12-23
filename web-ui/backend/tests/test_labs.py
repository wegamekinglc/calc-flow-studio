from base64 import b64decode

import pyarrow as pa
import pytest
from pydantic import ValidationError
from studio_client import TestClient

from calc_flow_studio.app import create_app
from calc_flow_studio.lab_models import SourceDraft, capture_plan
from calc_flow_studio.lab_worker import convert
from calc_flow_studio.labs import version_signature

BASE = "/api/v3/labs"
DRAFT = {
    "key": "ticker",
    "name": "行情",
    "kind": "table",
    "format": "csv",
    "origin": "",
    "fields": [],
    "delay_ms": 0,
    "parent": 0,
    "content": "time,price\n2026-01-01T09:00:01Z,42\n2026-01-01T09:00:02Z,43",
}


def test_lab_error_contracts_cover_conflicts_missing_records_and_validation(tmp_path):
    with TestClient(create_app(project_directory=tmp_path)) as client:
        schema = client.get("/openapi.json").json()
        text_error = client.post(BASE + "/sources", json=DRAFT)
        request_error = client.post(BASE + "/inspect", json={})

    assert text_error.status_code == request_error.status_code == 422
    assert isinstance(text_error.json()["detail"], str)
    assert isinstance(request_error.json()["detail"], list)
    paths = schema["paths"]
    for method, path, status in (
        ("post", "/sources", "409"),
        ("get", "/sources/{key}/{version}", "404"),
        ("get", "/executions/{run_id}", "404"),
    ):
        response = paths[BASE + path][method]["responses"][status]
        assert response["content"]["application/json"]["schema"] == {
            "$ref": "#/components/schemas/HttpErrorResponse"
        }
    for path in ("/inspect", "/sources"):
        response = paths[BASE + path]["post"]["responses"]["422"]
        ref = response["content"]["application/json"]["schema"]["$ref"]
        model = schema["components"]["schemas"][ref.rsplit("/", 1)[1]]
        variants = model["properties"]["detail"]["anyOf"]
        assert {"type": "string"} in variants
        assert {
            "type": "array",
            "items": {"$ref": "#/components/schemas/RequestError"},
        } in variants


def test_publication_is_immutable_and_persists_typed_data(tmp_path):
    with TestClient(create_app(project_directory=tmp_path)) as client:
        assert client.get(BASE + "/sources").json() == []
        response = client.post(BASE + "/inspect", json=DRAFT)
        assert response.status_code == 200, response.text
        fields = response.json()["fields"]
        assert fields[0]["data_type"] == "timestamp[us, UTC]"
        fields[0]["role"] = "event_time"
        fields[1].update(data_type="float64", nullable=False, name="cost")
        draft = {**DRAFT, "fields": fields}
        first = client.post(BASE + "/sources", json=draft)
        assert first.status_code == 201, first.text
        version = first.json()
        assert version["version"] == 1
        ipc = b64decode(version["sample"]["ipc"])
        table = pa.ipc.open_file(pa.BufferReader(ipc)).read_all()
        assert table.schema[1] == pa.field("cost", pa.float64(), False)
        assert table["cost"].to_pylist() == [42.0, 43.0]
        assert client.post(BASE + "/sources", json=draft).status_code == 409
        draft.update(parent=1, content=DRAFT["content"].replace("42", "100"))
        assert client.post(BASE + "/sources", json=draft).status_code == 201
    with TestClient(create_app(project_directory=tmp_path)) as client:
        assert client.get(BASE + "/sources/ticker/1").json() == version
        assert client.get(BASE + "/sources/ticker/3").status_code == 404
        headers = client.get(BASE + "/sources").json()
        assert [h["version"] for h in headers] == [2, 1]
        assert headers[0]["signature"] != headers[1]["signature"]
        assert "content" not in headers[0]
        assert client.get(BASE + "/executions").json() == []
        assert client.get(BASE + "/executions/bad").status_code == 404


def test_null_validation_checks_rows_beyond_preview_and_preserves_sparse_json():
    draft = SourceDraft.model_validate(
        {
            **DRAFT,
            "format": "json",
            "content": '[{"a":9007199254740993},{"a":2,"b":5}]',
        }
    )
    sample = convert(draft)
    assert sample.rows == [{"a": "9007199254740993", "b": None}, {"a": 2, "b": 5}]
    non_null = sample.fields[1].model_copy(update={"nullable": False})
    with pytest.raises(ValueError, match="空值"):
        convert(
            draft.model_copy(
                update={
                    "fields": [sample.fields[0], non_null],
                    "content": "[" + '{"a":1,"b":2},' * 21 + '{"a":3}]',
                }
            )
        )


def test_stream_lineage_omits_connector_parameters_and_secret_references():
    field = {"name": "event_time", "data_type": "timestamp[us]", "nullable": False}
    draft = SourceDraft.model_validate(
        {
            **DRAFT,
            "kind": "stream",
            "content": "",
            "origin": "private.json",
            "format": "json",
            "fields": [{**field, "role": "event_time", "description": ""}],
        }
    )
    source = {
        "binding": "input",
        "connector": {
            "name": "file",
            "version": "2.0.0",
            "provider": "calc-flow-connectors",
        },
        "options": {"format": "json", "path": draft.origin, "schema": [field]},
        "secrets": {"token": "private-reference"},
        "schema": [field],
        "watermark": {
            "policy": "bounded_out_of_orderness",
            "column": "event_time",
            "delay_ms": 0,
        },
    }
    plan = capture_plan({"name": "demo", "graph": {}, "sources": [source]})
    assert "private" not in plan.model_dump_json()
    assert plan.inputs[0].signature == version_signature(draft, convert(draft))
    with pytest.raises(ValidationError, match="重复"):
        SourceDraft.model_validate({**DRAFT, "fields": draft.fields * 2})


def test_builtin_sources_are_ready_without_writes_and_allow_same_key(tmp_path):
    with TestClient(create_app(project_directory=tmp_path)) as client:
        samples = client.get(BASE + "/sources?include_samples=true").json()
        assert len(samples) == 6
        assert {s["kind"] for s in samples} == {"stream", "file", "table"}
        assert all(s["version"] == 0 and s["published"] is None for s in samples)
        assert client.get(BASE + "/sources").json() == []
        assert client.get(BASE + "/sources/unknown/0").status_code == 404

        by_key = {s["key"]: s for s in samples}
        for mode in ("batch", "stream"):
            project = client.get(
                "/api/v3/examples/strategy-market-value", params={"mode": mode}
            ).json()
            for ref in capture_plan(project).inputs:
                key = "market_quotes" if ref.port == "left" else "trade_flows"
                if mode == "stream":
                    key += "_stream"
                assert ref.signature == by_key[key]["signature"]
                sample = client.get(BASE + f"/sources/{key}/0").json()["sample"]
                assert len(sample["rows"]) == sample["total"] > 0

        url = BASE + "/sources/intraday_quotes/"
        sample = client.get(url + "0").json()
        table = pa.ipc.open_file(pa.BufferReader(b64decode(sample["sample"]["ipc"])))
        assert table.read_all().num_rows == len(sample["sample"]["rows"]) == 60
        assert sample["definition"]["fields"][0]["role"] == "event_time"
        own = {**sample["definition"], "name": "我的模拟行情"}
        own["content"] = own["content"].replace("10.00,80", "11.00,90")
        assert client.post(BASE + "/sources", json=own).status_code == 201
        assert client.get(url + "1").json()["sample"]["rows"][0]["price"] == 11
        assert client.get(url + "0").json() == sample
        assert len(client.get(BASE + "/sources").json()) == 1
