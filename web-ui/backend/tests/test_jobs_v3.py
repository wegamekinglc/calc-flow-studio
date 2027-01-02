from __future__ import annotations

import asyncio
import json
import queue
import time
from hashlib import sha256
from os import DirEntry
from pathlib import Path
from threading import Event
from types import SimpleNamespace

import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from calc_flow import ProjectDocument
from studio_client import TestClient

import calc_flow_studio.run_manager as run_manager_module
from calc_flow_studio.app import create_app
from calc_flow_studio.models import (
    HttpErrorResponse,
    ResourceLimits,
    RunEvent,
    RunStatus,
)
from calc_flow_studio.run_manager import RunManager, RunManagerError


def _stream_project(
    tmp_path: Path, project_id: str = "stream_project"
) -> dict[str, object]:
    return {
        "format_version": 3,
        "id": project_id,
        "name": "Stream project",
        "description": "A project-v3 continuous job",
        "runtime": {
            "mode": "stream",
            "options": {"checkpoint_interval_ms": 60_000},
        },
        "graph": {
            "name": "stream-project",
            "nodes": [
                {
                    "id": "calculate",
                    "operator": {
                        "kind": "expression",
                        "expression": "result = value + 1",
                    },
                }
            ],
        },
        "sources": [
            {
                "binding": "input",
                "connector": {
                    "provider": "calc-flow-connectors",
                    "name": "file",
                    "version": "2.0.0",
                },
                "options": {
                    "path": str(tmp_path / "input.json"),
                    "format": "json",
                },
                "watermark": {"policy": "disabled"},
            }
        ],
        "sinks": [
            {
                "binding": "output",
                "connector": {
                    "provider": "calc-flow-connectors",
                    "name": "file",
                    "version": "2.0.0",
                },
                "options": {"path": str(tmp_path), "output": "results"},
                "delivery": "at_least_once",
            }
        ],
        "state": {"root": str(tmp_path / "state"), "retention": 3},
    }


def _batch_project() -> dict[str, object]:
    return {
        "format_version": 3,
        "id": "batch_project",
        "name": "Batch project",
        "runtime": {"mode": "batch", "options": {}},
        "graph": {
            "name": "batch",
            "nodes": [
                {
                    "id": "calculate",
                    "operator": {
                        "kind": "expression",
                        "expression": "result = value + 1",
                    },
                }
            ],
        },
        "data_sources": [
            {
                "id": "fixture",
                "input": "input",
                "format": "inline_json",
                "data": [{"value": 1}],
            }
        ],
    }


def _controlled_worker(project_json: str, commands: object, output: object) -> None:
    json.loads(project_json)
    output.put({"kind": "state", "state": "running"})
    output.put(
        {
            "kind": "progress",
            "state": "running",
            "epoch": 0,
            "watermark": "2026-08-19T00:00:00Z",
            "throughput_rows": 7,
            "backpressure_events": 2,
            "late_rows": 1,
        }
    )
    while True:
        try:
            command = commands.get(timeout=1)
        except queue.Empty:
            continue
        if command == "checkpoint":
            output.put({"kind": "checkpoint", "epoch": 1})
        elif command == "shutdown":
            output.put(
                {
                    "kind": "terminal",
                    "state": "completed",
                    "cause": "graceful_shutdown",
                }
            )
            return
        elif command == "cancel":
            output.put(
                {
                    "kind": "terminal",
                    "state": "cancelled",
                    "cause": "explicit_cancel",
                }
            )
            return


def _wait_for_status(
    manager: RunManager,
    job_id: str,
    expected: RunStatus,
    *,
    timeout: float = 3,
) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if manager.get_job(job_id).status is expected:
            return
        time.sleep(0.01)
    raise AssertionError(
        f"job {job_id} did not reach {expected.value}: "
        f"{manager.get_job(job_id).model_dump(mode='json')}"
    )


def test_continuous_progress_formats_the_native_aggregate_watermark() -> None:
    progress = run_manager_module._continuous_progress(
        {
            "state": "running",
            "watermark_micros": 1_787_097_600_123_456,
            "sources": {},
            "operators": {},
            "edges": {},
            "checkpoint": {},
        }
    )

    assert progress["watermark"] == "2026-08-19T00:00:00.123456Z"


