"""Compile trusted local Python drafts into data-only Studio projects."""

from __future__ import annotations

import json
import subprocess
import sys
from collections.abc import Awaitable, Callable
from pathlib import Path
from tempfile import TemporaryDirectory
from types import CodeType

from calc_flow import ProjectDocument as CoreProjectDocument
from fastapi import APIRouter, FastAPI, Request, Response, status
from fastapi.routing import APIRoute
from starlette.types import Message

from calc_flow_studio.code_diagnostics import (
    MAX_CODE_LENGTH,
    CodeCheckRequest,
    CodeDiagnostic,
    CodeDiagnostics,
)
from calc_flow_studio.models import (
    HttpErrorResponse,
    ProjectCreateRequest,
    ProjectDocument,
    RequestError,
    StrictModel,
)
from calc_flow_studio.python_calculation import Output, compile_calculation
from calc_flow_studio.web_errors import MAX_PROJECT_IMPORT_BYTES, http_error

_SOURCE_FILENAME = "<studio-python>"
_BUILD_TIMEOUT_SECONDS = 10
_MAX_ERROR_CHARS = 4_000
_MAX_WORKER_OUTPUT_BYTES = MAX_PROJECT_IMPORT_BYTES + 1024


# A source code point can occupy two JSON surrogate escapes.
_MAX_HTTP_BODY_BYTES = MAX_PROJECT_IMPORT_BYTES + MAX_CODE_LENGTH * 12 + 1024


class PythonCompileRequest(CodeCheckRequest):
    project: ProjectCreateRequest


class PythonCompileInvalidResponse(StrictModel):
    detail: str | list[RequestError]


class _BoundedAuthoringRoute(APIRoute):
    def get_route_handler(self) -> Callable[[Request], Awaitable[Response]]:
        handle = super().get_route_handler()

        async def bounded_handler(request: Request) -> Response:
            remaining = _MAX_HTTP_BODY_BYTES

            async def receive() -> Message:
                nonlocal remaining
                message = await request.receive()
                remaining -= len(message.get("body", b""))
                if remaining < 0:
                    raise http_error(
                        status.HTTP_413_CONTENT_TOO_LARGE,
                        "The Python request exceeds the size limit.",
                    )
                return message

            return await handle(Request(request.scope, receive=receive))

        return bounded_handler


class _BuildError(ValueError):
    pass


def _code(source: str) -> CodeType:
    return compile(source, _SOURCE_FILENAME, "exec", dont_inherit=True)


def _syntax_diagnostic(error: SyntaxError) -> CodeDiagnostic:
    return CodeDiagnostic(
        message=error.msg,
        line=error.lineno if error.lineno and error.lineno > 0 else None,
        column=error.offset if error.offset and error.offset > 0 else None,
    )


def _project_identity(project: object) -> tuple[str, str]:
    if not isinstance(project, dict):
        raise _BuildError("The project must be a JSON object.")
    project_id = project.get("id")
    runtime = project.get("runtime")
    mode = runtime.get("mode") if isinstance(runtime, dict) else None
    if not isinstance(project_id, str) or not project_id:
        raise _BuildError("The project must supply an id.")
    if mode not in ("batch", "stream"):
        raise _BuildError("The project runtime mode must be batch or stream.")
    return project_id, mode


def _json_bytes(value: object) -> bytes:
    return json.dumps(value, allow_nan=False, separators=(",", ":")).encode()


def _worker_error(error: BaseException) -> str:
    if isinstance(error, _BuildError):
        return str(error)
    if isinstance(error, SyntaxError):
        line = error.lineno
    else:
        line = None
        trace = error.__traceback__
        while trace is not None:
            if trace.tb_frame.f_code.co_filename == _SOURCE_FILENAME:
                line = trace.tb_lineno
            trace = trace.tb_next
    location = f" at line {line}" if line is not None else ""
    text = f"{type(error).__name__}{location}: {error}"[:_MAX_ERROR_CHARS]
    return text.encode(errors="replace").decode()


def _run_build_worker(output_path: str) -> None:
    """Entrypoint called only in the dedicated local subprocess."""
    try:
        request = json.load(sys.stdin.buffer)
        namespace: dict[str, object] = {
            "__name__": "__studio_project__",
            "output": Output,
        }
        exec(_code(request["source"]), namespace)
        calculate = namespace.get("calculate")
        build = namespace.get("build")
        if callable(calculate):
            result = compile_calculation(calculate, request["project"])
        elif callable(build):
            result = build(request["project"])
        else:
            raise _BuildError(
                "Define a callable build(project) or calculate(inputs) function."
            )
        if isinstance(result, CoreProjectDocument):
            result = result.root
        if not isinstance(result, dict):
            raise _BuildError("build(project) must return a dict or ProjectDocument.")
        response = _json_bytes({"project": result})
        if len(response) > _MAX_WORKER_OUTPUT_BYTES:
            raise _BuildError("The compiled project exceeds the 10 MiB limit.")
    except BaseException as error:
        response = _json_bytes({"error": _worker_error(error)})
    Path(output_path).write_bytes(response)


