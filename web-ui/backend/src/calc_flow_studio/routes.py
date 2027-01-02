"""Route registrations for the /api/v3 surface.

Each registration function closes over the dependencies it needs from
``create_app`` so route behavior is unchanged while ``app.py`` stays a
small factory.
"""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator
from contextlib import suppress
from pathlib import Path
from time import monotonic
from typing import Literal, Protocol
from urllib.parse import quote

from calc_flow import CalcFlowError, ProjectDocument, project_json_schema
from calc_flow.store import (
    export_project_json,
    export_project_yaml,
    import_project_json,
    import_project_yaml,
)
from fastapi import FastAPI, Header, HTTPException, Query, Request, Response, status
from fastapi.responses import PlainTextResponse, StreamingResponse
from pydantic import TypeAdapter, ValidationError
from starlette.concurrency import run_in_threadpool

from calc_flow_studio.lab_models import ResultRun, RunPlan
from calc_flow_studio.late_output import project_late_issues
from calc_flow_studio.market_value_comparison import (
    MarketValueComparison,
    MarketValueComparisonRun,
)
from calc_flow_studio.market_value_example import market_value_example
from calc_flow_studio.market_value_python import market_value_python_source
from calc_flow_studio.models import (
    CapabilitiesResponse,
    CheckpointUsage,
    HttpErrorResponse,
    JobCreateRequest,
    JobOutputsResponse,
    JobResponse,
    PreviewCreateRequest,
    ProjectCreateRequest,
    ProjectDraftRequest,
    ProjectInvalidResponse,
    ProjectSummary,
    ResourceLimits,
    RunEvent,
    RunRequest,
    RunResponse,
    RunStatus,
    StrictModel,
    TableOutputPreview,
    ValidationReport,
)
from calc_flow_studio.models import ProjectDocument as ProjectDocumentResponse
from calc_flow_studio.parquet_import import (
    MAX_PARQUET_UPLOAD_BYTES,
    ParquetImportErrorResponse,
    ParquetImportLimit,
    ParquetImportResponse,
    ParquetWorkerUnavailable,
    run_parquet_conversion,
)
from calc_flow_studio.project_comparison import (
    ProjectComparisonResponse,
    compare_projects,
)
from calc_flow_studio.run_manager import (
    EVENT_REPLAY_LIMIT,
    CapabilitySnapshotError,
    RunManagerError,
)
from calc_flow_studio.stream_validation import stream_start_issues
from calc_flow_studio.web_errors import (
    PROJECT_INVALID_422,
    bounded_request_body,
    http_error,
    invalid_report_detail,
    native_error,
)

API_PREFIX = "/api/v3"


_EXECUTION_ERRORS = {
    404: {"description": "Project not found", "model": HttpErrorResponse},
    409: {"description": "Project ID does not match draft", "model": HttpErrorResponse},
    422: {
        "description": "Invalid project, request, or execution input",
        "model": ProjectInvalidResponse | HttpErrorResponse,
    },
}


def _job_event_json(event: RunEvent) -> str:
    payload = event.model_dump(mode="json", exclude_none=True)
    if event.stream_joins is not None:
        payload["stream_joins"] = [
            metrics.model_dump(mode="json") for metrics in event.stream_joins
        ]
    if event.stream_asof_joins is not None:
        payload["stream_asof_joins"] = [
            metrics.model_dump(mode="json") for metrics in event.stream_asof_joins
        ]
    return json.dumps(payload, separators=(",", ":"))


class ProjectStoreProtocol(Protocol):
    async def create(self, project: ProjectDocument) -> None: ...

    async def put(self, project: ProjectDocument) -> None: ...

    async def get(self, project_id: str) -> ProjectDocument: ...

    async def list(self) -> list[ProjectDocument]: ...

    async def delete(self, project_id: str) -> None: ...


class RuntimeProtocol(Protocol):
    def catalog(self) -> list[dict[str, object]]: ...

    def validation_report(self, project_json: str) -> dict[str, object]: ...


