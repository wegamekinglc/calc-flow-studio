"""Syntax diagnostics that do not execute project code."""

from __future__ import annotations

import json
import re

from calc_flow import PipelineBuilder, Runtime
from fastapi import FastAPI
from pydantic import Field

from calc_flow_studio.models import StrictModel

MAX_CODE_LENGTH = 65_536
_SQL_LOCATION = re.compile(r" at Line: (\d+), Column: (\d+)")


class CodeCheckRequest(StrictModel):
    source: str = Field(max_length=MAX_CODE_LENGTH)


class CodeDiagnostic(StrictModel):
    message: str
    line: int | None = None
    column: int | None = None


class CodeDiagnostics(StrictModel):
    diagnostics: tuple[CodeDiagnostic, ...] = ()


def register_sql_diagnostics_route(app: FastAPI, runtime: Runtime) -> None:
    @app.post("/api/v3/sql/check", response_model_exclude_none=True)
    def check_sql(request: CodeCheckRequest) -> CodeDiagnostics:
        graph = PipelineBuilder("sql-syntax").sql("check", request.source).project
        report = runtime.validation_report(json.dumps(graph))
        diagnostics = []
        for issue in report["issues"]:
            message = issue["message"]
            location = _SQL_LOCATION.search(message)
            if location:
                message = (
                    _SQL_LOCATION.sub("", message, count=1)
                    .removeprefix('invalid query: SQL error: ParserError("')
                    .removesuffix('")')
                )
            diagnostics.append(
                CodeDiagnostic(
                    message=message,
                    line=int(location[1]) if location else None,
                    column=int(location[2]) if location else None,
                )
            )
        return CodeDiagnostics(diagnostics=tuple(diagnostics))