def _run_build(source: str, project: object) -> CoreProjectDocument:
    original_id, original_mode = _project_identity(project)
    try:
        project_json = _json_bytes(project)
    except (TypeError, ValueError, RecursionError) as error:
        raise _BuildError("The project must contain data-only JSON values.") from error
    if len(project_json) > MAX_PROJECT_IMPORT_BYTES:
        raise _BuildError("The input project exceeds the 10 MiB limit.")
    payload = b'{"source":' + _json_bytes(source) + b',"project":' + project_json + b"}"
    with TemporaryDirectory(prefix="calc-flow-python-build-") as directory:
        output_path = Path(directory) / "result.json"
        worker = subprocess.run(
            [
                sys.executable,
                "-c",
                "import sys; from calc_flow_studio.python_authoring import "
                "_run_build_worker; _run_build_worker(sys.argv[1])",
                str(output_path),
            ],
            input=payload,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=_BUILD_TIMEOUT_SECONDS,
            check=False,
        )
        if worker.returncode != 0 or not output_path.is_file():
            raise _BuildError(
                f"The Python build worker exited without a project (exit "
                f"code {worker.returncode})."
            )
        with output_path.open("rb") as output:
            response = output.read(_MAX_WORKER_OUTPUT_BYTES + 1)
    if len(response) > _MAX_WORKER_OUTPUT_BYTES:
        raise _BuildError("The compiled project exceeds the 10 MiB limit.")
    envelope = json.loads(response)
    if "error" in envelope:
        raise _BuildError(envelope["error"])
    built = envelope["project"]
    built_id, built_mode = _project_identity(built)
    if built_id != original_id:
        raise _BuildError("build(project) must preserve the project id.")
    if built_mode != original_mode:
        raise _BuildError("build(project) must preserve the selected runtime mode.")
    return CoreProjectDocument.model_validate(built)


def register_python_authoring_routes(app: FastAPI) -> None:
    router = APIRouter(route_class=_BoundedAuthoringRoute)
    request_too_large = {
        413: {
            "description": "Python request exceeds the size limit",
            "model": HttpErrorResponse,
        }
    }

    @router.post(
        "/api/v3/python/check",
        response_model_exclude_none=True,
        responses=request_too_large,
    )
    def check_python(request: CodeCheckRequest) -> CodeDiagnostics:
        try:
            _code(request.source)
        except SyntaxError as error:
            return CodeDiagnostics(diagnostics=(_syntax_diagnostic(error),))
        except UnicodeError:
            return CodeDiagnostics(
                diagnostics=(
                    CodeDiagnostic(message="Python source must be valid UTF-8."),
                )
            )
        except RecursionError:
            return CodeDiagnostics(
                diagnostics=(
                    CodeDiagnostic(message="Python expression is too deeply nested."),
                )
            )
        return CodeDiagnostics()

    @router.post(
        "/api/v3/python/compile",
        response_model=ProjectDocument,
        responses={
            **request_too_large,
            422: {
                "description": "Invalid request or Python build failed",
                "model": PythonCompileInvalidResponse,
            },
            503: {
                "description": "Python build worker is unavailable",
                "model": HttpErrorResponse,
            },
            504: {"description": "Python build timed out", "model": HttpErrorResponse},
        },
    )
    def compile_python(
        request: PythonCompileRequest, response: Response
    ) -> ProjectDocument:
        try:
            document = _run_build(request.source, request.project.root)
        except subprocess.TimeoutExpired as error:
            raise http_error(
                status.HTTP_504_GATEWAY_TIMEOUT,
                f"Python build timed out after {_BUILD_TIMEOUT_SECONDS} seconds.",
            ) from error
        except (ValueError, KeyError, TypeError) as error:
            raise http_error(
                status.HTTP_422_UNPROCESSABLE_CONTENT, str(error)
            ) from error
        except OSError as error:
            raise http_error(
                status.HTTP_503_SERVICE_UNAVAILABLE,
                "Could not run the Python build worker.",
            ) from error
        response.headers["Cache-Control"] = "no-store"
        return ProjectDocument.from_project(document)

    app.include_router(router)