class RunManagerProtocol(Protocol):
    def list_results(self) -> list[ResultRun]: ...

    def result_plan(self, run_id: str) -> RunPlan: ...

    def capabilities(self) -> CapabilitiesResponse: ...

    def submit(self, project: ProjectDocument, request: RunRequest) -> RunResponse: ...

    def get(self, run_id: str) -> RunResponse: ...

    def cancel(self, run_id: str) -> RunResponse: ...

    def submit_job(
        self, project: ProjectDocument, *, comparison_preview_id: str | None = None
    ) -> JobResponse: ...

    def get_market_value_comparison(self, job_id: str) -> MarketValueComparison: ...

    def get_job(self, job_id: str) -> JobResponse: ...

    def get_checkpoint_usage(self, job_id: str) -> CheckpointUsage: ...

    def get_job_outputs(self, job_id: str) -> dict[str, TableOutputPreview]: ...

    def wait_for_events(
        self, run_id: str, *, after_sequence: int, timeout: float
    ) -> tuple[tuple[RunEvent, ...], RunStatus]: ...

    def cancel_job(self, job_id: str) -> JobResponse: ...

    def shutdown(self) -> None: ...

    def list_jobs(self) -> tuple[JobResponse, ...]: ...

    def trigger_checkpoint(self, run_id: str) -> JobResponse: ...

    def shutdown_job(self, run_id: str) -> JobResponse: ...

    def resource_limits(self) -> ResourceLimits: ...


_VALIDATION_REPORT_ADAPTER = TypeAdapter(ValidationReport)


def register_capability_routes(
    app: FastAPI, runtime: RuntimeProtocol, run_manager: RunManagerProtocol
) -> None:
    """Attach the catalog, capability, schema, and resource-limit routes."""

    @app.get(f"{API_PREFIX}/catalog")
    def get_catalog() -> list[dict[str, object]]:
        return runtime.catalog()

    @app.get(
        f"{API_PREFIX}/capabilities",
        response_model=CapabilitiesResponse,
    )
    def get_capabilities() -> CapabilitiesResponse:
        try:
            return run_manager.capabilities()
        except CapabilitySnapshotError as error:
            raise http_error(
                status.HTTP_500_INTERNAL_SERVER_ERROR,
                str(error),
            ) from error
        except RunManagerError as error:
            raise http_error(
                status.HTTP_503_SERVICE_UNAVAILABLE,
                "runtime capability snapshot is unavailable for this session",
            ) from error

    @app.get(f"{API_PREFIX}/schema/project")
    def get_project_schema() -> dict[str, object]:
        schema = json.loads(project_json_schema())
        if not isinstance(schema, dict):
            raise http_error(
                status.HTTP_500_INTERNAL_SERVER_ERROR,
                "the embedded project schema is not a JSON object",
            )
        return schema

    @app.get(
        f"{API_PREFIX}/resource-limits",
        response_model=ResourceLimits,
    )
    async def get_resource_limits() -> ResourceLimits:
        return run_manager.resource_limits()


def _project_summary(project: ProjectDocument) -> ProjectSummary:
    root = project.root
    graph = root["graph"]
    if not isinstance(graph, dict):
        raise ValueError("validated project graph must be an object")
    nodes = graph["nodes"]
    if not isinstance(nodes, list):
        raise ValueError("validated project graph nodes must be an array")
    return ProjectSummary(
        id=str(root["id"]),
        name=str(root["name"]),
        description=str(root["description"]),
        node_count=len(nodes),
    )


def _normalized_report(report: object) -> object:
    normalized = dict(report) if isinstance(report, dict) else report
    if isinstance(normalized, dict) and "kind" not in normalized:
        valid = normalized.get("valid")
        if isinstance(valid, bool):
            normalized["kind"] = "valid" if valid else "invalid"
    return normalized


def _decode_report(normalized: object) -> ValidationReport:
    try:
        return _VALIDATION_REPORT_ADAPTER.validate_python(normalized)
    except ValidationError as error:
        first = error.errors(
            include_input=False,
            include_url=False,
        )[0]
        location = ".".join(str(part) for part in first["loc"]) or "<root>"
        raise http_error(
            status.HTTP_500_INTERNAL_SERVER_ERROR,
            "runtime validation report violates the v1 contract at "
            f"{location}: {first['msg']}",
        ) from error


