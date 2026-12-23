"""Versioned local sources and read-only run discovery."""

import asyncio
import sqlite3
import sys
from contextlib import closing
from datetime import UTC, datetime
from pathlib import Path

from fastapi import FastAPI, HTTPException
from starlette.concurrency import run_in_threadpool

from calc_flow_studio.lab_models import (
    InputRef,
    ResultRun,
    RunPlan,
    SourceDraft,
    SourceHeader,
    SourceSample,
    SourceVersion,
    capture_plan,
    signature,
    stream_signature,
)
from calc_flow_studio.lab_samples import sample_sources
from calc_flow_studio.models import HttpErrorResponse, RequestError, StrictModel
from calc_flow_studio.routes import API_PREFIX, ProjectStoreProtocol, RunManagerProtocol


class ProjectInputs(StrictModel):
    inputs: list[InputRef]
    name: str
    id: str


class SourceInvalidResponse(StrictModel):
    detail: str | list[RequestError]


def version_signature(
    draft: SourceDraft, sample: SourceSample, *, builtin: bool = False
) -> str:
    if draft.kind != "stream":
        return signature({"format": "arrow_ipc", "data": sample.ipc})
    event = next((f.name for f in draft.fields if f.role == "event_time"), None)
    return stream_signature(
        {
            "connector": {
                "name": "file",
                "provider": "calc-flow-connectors",
                "version": "2.0.0",
            },
            "options": {
                "format": draft.format,
                "path": draft.origin,
                **({"max_batch_rows": 2} if builtin else {}),
            },
            "schema": [
                f.model_dump(include={"name", "data_type", "nullable"})
                for f in draft.fields
            ],
            "watermark": (
                {
                    "policy": "bounded_out_of_orderness",
                    "column": event,
                    "delay_ms": draft.delay_ms,
                }
                if event
                else {"policy": "disabled"}
            ),
        }
    )


async def preview_source(draft: SourceDraft) -> SourceSample:
    worker = await asyncio.create_subprocess_exec(
        sys.executable,
        "-m",
        "calc_flow_studio.lab_worker",
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
    )
    try:
        output, _ = await asyncio.wait_for(
            worker.communicate(draft.model_dump_json().encode()),
            timeout=15,
        )
    except TimeoutError as exc:
        raise HTTPException(422, "数据源解析超时") from exc
    finally:
        if worker.returncode is None:
            worker.kill()
            await worker.wait()
    if worker.returncode:
        detail = output.decode() if worker.returncode == 2 else "解析失败或超过内存限制"
        raise HTTPException(422, detail)
    return SourceSample.model_validate_json(output)


def register_lab_routes(
    app: FastAPI,
    directory: Path,
    projects: ProjectStoreProtocol,
    manager: RunManagerProtocol,
) -> None:
    prefix = f"{API_PREFIX}/labs"
    database = directory / ".studio.sqlite3"
    slots = asyncio.Semaphore(2)

    def connect() -> sqlite3.Connection:
        directory.mkdir(parents=True, exist_ok=True)
        db = sqlite3.connect(database)
        db.execute("""CREATE TABLE IF NOT EXISTS sources (
            key TEXT, version INTEGER, header TEXT NOT NULL, document TEXT NOT NULL,
            PRIMARY KEY(key, version))""")
        return db

    def persist(draft: SourceDraft, sample: SourceSample) -> SourceVersion:
        version = draft.parent + 1
        now = datetime.now(UTC)
        saved = SourceVersion(
            definition=draft, version=version, sample=sample, published=now
        )
        header = SourceHeader(
            key=draft.key,
            name=draft.name,
            kind=draft.kind,
            version=version,
            published=now,
            signature=version_signature(draft, sample),
        )
        with closing(connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute(
                "SELECT header FROM sources WHERE key=? ORDER BY version DESC LIMIT 1",
                (draft.key,),
            ).fetchone()
            last = SourceHeader.model_validate_json(row[0]) if row else None
            if draft.parent != (last.version if last else 0):
                raise HTTPException(409, "版本已更新或标识已存在，请重新选择版本")
            if last and last.kind != draft.kind:
                raise HTTPException(409, "已有数据源不能更改接入类型")
            db.execute(
                "INSERT INTO sources VALUES (?,?,?,?)",
                (draft.key, version, header.model_dump_json(), saved.model_dump_json()),
            )
        return saved

    @app.get(f"{prefix}/sources")
    def list_sources(include_samples: bool = False) -> list[SourceHeader]:
        with closing(connect()) as db:
            headers = [
                SourceHeader.model_validate_json(row[0])
                for row in db.execute("SELECT header FROM sources ORDER BY rowid DESC")
            ]

        if include_samples:
            for source in sample_sources().values():
                draft = source.definition
                headers.append(
                    SourceHeader(
                        key=draft.key,
                        name=draft.name,
                        kind=draft.kind,
                        version=source.version,
                        published=None,
                        signature=version_signature(draft, source.sample, builtin=True),
                    )
                )
        return headers

    @app.get(
        f"{prefix}/sources/{{key}}/{{version}}",
        responses={404: {"model": HttpErrorResponse}},
    )
    def get_version(key: str, version: int) -> SourceVersion:
        if version == 0:
            source = sample_sources().get(key)
            if source is None:
                raise HTTPException(404, "样例数据不存在")
            return source
        with closing(connect()) as db:
            row = db.execute(
                "SELECT document FROM sources WHERE key=? AND version=?", (key, version)
            ).fetchone()
        if not row:
            raise HTTPException(404, "数据源版本不存在")
        return SourceVersion.model_validate_json(row[0])

    @app.post(f"{prefix}/inspect", responses={422: {"model": SourceInvalidResponse}})
    async def inspect_source(draft: SourceDraft) -> SourceSample:
        async with slots:
            return await preview_source(draft)

    @app.post(
        f"{prefix}/sources",
        status_code=201,
        responses={
            409: {"model": HttpErrorResponse},
            422: {"model": SourceInvalidResponse},
        },
    )
    async def publish_source(draft: SourceDraft) -> SourceVersion:
        if not draft.fields:
            raise HTTPException(422, "请先确认 Schema")
        sample = await inspect_source(draft)
        return await run_in_threadpool(persist, draft, sample)

    @app.get(f"{prefix}/references")
    async def references() -> list[ProjectInputs]:
        def summarize(root: dict) -> ProjectInputs:
            plan = capture_plan(root)
            return ProjectInputs(id=root["id"], name=plan.name, inputs=plan.inputs)

        return [
            await run_in_threadpool(summarize, project.root)
            for project in await projects.list()
        ]

    @app.get(f"{prefix}/executions")
    def list_results() -> list[ResultRun]:
        return manager.list_results()

    @app.get(
        f"{prefix}/executions/{{run_id}}",
        responses={404: {"model": HttpErrorResponse}},
    )
    def result_plan(run_id: str) -> RunPlan:
        try:
            return manager.result_plan(run_id)
        except KeyError as error:
            raise HTTPException(404, "运行记录已释放") from error
