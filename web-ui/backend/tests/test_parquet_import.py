from __future__ import annotations

import asyncio
import subprocess
import sys
from base64 import b64decode
from datetime import UTC, datetime
from pathlib import Path

import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from starlette.types import Message
from studio_client import TestClient

from calc_flow_studio.app import create_app
from calc_flow_studio.run_manager import RunManager


def test_parquet_import_preserves_arrow_values_and_bounds_requests(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # The converter inherits this setting, so it must use the installed tzdata
    # package even when the host has a system time zone database.
    monkeypatch.setenv("PYTHONTZPATH", "")
    timestamps = [datetime(2026, 1, 1, tzinfo=UTC)] * 12
    table = pa.table(
        {
            "value_测试": pa.array([2**53 + 1, None, *range(10)], type=pa.int64()),
            "ts": pa.array(timestamps, type=pa.timestamp("us", tz="UTC")),
            "ts_ny": pa.array(
                timestamps, type=pa.timestamp("us", tz="America/New_York")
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
        assert result["schema_fields"][0]["name"] == "value_测试"
        assert result["rows"][0][0] == str(2**53 + 1)
        assert result["rows"][1][0] is None
        assert result["rows"][0][1:] == [
            "2026-01-01 00:00:00+00:00",
            "2025-12-31 19:00:00-05:00",
        ]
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


def test_parquet_import_openapi_declares_error_responses(tmp_path: Path) -> None:
    app = create_app(
        project_directory=tmp_path, run_manager=RunManager(use_processes=False)
    )

    responses = app.openapi()["paths"]["/api/v3/data-sources/parquet"]["post"][
        "responses"
    ]
    for code in ("413", "422", "429", "503"):
        assert responses[code]["content"]["application/json"]["schema"] == {
            "$ref": "#/components/schemas/ParquetImportErrorResponse"
        }


def test_worker_memory_limit_is_enforced_before_decoding() -> None:
    parquet = pa.BufferOutputStream()
    pq.write_table(pa.table({"value": [42]}), parquet)
    process = subprocess.run(
        [sys.executable, "-c", _PROBE_AT_DECODE],
        input=parquet.getvalue().to_pybytes(),
        capture_output=True,
        timeout=30,
        check=False,
    )
    assert process.returncode == 0, process.stderr.decode(errors="replace")
    assert b'"total_rows":1' in process.stdout


# Exercise the real worker entry point. The decoder hook probes native memory
# before passing the same bytes to PyArrow.
_PROBE_AT_DECODE = """
import errno
import mmap
import sys

from calc_flow_studio import parquet_import

decode = parquet_import.convert_parquet

def check_limit(content):
    if sys.platform == "win32":
        import ctypes
        from ctypes import wintypes

        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.VirtualAlloc.argtypes = (
            ctypes.c_void_p, ctypes.c_size_t, wintypes.DWORD, wintypes.DWORD
        )
        kernel.VirtualAlloc.restype = ctypes.c_void_p
        kernel.VirtualFree.argtypes = (ctypes.c_void_p, ctypes.c_size_t, wintypes.DWORD)
        kernel.VirtualFree.restype = wintypes.BOOL
        small = kernel.VirtualAlloc(None, 1024 * 1024, 0x3000, 0x04)
        assert small and kernel.VirtualFree(small, 0, 0x8000)
        large = kernel.VirtualAlloc(None, 640 * 1024 * 1024, 0x3000, 0x04)
        if large:
            kernel.VirtualFree(large, 0, 0x8000)
            raise AssertionError("Job Object permitted an over-budget commit")
    else:
        import resource

        soft, hard = resource.getrlimit(resource.RLIMIT_AS)
        assert soft == hard and hard > 0 and hard != resource.RLIM_INFINITY
        with mmap.mmap(-1, 1024 * 1024):
            pass
        try:
            with mmap.mmap(-1, 384 * 1024 * 1024):
                raise AssertionError("OS permitted an over-budget mapping")
        except OSError as error:
            assert error.errno == errno.ENOMEM, error

    return decode(content)

parquet_import.convert_parquet = check_limit
raise SystemExit(parquet_import._worker_main())
"""


def test_disconnect_after_upload_reaps_worker_and_admits_next_import(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    parquet = pa.BufferOutputStream()
    pq.write_table(pa.table({"value": [42]}), parquet)
    content = parquet.getvalue().to_pybytes()
    app = create_app(
        project_directory=tmp_path, run_manager=RunManager(use_processes=False)
    )

    async def exercise():
        started = asyncio.Event()
        workers = []
        spawn = asyncio.create_subprocess_exec

        async def start_worker(*args, **kwargs):
            if not workers:
                args = (
                    sys.executable,
                    "-c",
                    "import sys, time; sys.stdin.buffer.read(); time.sleep(60)",
                )
            worker = await spawn(*args, **kwargs)
            workers.append(worker)
            started.set()
            return worker

        monkeypatch.setattr(asyncio, "create_subprocess_exec", start_worker)

        def request():
            messages: asyncio.Queue[Message] = asyncio.Queue()
            messages.put_nowait(
                {"type": "http.request", "body": content, "more_body": False}
            )
            sent: list[Message] = []

            async def send(message: Message) -> None:
                sent.append(message)

            scope = {
                "type": "http",
                "asgi": {"version": "3.0", "spec_version": "2.4"},
                "http_version": "1.1",
                "method": "POST",
                "scheme": "http",
                "path": "/api/v3/data-sources/parquet",
                "query_string": b"",
                "headers": [
                    (b"host", b"127.0.0.1"),
                    (b"x-calc-flow-session", app.state.launch_token.encode("ascii")),
                    (b"content-length", str(len(content)).encode("ascii")),
                ],
            }
            return asyncio.create_task(app(scope, messages.get, send)), messages, sent

        first, upload, _ = request()
        try:
            await asyncio.wait_for(started.wait(), 5)
            assert workers[0].returncode is None
            upload.put_nowait({"type": "http.disconnect"})
            await asyncio.wait_for(first, 3)
            assert workers[0].returncode is not None

            second, _, sent = request()
            await asyncio.wait_for(second, 25)
            assert sent[0]["status"] == 200
            assert len(workers) == 2 and workers[1].returncode == 0
        finally:
            first.cancel()
            await asyncio.gather(first, return_exceptions=True)

    asyncio.run(exercise())


def test_import_fails_if_worker_cannot_install_memory_limit(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    spawn = asyncio.create_subprocess_exec

    async def start_worker(*args, **kwargs):
        script = """
from calc_flow_studio import parquet_import

def cannot_install_limit():
    raise OSError("limit denied")

def must_not_decode(content):
    raise AssertionError("unsafe decoder invocation")

parquet_import.apply_memory_limit = cannot_install_limit
parquet_import.convert_parquet = must_not_decode
raise SystemExit(parquet_import._worker_main())
"""
        return await spawn(sys.executable, "-c", script, **kwargs)

    monkeypatch.setattr(asyncio, "create_subprocess_exec", start_worker)
    app = create_app(
        project_directory=tmp_path, run_manager=RunManager(use_processes=False)
    )
    with TestClient(app) as client:
        response = client.post("/api/v3/data-sources/parquet", content=b"upload")
    assert response.status_code == 503, response.text
    assert response.json() == {"detail": "Could not secure the Parquet converter"}