async def _runtime_validation_report(
    project: ProjectDocument, runtime: RuntimeProtocol
) -> ValidationReport:
    try:
        report = await run_in_threadpool(
            runtime.validation_report, project.canonical_json()
        )
    except CalcFlowError as error:
        raise native_error(error, operation="validate") from error
    validated = _decode_report(_normalized_report(report))
    return _decode_report(project_late_issues(project.root, validated.model_dump()))


def _require_valid(report: ValidationReport) -> None:
    if report.valid:
        return
    raise HTTPException(
        status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
        detail=invalid_report_detail(
            [
                {"path": issue.path, "code": issue.code, "message": issue.message}
                for issue in report.issues
            ]
        ),
    )


class PythonExampleSource(StrictModel):
    source: str


def register_example_routes(
    app: FastAPI, output_directory: Path, run_manager: RunManagerProtocol
) -> None:
    @app.get(
        f"{API_PREFIX}/examples/strategy-market-value",
        response_model=ProjectDocumentResponse,
    )
    def load_strategy_market_value_example(
        mode: Literal["batch", "stream"], response: Response
    ) -> ProjectDocumentResponse:
        response.headers["Cache-Control"] = "no-store"
        return ProjectDocumentResponse.from_project(
            market_value_example(mode, output_directory)
        )

    @app.get(f"{API_PREFIX}/examples/strategy-market-value/python")
    def load_strategy_market_value_python() -> PythonExampleSource:
        return PythonExampleSource(source=market_value_python_source())

    @app.post(
        f"{API_PREFIX}/examples/strategy-market-value/comparison",
        response_model=MarketValueComparisonRun,
        status_code=status.HTTP_202_ACCEPTED,
    )
    def start_strategy_market_value_comparison() -> MarketValueComparisonRun:
        batch = market_value_example("batch", output_directory)
        stream = market_value_example("stream", output_directory)
        preview = None
        try:
            preview = run_manager.submit(batch, RunRequest())
            job = run_manager.submit_job(stream, comparison_preview_id=preview.id)
        except (CalcFlowError, RuntimeError, ValueError) as error:
            if preview is not None:
                with suppress(KeyError):
                    run_manager.cancel(preview.id)
            raise http_error(422, str(error)) from error
        return MarketValueComparisonRun(preview_id=preview.id, job_id=job.id)

    @app.get(
        f"{API_PREFIX}/jobs/{{job_id}}/market-value-comparison",
        response_model=MarketValueComparison,
    )
    def market_value_comparison(
        job_id: str, response: Response
    ) -> MarketValueComparison:
        try:
            comparison = run_manager.get_market_value_comparison(job_id)
        except KeyError as error:
            raise http_error(404, "Market-value comparison not found") from error
        response.headers["Cache-Control"] = "no-store"
        return comparison


async def _execution_project(
    projects: ProjectStoreProtocol,
    project_id: str,
    draft: ProjectCreateRequest | None = None,
) -> ProjectDocument:
    if draft is not None:
        project = draft.to_project()
        if project.root["id"] != project_id:
            raise http_error(
                status.HTTP_409_CONFLICT, "project ID does not match the draft"
            )
        return project
    try:
        return await projects.get(project_id)
    except (CalcFlowError, KeyError) as error:
        raise native_error(error, operation="get") from error


