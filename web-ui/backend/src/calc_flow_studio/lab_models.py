"""Workspace objects live outside the portable project-v3 document."""

from __future__ import annotations

import hashlib
import json
from datetime import datetime
from typing import Literal

from pydantic import Field, model_validator

from calc_flow_studio.models import InputPayload, JSONValue, StrictModel


class LabField(StrictModel):
    name: str = Field(min_length=1, max_length=256)
    data_type: str
    nullable: bool
    role: Literal["value", "dimension", "event_time", "sequence"]
    description: str = Field(max_length=512)


class SourceDraft(StrictModel):
    key: str = Field(pattern=r"^[a-zA-Z][a-zA-Z0-9_-]{0,39}$")
    name: str = Field(min_length=1, max_length=120)
    kind: Literal["table", "file", "stream"]
    format: Literal["csv", "json", "arrow_ipc", "parquet"]
    content: str = Field(max_length=8 * 1024 * 1024)
    origin: str = Field(max_length=2048)
    fields: list[LabField] = Field(max_length=128)
    parent: int = Field(ge=0, le=999999)
    delay_ms: int = Field(ge=0, le=86400000)

    @model_validator(mode="after")
    def consistent(self) -> SourceDraft:
        if not self.name.strip():
            raise ValueError("请输入数据源名称")
        if self.kind == "stream":
            if not self.origin.strip() or self.format == "arrow_ipc" or self.content:
                raise ValueError("请指定流式文件的服务端路径及格式")
        elif not self.content or self.format == "parquet":
            raise ValueError("请输入表数据或上传文件")
        names = [f.name for f in self.fields]
        if len(names) != len(set(names)) or any(not n.strip() for n in names):
            raise ValueError("字段名不能为空或重复")
        for role in ("event_time", "sequence"):
            if sum(f.role == role for f in self.fields) > 1:
                raise ValueError("事件时间、序列号各只能指定一个字段")
        for field in self.fields:
            if field.role == "event_time" and not field.data_type.startswith(
                "timestamp["
            ):
                raise ValueError("事件时间需要 timestamp 类型")
            if field.role == "sequence" and "int" not in field.data_type:
                raise ValueError("序列号需要整数类型")
        return self


class SourceSample(StrictModel):
    fields: list[LabField]
    rows: list[dict[str, JSONValue]]
    total: int | None
    ipc: str


class SourceVersion(StrictModel):
    definition: SourceDraft
    sample: SourceSample
    version: int
    published: datetime | None


class SourceHeader(StrictModel):
    key: str
    name: str
    kind: Literal["table", "file", "stream"]
    version: int
    published: datetime | None
    signature: str


class InputRef(StrictModel):
    port: str
    label: str
    signature: str
    fields: list[str]


class RunPlan(StrictModel):
    name: str
    graph: dict
    inputs: list[InputRef]


class InputReading(StrictModel):
    at: datetime
    rows: int


class ResultRun(StrictModel):
    input_signature: str | None
    readings: list[InputReading]
    outputs: list[str]
    id: str
    project_id: str
    name: str
    mode: Literal["stream", "batch"]
    created_at: datetime
    status: str


def signature(config: dict) -> str:
    raw = json.dumps(config, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(raw.encode()).hexdigest()


def stream_signature(source: dict) -> str:
    watermark = source.get("watermark") or {}
    options = dict(source.get("options", {}))
    if options.get("schema") == source.get("schema"):
        options.pop("schema", None)
    return signature(
        {
            "connector": source["connector"],
            "options": options,
            "schema": source.get("schema", []),
            "watermark": {
                k: watermark.get(k) for k in ("policy", "column", "delay_ms")
            },
        }
    )


def capture_plan(
    root: dict, *, overrides: dict[str, InputPayload] | None = None
) -> RunPlan:
    # Exclude raw input payloads, connector options, secrets, sink paths and state.
    inputs = []
    for source in root.get("data_sources", []):
        port = source["input"]
        override = overrides.get(port) if overrides else None
        if override is None:
            label = source["id"]
            payload = {"format": source["format"], "data": source["data"]}
        else:
            label = override.source_id or source["id"]
            payload = {"format": override.format, "data": override.data}
        inputs.append(
            InputRef(
                port=port,
                label=label,
                fields=[],
                signature=signature(payload),
            )
        )
    for source in root.get("sources", []):
        inputs.append(
            InputRef(
                port=source["binding"],
                label=source["connector"]["name"],
                fields=[f["name"] for f in source.get("schema", [])],
                signature=stream_signature(source),
            )
        )
    return RunPlan(name=root["name"], graph=root["graph"], inputs=inputs)