@pytest.fixture()
def controlled_manager(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> RunManager:
    (tmp_path / "input.json").write_text('{"value": 1}\n')
    monkeypatch.setattr(
        run_manager_module, "_execute_continuous_worker", _controlled_worker
    )
    return RunManager(
        use_processes=False,
        checkpoint_directory=tmp_path / "checkpoints",
    )


def test_openapi_exposes_only_project_v3_and_continuous_job_routes(
    tmp_path: Path,
) -> None:
    with TestClient(create_app(project_directory=tmp_path / "projects")) as client:
        paths = set(client.get("/openapi.json").json()["paths"])

    expected = {
        "/api/v3/jobs",
        "/api/v3/jobs/{job_id}",
        "/api/v3/jobs/{job_id}/events",
        "/api/v3/jobs/{job_id}/checkpoint-usage",
        "/api/v3/jobs/{job_id}/checkpoint",
        "/api/v3/jobs/{job_id}/shutdown",
        "/api/v3/jobs/{job_id}/cancel",
    }
    assert expected <= paths
    assert not any(path.startswith("/api/v2/") for path in paths)
    assert not any("/runs" in path for path in paths)
    assert not any(
        path.endswith("/checkpoint") and "/projects/" in path for path in paths
    )


def test_job_event_route_rejects_encoded_slash_id(tmp_path: Path) -> None:
    with TestClient(create_app(project_directory=tmp_path)) as client:
        events = client.get("/api/v3/jobs/team%2Falpha/events")

    assert events.status_code == 404


def test_start_job_reports_default_graph_and_missing_input_before_worker_spawn(
    tmp_path: Path,
) -> None:
    project = _stream_project(tmp_path)
    project["graph"]["name"] = "Main pipeline"
    manager = RunManager(
        use_processes=False, checkpoint_directory=tmp_path / "checkpoints"
    )
    app = create_app(project_directory=tmp_path / "projects", run_manager=manager)
    with TestClient(app) as client:
        assert client.post("/api/v3/projects", json=project).status_code == 201
        started = client.post("/api/v3/jobs", json={"project_id": "stream_project"})
        assert started.status_code == 422, started.text
        issues = started.json()["detail"]["issues"]
        assert {issue["path"] for issue in issues} == {
            "graph.name",
            "sources[0].options.path",
        }
        assert manager.list_jobs() == ()


def test_extreme_parquet_watermark_preserves_progress_and_terminal_sse(
    tmp_path: Path,
) -> None:
    path = tmp_path / "events.parquet"
    pq.write_table(
        pa.table(
            {
                "value": [5],
                "ts": pa.array([2**63 - 1], type=pa.timestamp("us", tz="UTC")),
            }
        ),
        path,
    )
    project = _stream_project(tmp_path)
    project["sources"][0].update(
        format={"name": "parquet", "version": "1"},
        options={"path": str(path), "format": "parquet"},
        schema=[
            {"name": "value", "data_type": "int64", "nullable": True},
            {"name": "ts", "data_type": "timestamp[us, UTC]", "nullable": True},
        ],
        watermark={"policy": "bounded_out_of_orderness", "column": "ts", "delay_ms": 1},
    )
    manager = RunManager(use_processes=False, checkpoint_directory=tmp_path / "jobs")
    app = create_app(project_directory=tmp_path / "projects", run_manager=manager)
    with TestClient(app) as client:
        started = client.post(
            "/api/v3/jobs", json={"project_id": project["id"], "project": project}
        )
        assert started.status_code == 202, started.text
        job_id = started.json()["id"]
        _wait_for_status(manager, job_id, RunStatus.COMPLETED)
        stream = client.get(f"/api/v3/jobs/{job_id}/events")
        events = [
            RunEvent.model_validate_json(line.removeprefix("data: "))
            for line in stream.text.splitlines()
            if line.startswith("data: ")
        ]
        progress = [event for event in events if event.type == "progress"][-1]
        assert progress.throughput_rows == 1
        assert progress.watermark is None
        assert events[-1].type == "terminal"
        assert events[-1].state == "completed"


def test_snapshot_sql_project_round_trip_and_native_job(tmp_path: Path) -> None:
    project = _stream_project(tmp_path, project_id="snapshot_project")
    project["graph"]["nodes"] = [
        {
            "id": "snapshot",
            "operator": {
                "kind": "snapshot_sql",
                "query": "SELECT SUM(value) AS result FROM input",
                "aliases": ["input"],
            },
            "input_ports": [
                {
                    "name": "input",
                    "kind": "table",
                    "required": True,
                    "schema": [
                        {"name": "value", "data_type": "int64", "nullable": True}
                    ],
                }
            ],
            "output_ports": [
                {
                    "name": "output",
                    "kind": "table",
                    "required": True,
                    "schema": [
                        {"name": "result", "data_type": "int64", "nullable": True}
                    ],
                }
            ],
        }
    ]
    (tmp_path / "input.json").write_text('{"value": 2}\n{"value": 3}\n')
    checkpoints = tmp_path / "checkpoints"
    manager = RunManager(use_processes=False, checkpoint_directory=checkpoints)
    app = create_app(project_directory=tmp_path / "projects", run_manager=manager)
    with TestClient(app) as client:
        created = client.post("/api/v3/projects", json=project)
        assert created.status_code == 201, created.text
        exported = client.get("/api/v3/projects/snapshot_project/export?format=json")
        assert exported.json()["graph"]["nodes"][0]["operator"] == {
            **project["graph"]["nodes"][0]["operator"],
            "udfs": [],
        }
        started = client.post("/api/v3/jobs", json={"project_id": "snapshot_project"})
        assert started.status_code == 202, started.text
        _wait_for_status(manager, started.json()["id"], RunStatus.COMPLETED)

    files = list(tmp_path.rglob("*.parquet"))
    assert len(files) == 1
    assert pq.read_table(files[0])["result"].to_pylist() == [5]
    [manifest_path] = checkpoints.rglob("epoch-*.json")
    manifest = json.loads(manifest_path.read_text())
    assert manifest["format_version"] == 4
    assert manifest["job_kind"] == "runner"

    restarted = RunManager(use_processes=False, checkpoint_directory=checkpoints)
    with TestClient(
        create_app(project_directory=tmp_path / "projects", run_manager=restarted)
    ) as client:
        started = client.post("/api/v3/jobs", json={"project_id": "snapshot_project"})
        assert started.status_code == 202, started.text
        _wait_for_status(restarted, started.json()["id"], RunStatus.COMPLETED)
    assert list(tmp_path.rglob("*.parquet")) == files
    assert json.loads(manifest_path.read_text()) == manifest


def test_job_start_reports_legacy_checkpoint_directory_without_starting_worker(
    tmp_path: Path,
) -> None:
    checkpoints = tmp_path / "checkpoints"
    checkpoint_directory = checkpoints / sha256(b"stream_project").hexdigest()
    legacy = checkpoint_directory / "state/manifests/manifest-00000000000000000001.json"
    legacy.parent.mkdir(parents=True)
    legacy.write_text('{"format_version":3}')
    (tmp_path / "input.json").write_text('{"value": 2}\n')
    manager = RunManager(use_processes=False, checkpoint_directory=checkpoints)
    with TestClient(
        create_app(project_directory=tmp_path / "projects", run_manager=manager)
    ) as client:
        created = client.post("/api/v3/projects", json=_stream_project(tmp_path))
        assert created.status_code == 201, created.text
        response = client.post("/api/v3/jobs", json={"project_id": "stream_project"})
        assert response.status_code == 422, response.text
        assert "v3 checkpoints" in response.json()["detail"]
        assert str(checkpoint_directory) in response.json()["detail"]
        assert manager.list_jobs() == ()
    assert legacy.read_text() == '{"format_version":3}'
    assert not list(tmp_path.rglob("*.parquet"))


def test_stream_sql_changelog_preserves_mode_and_writes_upserts(tmp_path: Path) -> None:
    project = _stream_project(tmp_path)
    operator = {
        "kind": "sql",
        "query": "SELECT group_id, SUM(value) AS result FROM input GROUP BY group_id",
        "aliases": ["input"],
        "aggregate_output": "changelog",
    }
    project["graph"]["nodes"][0]["operator"] = operator
    (tmp_path / "input.json").write_text(
        '{"group_id":1,"value":2}\n{"group_id":1,"value":3}\n'
    )
    manager = RunManager(
        use_processes=False, checkpoint_directory=tmp_path / "checkpoints"
    )
    with TestClient(
        create_app(project_directory=tmp_path / "projects", run_manager=manager)
    ) as client:
        created = client.post("/api/v3/projects", json=project)
        assert created.status_code == 201, created.text
        exported = client.get("/api/v3/projects/stream_project/export?format=json")
        assert exported.json()["graph"]["nodes"][0]["operator"] == {
            **operator,
            "udfs": [],
        }
        started = client.post("/api/v3/jobs", json={"project_id": "stream_project"})
        assert started.status_code == 202, started.text
        _wait_for_status(manager, started.json()["id"], RunStatus.COMPLETED)

    [output] = tmp_path.rglob("*.parquet")
    assert pq.ParquetFile(output).read().to_pylist() == [
        {"group_id": 1, "result": 5, "_cf_op": "upsert"}
    ]


def test_resource_limits_use_exact_byte_contract(tmp_path: Path) -> None:
    with TestClient(create_app(project_directory=tmp_path / "projects")) as client:
        response = client.get("/api/v3/resource-limits")

    assert response.status_code == 200
    assert response.json() == {
        "max_concurrent_jobs": 4,
        "max_job_resident_memory_bytes": 1024 * 1024 * 1024,
        "max_global_resident_memory_bytes": 4 * 1024 * 1024 * 1024,
        "max_checkpoint_disk_bytes": 512 * 1024 * 1024,
        "job_lifecycle": "user_explicit_stop",
    }


def test_job_event_window_replays_retained_ids_and_terminal_event(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def worker(_project_json: str, _commands: object, output: object) -> None:
        for rows in range(1500):
            output.put({"kind": "progress", "throughput_rows": rows, "epoch": 6})
        output.put({"kind": "terminal", "state": "completed", "epoch": 7})

    monkeypatch.setattr(run_manager_module, "_execute_continuous_worker", worker)
    (tmp_path / "input.json").write_text('{"value": 1}')
    manager = RunManager(use_processes=False, checkpoint_directory=tmp_path / "state")
    app = create_app(project_directory=tmp_path / "projects", run_manager=manager)
    with TestClient(app) as client:
        job = manager.submit_job(
            ProjectDocument.model_validate(_stream_project(tmp_path))
        )
        _wait_for_status(manager, job.id, RunStatus.COMPLETED, timeout=10)
        events = manager.events(job.id)
        assert len(events) == 1024
        assert events[-1].type == "terminal"
        last = events[-1].sequence
        assert last >= 1500
        assert [r.rows for r in manager.list_results()[0].readings] == list(
            range(1441, 1500)
        )

        def replay(after: int) -> list[RunEvent]:
            response = client.get(
                f"/api/v3/jobs/{job.id}/events", headers={"Last-Event-ID": str(after)}
            )
            assert response.status_code == 200
            assert response.headers["content-type"].startswith("text/event-stream")
            lines = response.text.splitlines()
            ids = [int(line[4:]) for line in lines if line.startswith("id: ")]
            events = [
                RunEvent.model_validate_json(line[6:])
                for line in lines
                if line.startswith("data: ")
            ]
            assert ids == [event.sequence for event in events]
            return events

        assert [e.sequence for e in replay(0)] == list(range(last - 1023, last + 1))
        resumed = replay(last - 2)
        assert [e.sequence for e in resumed] == [last - 1, last]
        assert [(e.type, e.epoch) for e in resumed] == [
            ("progress", 6),
            ("terminal", 7),
        ]
        assert replay(last) == []


def test_job_lifecycle_checkpoint_sse_and_reconnect_are_payload_free(
    tmp_path: Path,
    controlled_manager: RunManager,
) -> None:
    app = create_app(
        project_directory=tmp_path / "projects",
        run_manager=controlled_manager,
    )
    with TestClient(app) as client:
        created = client.post("/api/v3/projects", json=_stream_project(tmp_path))
        started = client.post("/api/v3/jobs", json={"project_id": "stream_project"})
        job_id = started.json()["id"]
        checkpointed = client.post(f"/api/v3/jobs/{job_id}/checkpoint")
        stopped = client.post(f"/api/v3/jobs/{job_id}/shutdown")
        _wait_for_status(controlled_manager, job_id, RunStatus.COMPLETED)
        fetched = client.get(f"/api/v3/jobs/{job_id}")
        listed = client.get("/api/v3/jobs")
        events = client.get(
            f"/api/v3/jobs/{job_id}/events", headers={"Last-Event-ID": "0"}
        )

    assert created.status_code == 201
    assert started.status_code == 202
    assert checkpointed.status_code == 200
    assert stopped.status_code == 200
    assert fetched.json()["status"] == "completed"
    assert listed.json()[0]["id"] == job_id
    assert events.status_code == 200
    assert events.text.startswith("retry: 500\n\n")
    assert "event: progress" in events.text
    assert "event: checkpoint" in events.text
    assert "event: terminal" in events.text
    terminal = json.loads(events.text.split("event: terminal\ndata: ")[1])
    assert "epoch" not in terminal
    assert '"throughput_rows":7' in events.text
    assert '"backpressure_events":2' in events.text
    assert '"late_rows":1' in events.text
    for forbidden in ("password", "secret", "raw_payload", "value + 1"):
        assert forbidden not in events.text


def test_cancel_produces_a_persistent_terminal_status(
    tmp_path: Path,
    controlled_manager: RunManager,
) -> None:
    project = ProjectDocument.model_validate(_stream_project(tmp_path))
    started = controlled_manager.submit_job(project)

    controlled_manager.cancel_job(started.id)
    _wait_for_status(controlled_manager, started.id, RunStatus.CANCELLED)

    assert controlled_manager.get_job(started.id).status is RunStatus.CANCELLED
    assert controlled_manager.list_jobs()[0].id == started.id


@pytest.mark.parametrize("action", ["startup", "checkpoint", "shutdown"])
def test_cancel_interrupts_a_native_operation_with_full_command_queue(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, action: str
) -> None:
    entered = Event()
    settled = Event()
    native_cancelled = Event()

    class HeldJob:
        def status(self) -> dict[str, str]:
            return {"state": "draining" if action == "shutdown" else "running"}

        async def hold_operation(self) -> None:
            entered.set()
            try:
                await asyncio.Event().wait()
            finally:
                settled.set()

        trigger_checkpoint_async = shutdown_async = hold_operation

        async def cancel_async(self) -> SimpleNamespace:
            native_cancelled.set()
            return SimpleNamespace(state="cancelled", cause="explicit_cancel")

    class Runner:
        def __init__(self, _plan: object) -> None:
            pass

        async def start_async(self) -> HeldJob:
            job = HeldJob()
            if action == "startup":
                await job.hold_operation()
            return job

    monkeypatch.setattr(run_manager_module, "StreamingRunner", Runner)
    (tmp_path / "input.json").write_text('{"value": 1}\n')
    manager = RunManager(
        use_processes=False, checkpoint_directory=tmp_path / "checkpoints"
    )
    app = create_app(project_directory=tmp_path / "projects", run_manager=manager)

    with TestClient(app) as client:
        assert (
            client.post("/api/v3/projects", json=_stream_project(tmp_path)).status_code
            == 201
        )
        started = client.post("/api/v3/jobs", json={"project_id": "stream_project"})
        assert started.status_code == 202, started.text
        job_id = started.json()["id"]
        path = f"/api/v3/jobs/{job_id}"
        if action != "startup":
            assert client.post(f"{path}/{action}").status_code == 200
        assert entered.wait(3)
        for _ in range(16):
            assert client.post(f"{path}/checkpoint").status_code == 200
        saturated = client.post(f"{path}/checkpoint")
        assert saturated.status_code == 422
        assert "command queue is full" in saturated.json()["detail"]

        cancelled = client.post(f"{path}/cancel")
        assert cancelled.status_code == 200, cancelled.text
        _wait_for_status(manager, job_id, RunStatus.CANCELLED)
        assert native_cancelled.is_set() == (action != "startup")
        assert settled.is_set()
        assert client.post(f"{path}/cancel").json()["status"] == "cancelled"


def test_batch_projects_cannot_start_continuous_jobs(tmp_path: Path) -> None:
    app = create_app(project_directory=tmp_path / "projects")
    with TestClient(app) as client:
        assert client.post("/api/v3/projects", json=_batch_project()).status_code == 201
        response = client.post("/api/v3/jobs", json={"project_id": "batch_project"})

    assert response.status_code == 422
    assert "runtime.mode 'stream'" in response.json()["detail"]


def test_static_input_projects_fail_closed_before_worker_spawn(tmp_path: Path) -> None:
    app = create_app(project_directory=tmp_path / "projects")
    project = _stream_project(tmp_path, project_id="static_project")
    project["graph"]["nodes"] = [
        {
            "id": "merge",
            "operator": {"kind": "union"},
            "input_ports": [
                {"name": "input", "kind": "table"},
                {"name": "weights", "kind": "table"},
            ],
        }
    ]
    project["static_inputs"] = [
        {
            "kind": "table",
            "name": "weights",
            "mutability": "static",
            "schema": [{"name": "factor", "data_type": "float64", "nullable": False}],
        }
    ]
    with TestClient(app) as client:
        assert client.post("/api/v3/projects", json=project).status_code == 201
        response = client.post("/api/v3/jobs", json={"project_id": "static_project"})

    assert response.status_code == 422
    detail = response.json()["detail"]
    assert "static_inputs.weights" in detail
    assert "cannot resolve" in detail


def test_concurrency_limit_is_enforced_before_starting_another_job(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        run_manager_module, "_execute_continuous_worker", _controlled_worker
    )
    manager = RunManager(
        use_processes=False,
        checkpoint_directory=tmp_path / "checkpoints",
        resource_limits=ResourceLimits(max_concurrent_jobs=1),
    )
    project = ProjectDocument.model_validate(_stream_project(tmp_path))
    first = manager.submit_job(project)

    with pytest.raises(RunManagerError, match="max_concurrent_jobs"):
        manager.submit_job(project)

    manager.cancel_job(first.id)
    _wait_for_status(manager, first.id, RunStatus.CANCELLED)


def test_missing_checkpoint_root_is_not_an_empty_sample(tmp_path: Path) -> None:
    with pytest.raises(FileNotFoundError):
        run_manager_module._directory_size(tmp_path / "removed")


def test_checkpoint_directory_size_skips_file_removed_after_enumeration(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    (tmp_path / "stable").write_bytes(b"stable")
    nested = tmp_path / "nested"
    nested.mkdir()
    (nested / "stable").write_bytes(b"nested")
    temporary = tmp_path / ".tmp-manifest"
    temporary.write_bytes(b"pending publication")
    observed = []
    real_scandir = run_manager_module.os.scandir

    def disappearing_entry(entry: DirEntry[str]) -> SimpleNamespace:
        def is_file(*, follow_symlinks: bool) -> bool:
            result = entry.is_file(follow_symlinks=follow_symlinks)
            assert result is True
            observed.append("classified")
            return result

        def stat(*, follow_symlinks: bool) -> object:
            assert observed == ["classified"]
            temporary.unlink()
            observed.append("removed")
            return Path(entry.path).stat(follow_symlinks=follow_symlinks)

        return SimpleNamespace(
            path=entry.path,
            is_symlink=entry.is_symlink,
            is_dir=entry.is_dir,
            is_file=is_file,
            stat=stat,
        )

    def scan_directory(path: Path) -> tuple[object, ...]:
        with real_scandir(path) as entries:
            return tuple(
                disappearing_entry(entry) if Path(entry.path) == temporary else entry
                for entry in entries
            )

    monkeypatch.setattr(run_manager_module.os, "scandir", scan_directory)

    assert run_manager_module._directory_size(tmp_path) == 12
    assert observed == ["classified", "removed"]
    assert not temporary.exists()


@pytest.mark.parametrize("amount", [0, 16_000_000, 16_000_001, 20_000_001, None])
def test_checkpoint_usage_reuses_job_sample_without_reading_files_on_request(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    amount: int | None,
) -> None:
    limit = 20_000_001
    scanning, release = Event(), Event()
    scans = []

    def measure(path: Path) -> int:
        scans.append(path)
        scanning.set()
        assert release.wait(3)
        if amount is None:
            raise PermissionError(str(path))
        return amount

    def finish(_project: str, _commands: object, output: object) -> None:
        output.put({"kind": "terminal", "state": "completed"})

    monkeypatch.setattr(run_manager_module, "_directory_size", measure)
    monkeypatch.setattr(run_manager_module, "_execute_continuous_worker", finish)
    manager = RunManager(
        use_processes=False,
        checkpoint_directory=tmp_path / "jobs",
        resource_limits=ResourceLimits(max_checkpoint_disk_bytes=limit),
    )
    app = create_app(project_directory=tmp_path / "projects", run_manager=manager)
    with TestClient(app) as client:
        job = manager.submit_job(
            ProjectDocument.model_validate(_stream_project(tmp_path))
        )
        url = f"/api/v3/jobs/{job.id}/checkpoint-usage"
        try:
            assert scanning.wait(3)
            assert client.get(url).json() == {
                "status": "pending",
                "sampled_at": None,
                "used_bytes": None,
                "limit_bytes": str(limit),
            }
        finally:
            release.set()
        expected = RunStatus.COMPLETED if amount is not None else RunStatus.FAILED
        _wait_for_status(manager, job.id, expected)
        response = client.get(url)
        assert response.headers["cache-control"] == "no-store"
        sample = response.json()
        assert sample.pop("sampled_at").endswith("Z")
        assert sample == {
            "status": "available" if amount is not None else "unavailable",
            "used_bytes": str(amount) if amount is not None else None,
            "limit_bytes": str(limit),
        }
        assert len(scans) == 1
        if amount is None:
            assert (
                manager.get_job(job.id).root.error
                == "job_limit_exceeded: max_checkpoint_disk_bytes"
            )


def test_checkpoint_disk_limit_becomes_a_typed_terminal_failure(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    limit = 16 * 1024 * 1024

    def oversized_worker(project_json: str, _commands: object, output: object) -> None:
        document = json.loads(project_json)
        state = Path(document["state"]["root"])
        state.mkdir(parents=True, exist_ok=True)
        with (state / "oversized").open("wb") as file:
            file.truncate(limit + 1)
        output.put({"kind": "state", "state": "running"})
        time.sleep(1)

    monkeypatch.setattr(
        run_manager_module, "_execute_continuous_worker", oversized_worker
    )
    manager = RunManager(
        use_processes=False,
        checkpoint_directory=tmp_path / "checkpoints",
        resource_limits=ResourceLimits(max_checkpoint_disk_bytes=limit),
    )
    started = manager.submit_job(
        ProjectDocument.model_validate(_stream_project(tmp_path))
    )

    _wait_for_status(manager, started.id, RunStatus.FAILED)
    failed = manager.get_job(started.id).model_dump(mode="json")

    assert failed["error_code"] == "job_limit_exceeded"
    assert failed["error"] == "job_limit_exceeded: max_checkpoint_disk_bytes"
    assert manager.get_checkpoint_usage(started.id).used_bytes == str(limit + 1)


def test_worker_death_without_terminal_event_is_a_typed_failure(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def dying_worker(_project_json: str, _commands: object, output: object) -> None:
        output.put({"kind": "state", "state": "running"})

    monkeypatch.setattr(run_manager_module, "_execute_continuous_worker", dying_worker)
    manager = RunManager(
        use_processes=False,
        checkpoint_directory=tmp_path / "checkpoints",
    )
    started = manager.submit_job(
        ProjectDocument.model_validate(_stream_project(tmp_path))
    )

    _wait_for_status(manager, started.id, RunStatus.FAILED)
    failed = manager.get_job(started.id).model_dump(mode="json")

    assert failed["error_code"] == "worker_failed"
    assert failed["error"] == "worker exited without a terminal event"


@pytest.mark.parametrize(
    "reason",
    [
        "join_state_limit_exceeded",
        "asof_invalid_input",
        "asof_duplicate_identity",
        "asof_late_row",
        "asof_state_limit_exceeded",
        "asof_workspace_limit_exceeded",
        "asof_output_limit_exceeded",
        "asof_counter_overflow",
        "asof_protocol_error",
    ],
)
def test_worker_join_failure_reason_survives_terminal_response(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    reason: str,
) -> None:
    def failed_worker(_project_json: str, _commands: object, output: object) -> None:
        output.put(
            {
                "kind": "terminal",
                "state": "failed",
                "cause": "failure",
                "error": "operator failed",
                "reason_code": reason,
            }
        )

    monkeypatch.setattr(run_manager_module, "_execute_continuous_worker", failed_worker)
    manager = RunManager(
        use_processes=False,
        checkpoint_directory=tmp_path / "checkpoints",
    )
    started = manager.submit_job(
        ProjectDocument.model_validate(_stream_project(tmp_path))
    )

    _wait_for_status(manager, started.id, RunStatus.FAILED)
    failed = manager.get_job(started.id).model_dump(mode="json")

    assert failed["error_code"] == "worker_failed"
    assert failed["reason_code"] == reason
    assert failed["error"] == "operator failed"


def test_missing_job_operations_return_not_found(tmp_path: Path) -> None:
    with TestClient(create_app(project_directory=tmp_path / "projects")) as client:
        responses = (
            client.get("/api/v3/jobs/missing"),
            client.get("/api/v3/jobs/missing/events"),
            client.get("/api/v3/jobs/missing/checkpoint-usage"),
            client.post("/api/v3/jobs/missing/checkpoint"),
            client.post("/api/v3/jobs/missing/shutdown"),
            client.post("/api/v3/jobs/missing/cancel"),
        )

    assert all(response.status_code == 404 for response in responses)


def test_join_metrics_reach_progress_events(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def metrics_worker(_project_json: str, _commands: object, output: object) -> None:
        output.put({"kind": "state", "state": "running"})
        output.put(
            {
                "kind": "progress",
                "state": "running",
                "epoch": 1,
                "watermark": None,
                "throughput_rows": 2,
                "queue_envelopes": 0,
                "queue_rows": 0,
                "queue_bytes": 0,
                "backpressure_events": 0,
                "late_rows": 0,
                "stream_joins": (
                    {
                        "node_id": "match",
                        "left": {
                            "retained_rows": 1,
                            "retained_bytes": 124,
                            "evicted_rows": 0,
                            "late_rows": 0,
                            "late_affected_batches": 0,
                            "max_lateness_micros": None,
                            "null_event_time_rows": 0,
                            "null_key_rows": 0,
                            "watermark_micros": "-9223372036854775808",
                            "idle": False,
                            "ended": False,
                        },
                        "right": {
                            "retained_rows": 0,
                            "retained_bytes": 0,
                            "evicted_rows": 0,
                            "late_rows": 0,
                            "late_affected_batches": 0,
                            "max_lateness_micros": None,
                            "null_event_time_rows": 0,
                            "null_key_rows": 0,
                            "watermark_micros": None,
                            "idle": True,
                            "ended": False,
                        },
                        "emitted_match_rows": 1,
                        "state_limit_failures": 0,
                        "match_limit_failures": 0,
                    },
                ),
            }
        )
        output.put(
            {
                "kind": "terminal",
                "state": "completed",
                "cause": "graceful_shutdown",
            }
        )

    monkeypatch.setattr(
        run_manager_module, "_execute_continuous_worker", metrics_worker
    )
    manager = RunManager(
        use_processes=False,
        checkpoint_directory=tmp_path / "checkpoints",
    )
    started = manager.submit_job(
        ProjectDocument.model_validate(_stream_project(tmp_path))
    )

    _wait_for_status(manager, started.id, RunStatus.COMPLETED)
    events = [event.model_dump(mode="json") for event in manager.events(started.id)]
    progress = [event for event in events if event["type"] == "progress"]
    assert progress, events
    joins = progress[0]["stream_joins"]
    assert joins is not None
    assert joins[0]["node_id"] == "match"
    assert joins[0]["left"]["retained_rows"] == 1
    assert joins[0]["emitted_match_rows"] == 1
    assert joins[0]["left"]["watermark_micros"] == "-9223372036854775808"
    assert joins[0]["right"]["watermark_micros"] is None


@pytest.mark.parametrize("route", ["jobs", "previews"])
def test_execution_errors_match_documented_json_responses(tmp_path, route):
    project = _batch_project() if route == "jobs" else _stream_project(tmp_path)
    path = f"/api/v3/{route}"
    app = create_app(project_directory=tmp_path / "projects")
    responses = app.openapi()["paths"][path]["post"]["responses"]
    with TestClient(app) as client:
        for body, status in [
            ({"project_id": project["id"], "project": project}, 422),
            ({"project_id": "other", "project": project}, 409),
            ({"project_id": "missing"}, 404),
        ]:
            response = client.post(path, json=body)
            assert response.status_code == status, response.text
            HttpErrorResponse.model_validate(response.json())
            schema = responses[str(status)]["content"]["application/json"]["schema"]
            variants = schema.get("anyOf", [schema])
            assert {"$ref": "#/components/schemas/HttpErrorResponse"} in variants
            if status == 422:
                assert {
                    "$ref": "#/components/schemas/ProjectInvalidResponse"
                } in variants


def test_missing_preview_and_job_routes_document_json_errors(tmp_path):
    app = create_app(project_directory=tmp_path / "projects")
    paths = app.openapi()["paths"]
    with TestClient(app) as client:
        for method, route in [
            ("get", "previews/{preview_id}"),
            ("delete", "previews/{preview_id}"),
            ("get", "jobs/{job_id}/events"),
            ("get", "jobs/{job_id}/checkpoint-usage"),
            ("post", "jobs/{job_id}/checkpoint"),
            ("post", "jobs/{job_id}/shutdown"),
            ("post", "jobs/{job_id}/cancel"),
        ]:
            path = f"/api/v3/{route}"
            response = client.request(
                method, path.format(preview_id="missing", job_id="missing")
            )
            assert response.status_code == 404
            HttpErrorResponse.model_validate(response.json())
            documented = paths[path][method]["responses"]["404"]
            assert documented["content"]["application/json"]["schema"] == {
                "$ref": "#/components/schemas/HttpErrorResponse"
            }