def register_project_routes(
    app: FastAPI, projects: ProjectStoreProtocol, runtime: RuntimeProtocol
) -> None:
    """Attach the project CRUD, import/export, and validation routes."""

    parquet_conversion = asyncio.Lock()

    @app.post(
        f"{API_PREFIX}/data-sources/parquet",
        response_model=ParquetImportResponse,
        responses={
            413: {
                "description": (
                    "Parquet upload or converted result exceeds its size limit"
                ),
                "model": ParquetImportErrorResponse,
            },
            422: {
                "description": "Parquet content is invalid or conversion timed out",
                "model": ParquetImportErrorResponse,
            },
            status.HTTP_429_TOO_MANY_REQUESTS: {
                "description": "Another Parquet import is in progress",
                "model": ParquetImportErrorResponse,
            },
            status.HTTP_503_SERVICE_UNAVAILABLE: {
                "description": "Converter memory limit could not be installed",
                "model": ParquetImportErrorResponse,
            },
        },
        openapi_extra={
            "requestBody": {
                "required": True,
                "content": {
                    "application/octet-stream": {
                        "schema": {"type": "string", "format": "binary"}
                    }
                },
            },
        },
    )
    async def import_parquet(request: Request) -> ParquetImportResponse | Response:
        if parquet_conversion.locked():
            raise http_error(429, "Another Parquet import is in progress")
        async with parquet_conversion:
            content = await bounded_request_body(
                request,
                max_bytes=MAX_PARQUET_UPLOAD_BYTES,
                label="Parquet upload",
                size_error=413,
            )
            conversion = asyncio.create_task(run_parquet_conversion(content))
            # The upload has ended. The next ASGI receive waits for disconnect.
            disconnect = asyncio.create_task(request.receive())
            try:
                done, _ = await asyncio.wait(
                    (conversion, disconnect), return_when=asyncio.FIRST_COMPLETED
                )
                if disconnect in done:
                    disconnect.result()
                    return Response(status_code=499)
                return conversion.result()
            except ParquetWorkerUnavailable as error:
                raise http_error(
                    status.HTTP_503_SERVICE_UNAVAILABLE, str(error)
                ) from error
            except ParquetImportLimit as error:
                raise http_error(413, str(error)) from error
            except TimeoutError as error:
                raise http_error(
                    422, "Parquet conversion exceeded its time limit"
                ) from error
            except (ValueError, OSError) as error:
                raise http_error(422, "Could not read the Parquet file") from error
            finally:
                conversion.cancel()
                disconnect.cancel()
                await asyncio.gather(conversion, disconnect, return_exceptions=True)

    async def stored_project(project_id: str) -> ProjectDocument:
        return await _execution_project(projects, project_id)

    async def validate_for_storage(project: ProjectDocument) -> None:
        report = await _runtime_validation_report(project, runtime)
        _require_valid(report)

    @app.get(f"{API_PREFIX}/projects", response_model=tuple[ProjectSummary, ...])
    async def list_projects() -> tuple[ProjectSummary, ...]:
        try:
            stored = await projects.list()
        except CalcFlowError as error:
            raise native_error(error, operation="list") from error
        summaries = (_project_summary(project) for project in stored)
        return tuple(sorted(summaries, key=lambda item: item.id))

    @app.post(
        f"{API_PREFIX}/projects",
        response_model=ProjectDocumentResponse,
        status_code=status.HTTP_201_CREATED,
        responses=PROJECT_INVALID_422,
    )
    async def create_project(request: ProjectCreateRequest) -> ProjectDocumentResponse:
        project = request.to_project()
        await validate_for_storage(project)
        try:
            await projects.create(project)
        except CalcFlowError as error:
            raise native_error(error, operation="create") from error
        return ProjectDocumentResponse.from_project(project)

    @app.post(
        f"{API_PREFIX}/projects/import",
        response_model=ProjectDocumentResponse,
        status_code=status.HTTP_201_CREATED,
        responses=PROJECT_INVALID_422,
    )
    async def import_project(
        request: Request,
        format_name: str = Query(alias="format", pattern="^(json|yaml)$"),
        replace: bool = False,
    ) -> ProjectDocumentResponse:
        content = await bounded_request_body(request)
        parser = import_project_json if format_name == "json" else import_project_yaml
        try:
            project = await run_in_threadpool(parser, content)
            await validate_for_storage(project)
            if replace:
                await projects.put(project)
            else:
                await projects.create(project)
        except CalcFlowError as error:
            operation = "put" if replace else "create"
            raise native_error(error, operation=operation) from error
        return ProjectDocumentResponse.from_project(project)

    @app.post(
        f"{API_PREFIX}/projects/{{project_id}}/compare",
        response_model=ProjectComparisonResponse,
        openapi_extra={
            "requestBody": {
                "required": True,
                "content": {
                    media: {"schema": {"type": "string", "format": "binary"}}
                    for media in ("application/json", "application/yaml")
                },
            },
        },
    )
    async def compare_project_file(
        project_id: str,
        request: Request,
        format_name: str = Query(alias="format", pattern="^(json|yaml)$"),
    ) -> ProjectComparisonResponse:
        saved = await stored_project(project_id)
        content = await bounded_request_body(request)
        parser = import_project_json if format_name == "json" else import_project_yaml
        try:
            local = await run_in_threadpool(parser, content)
        except CalcFlowError as error:
            raise http_error(
                422, "Could not read a valid project-v3 document"
            ) from error
        return await run_in_threadpool(compare_projects, saved.root, local.root)

    @app.get(
        f"{API_PREFIX}/projects/{{project_id}}", response_model=ProjectDocumentResponse
    )
    async def get_project(project_id: str) -> ProjectDocumentResponse:
        return ProjectDocumentResponse.from_project(await stored_project(project_id))

    @app.put(
        f"{API_PREFIX}/projects/{{project_id}}",
        response_model=ProjectDocumentResponse,
        responses=PROJECT_INVALID_422,
    )
    async def put_project(
        project_id: str, request: ProjectCreateRequest
    ) -> ProjectDocumentResponse:
        project = request.to_project()
        if project.root["id"] != project_id:
            raise http_error(
                status.HTTP_409_CONFLICT,
                "path project ID does not match the document",
            )
        await validate_for_storage(project)
        try:
            await projects.put(project)
        except CalcFlowError as error:
            raise native_error(error, operation="put") from error
        return ProjectDocumentResponse.from_project(project)

    @app.delete(
        f"{API_PREFIX}/projects/{{project_id}}",
        status_code=status.HTTP_204_NO_CONTENT,
    )
    async def delete_project(project_id: str) -> Response:
        try:
            await projects.delete(project_id)
        except (CalcFlowError, KeyError) as error:
            raise native_error(error, operation="delete") from error
        return Response(status_code=status.HTTP_204_NO_CONTENT)

    @app.get(f"{API_PREFIX}/projects/{{project_id}}/export")
    async def export_project(
        project_id: str,
        format_name: str = Query(
            default="json", alias="format", pattern="^(json|yaml)$"
        ),
    ) -> PlainTextResponse:
        project = await stored_project(project_id)
        serializer = (
            export_project_json if format_name == "json" else export_project_yaml
        )
        try:
            document = await run_in_threadpool(serializer, project)
        except CalcFlowError as error:
            raise native_error(error, operation="export") from error
        media_type = "application/json" if format_name == "json" else "application/yaml"
        filename = quote(f"{project_id}.{format_name}", safe="")
        return PlainTextResponse(
            document,
            media_type=media_type,
            headers={"Content-Disposition": f"attachment; filename*=UTF-8''{filename}"},
        )

    @app.post(
        f"{API_PREFIX}/projects/{{project_id}}/validate",
        response_model=ValidationReport,
    )
    async def validate_stored_project(
        project_id: str, request: ProjectDraftRequest | None = None
    ) -> ValidationReport:
        project = await _execution_project(
            projects, project_id, request.project if request else None
        )
        return await _runtime_validation_report(project, runtime)


def register_preview_routes(
    app: FastAPI,
    projects: ProjectStoreProtocol,
    run_manager: RunManagerProtocol,
    runtime: RuntimeProtocol,
) -> None:
    """Run batch inputs through the bounded preview worker lifecycle."""

    preview_not_found = {
        404: {"description": "Batch preview not found", "model": HttpErrorResponse}
    }

    @app.post(
        f"{API_PREFIX}/previews",
        response_model=RunResponse,
        status_code=status.HTTP_202_ACCEPTED,
        responses=_EXECUTION_ERRORS,
    )
    async def create_preview(request: PreviewCreateRequest) -> RunResponse:
        project = await _execution_project(
            projects, request.project_id, request.project
        )
        if project.root["runtime"]["mode"] != "batch":
            raise http_error(
                status.HTTP_422_UNPROCESSABLE_CONTENT,
                "batch previews require runtime.mode 'batch'",
            )
        _require_valid(await _runtime_validation_report(project, runtime))
        try:
            return await run_in_threadpool(run_manager.submit, project, RunRequest())
        except (CalcFlowError, RuntimeError, ValueError) as error:
            raise http_error(
                status.HTTP_422_UNPROCESSABLE_CONTENT, str(error)
            ) from error

    async def stored_preview(preview_id: str) -> RunResponse:
        try:
            preview = await run_in_threadpool(run_manager.get, preview_id)
        except KeyError as error:
            raise http_error(status.HTTP_404_NOT_FOUND, str(error)) from error
        if not isinstance(preview, RunResponse):
            raise http_error(status.HTTP_404_NOT_FOUND, "batch preview not found")
        return preview

    @app.get(
        f"{API_PREFIX}/previews/{{preview_id}}",
        response_model=RunResponse,
        responses=preview_not_found,
    )
    async def get_preview(preview_id: str) -> RunResponse:
        return await stored_preview(preview_id)

    @app.delete(
        f"{API_PREFIX}/previews/{{preview_id}}",
        response_model=RunResponse,
        responses=preview_not_found,
    )
    async def cancel_preview(preview_id: str) -> RunResponse:
        await stored_preview(preview_id)
        return await run_in_threadpool(run_manager.cancel, preview_id)


def register_job_routes(
    app: FastAPI,
    projects: ProjectStoreProtocol,
    run_manager: RunManagerProtocol,
    runtime: RuntimeProtocol,
) -> None:
    """Attach the continuous-job lifecycle and event-stream routes."""

    job_not_found = {404: {"description": "Job not found", "model": HttpErrorResponse}}
    command_errors = {
        **job_not_found,
        422: {
            "description": "Job command rejected or invalid request",
            "content": {
                "application/json": {
                    "schema": {
                        "anyOf": [
                            {"$ref": "#/components/schemas/HttpErrorResponse"},
                            {"$ref": "#/components/schemas/HTTPValidationError"},
                        ]
                    }
                }
            },
        },
    }

    @app.post(
        f"{API_PREFIX}/jobs",
        response_model=JobResponse,
        status_code=status.HTTP_202_ACCEPTED,
        responses=_EXECUTION_ERRORS,
    )
    async def create_job(request: JobCreateRequest) -> JobResponse:
        project = await _execution_project(
            projects, request.project_id, request.project
        )
        _require_valid(await _runtime_validation_report(project, runtime))
        issues = await run_in_threadpool(stream_start_issues, project.root)
        if issues:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail=invalid_report_detail(issues),
            )
        try:
            return await run_in_threadpool(run_manager.submit_job, project)
        except KeyError as error:
            raise http_error(status.HTTP_404_NOT_FOUND, str(error)) from error
        except (RuntimeError, ValueError) as error:
            raise http_error(
                status.HTTP_422_UNPROCESSABLE_CONTENT, str(error)
            ) from error

    @app.get(f"{API_PREFIX}/jobs", response_model=tuple[JobResponse, ...])
    async def list_jobs() -> tuple[JobResponse, ...]:
        return await run_in_threadpool(run_manager.list_jobs)

    @app.get(
        f"{API_PREFIX}/jobs/{{job_id}}",
        response_model=JobResponse,
        responses=job_not_found,
    )
    async def get_job(job_id: str) -> JobResponse:
        try:
            return await run_in_threadpool(run_manager.get_job, job_id)
        except KeyError as error:
            raise http_error(status.HTTP_404_NOT_FOUND, str(error)) from error

    @app.get(
        f"{API_PREFIX}/jobs/{{job_id}}/checkpoint-usage",
        response_model=CheckpointUsage,
        responses=job_not_found,
    )
    async def get_checkpoint_usage(job_id: str, response: Response) -> CheckpointUsage:
        try:
            usage = await run_in_threadpool(run_manager.get_checkpoint_usage, job_id)
        except KeyError as error:
            raise http_error(status.HTTP_404_NOT_FOUND, str(error)) from error
        response.headers["Cache-Control"] = "no-store"
        return usage

    @app.get(
        f"{API_PREFIX}/jobs/{{job_id}}/outputs",
        response_model=JobOutputsResponse,
        responses=job_not_found,
    )
    async def get_job_outputs(job_id: str, response: Response) -> JobOutputsResponse:
        try:
            outputs = await run_in_threadpool(run_manager.get_job_outputs, job_id)
        except KeyError as error:
            raise http_error(status.HTTP_404_NOT_FOUND, str(error)) from error
        response.headers["Cache-Control"] = "no-store"
        return JobOutputsResponse(outputs=outputs)

    @app.post(
        f"{API_PREFIX}/jobs/{{job_id}}/checkpoint",
        response_model=JobResponse,
        responses=command_errors,
    )
    async def trigger_job_checkpoint(job_id: str) -> JobResponse:
        try:
            return await run_in_threadpool(run_manager.trigger_checkpoint, job_id)
        except KeyError as error:
            raise http_error(status.HTTP_404_NOT_FOUND, str(error)) from error
        except (RuntimeError, ValueError) as error:
            raise http_error(
                status.HTTP_422_UNPROCESSABLE_CONTENT, str(error)
            ) from error

    @app.post(
        f"{API_PREFIX}/jobs/{{job_id}}/shutdown",
        response_model=JobResponse,
        responses=command_errors,
    )
    async def shutdown_job(job_id: str) -> JobResponse:
        try:
            return await run_in_threadpool(run_manager.shutdown_job, job_id)
        except KeyError as error:
            raise http_error(status.HTTP_404_NOT_FOUND, str(error)) from error
        except RuntimeError as error:
            raise http_error(
                status.HTTP_422_UNPROCESSABLE_CONTENT, str(error)
            ) from error

    @app.post(
        f"{API_PREFIX}/jobs/{{job_id}}/cancel",
        response_model=JobResponse,
        responses=command_errors,
    )
    async def cancel_job(job_id: str) -> JobResponse:
        try:
            return await run_in_threadpool(run_manager.cancel_job, job_id)
        except KeyError as error:
            raise http_error(status.HTTP_404_NOT_FOUND, str(error)) from error
        except RuntimeError as error:
            raise http_error(
                status.HTTP_422_UNPROCESSABLE_CONTENT, str(error)
            ) from error

    @app.get(
        f"{API_PREFIX}/jobs/{{job_id}}/events",
        response_class=StreamingResponse,
        # Register the data model separately from the raw SSE response body.
        response_model=RunEvent,
        responses={
            **job_not_found,
            200: {
                "content": {
                    "text/event-stream": {
                        "schema": {"type": "string"},
                        "x-sse-data-schema": {"$ref": "#/components/schemas/RunEvent"},
                    }
                },
                "description": (
                    "SSE text stream. Each data field contains one JSON-encoded "
                    "RunEvent. Retry and keep-alive frames have no data. Resume after "
                    "Last-Event-ID. Missing or expired cursors replay from the "
                    f"oldest of the last {EVENT_REPLAY_LIMIT} events with original IDs."
                ),
            },
        },
    )
    async def get_job_events(
        job_id: str,
        last_event_id: int | None = Header(default=None, alias="Last-Event-ID"),
    ) -> StreamingResponse:
        try:
            await run_in_threadpool(run_manager.get_job, job_id)
        except KeyError as error:
            raise http_error(status.HTTP_404_NOT_FOUND, str(error)) from error

        async def stream() -> AsyncIterator[str]:
            after_sequence = last_event_id if last_event_id is not None else -1
            terminal = {
                RunStatus.COMPLETED,
                RunStatus.FAILED,
                RunStatus.CANCELLED,
                RunStatus.TIMED_OUT,
            }
            last_activity = monotonic()
            yield "retry: 500\n\n"
            while True:
                events, job_status = await run_in_threadpool(
                    run_manager.wait_for_events,
                    job_id,
                    after_sequence=after_sequence,
                    timeout=0.0,
                )
                if not events:
                    if job_status in terminal:
                        return
                    if monotonic() - last_activity >= 10.0:
                        yield ": keep-alive\n\n"
                        last_activity = monotonic()
                    await asyncio.sleep(0.5)
                    continue
                last_activity = monotonic()
                for event in events:
                    payload = _job_event_json(event)
                    yield (
                        f"id: {event.sequence}\nevent: {event.type}\n"
                        f"data: {payload}\n\n"
                    )
                    after_sequence = event.sequence
                if job_status in terminal:
                    return

        return StreamingResponse(
            stream(),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )
