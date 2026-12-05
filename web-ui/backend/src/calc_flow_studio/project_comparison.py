"""Compare normalized project documents without exposing inline data or credentials."""

from __future__ import annotations

import json
from collections import defaultdict
from collections.abc import Iterator
from itertools import islice, zip_longest
from typing import Any, Literal

from calc_flow_studio.models import StrictModel

_MAX_DIFFERENCES = 100
_MISSING = object()
_IDENTITIES = {
    "nodes": ("id",),
    "edges": ("source_node", "source_port", "target_node", "target_port"),
    "input_ports": ("name",),
    "output_ports": ("name",),
    "sources": ("binding",),
    "sinks": ("binding",),
    "static_inputs": ("name",),
    "data_sources": ("input",),
}
_REDACTED = {"data", "secrets", "query", "expression", "filter", "options", "root"}
type Path = tuple[str, ...]


class ProjectDifference(StrictModel):
    path: str
    change: Literal["added", "removed", "changed"]
    redacted: bool
    before: str | None
    after: str | None


class ProjectComparisonResponse(StrictModel):
    differences: list[ProjectDifference]
    truncated: bool


def _by_identity(items: list[dict], fields: tuple[str, ...]) -> dict[str, object]:
    grouped = defaultdict(list)
    for item in items:
        values = [item[field] for field in fields]
        identity = str(values[0]) if len(values) == 1 else json.dumps(values)
        grouped[identity].append(item)
    return {
        key: group[0] if len(group) == 1 else group for key, group in grouped.items()
    }


def _pointer(path: Path) -> str:
    full = "/" + "/".join(part.replace("~", "~0").replace("/", "~1") for part in path)
    return full if len(full) <= 512 else full[:511] + "…"


def _describe(value: object) -> str | None:
    if value is _MISSING:
        return None
    if isinstance(value, list):
        return f"{len(value)} items"
    if isinstance(value, dict):
        return f"{len(value)} fields"
    if value is None:
        return "null"
    text = str(value)
    return text if len(text) <= 256 else text[:255] + "…"


def _differences(
    before: Any, after: Any, path: Path = (), *, field: str = ""
) -> Iterator[ProjectDifference]:
    redacted = field in _REDACTED
    if not redacted and isinstance(before, dict) and isinstance(after, dict):
        for key in sorted(before.keys() | after.keys()):
            yield from _differences(
                before.get(key, _MISSING),
                after.get(key, _MISSING),
                (*path, key),
                field=key,
            )
        return
    if not redacted and isinstance(before, list) and isinstance(after, list):
        if field in _IDENTITIES:
            fields = _IDENTITIES[field]
            left, right = _by_identity(before, fields), _by_identity(after, fields)
            for key in sorted(left.keys() | right.keys()):
                yield from _differences(
                    left.get(key, _MISSING), right.get(key, _MISSING), (*path, key)
                )
        else:
            for index, (left, right) in enumerate(
                zip_longest(before, after, fillvalue=_MISSING)
            ):
                yield from _differences(left, right, (*path, str(index)))
        return
    if (
        type(before) is not type(after)
        or before != after
        or (
            redacted
            and isinstance(before, dict | list)
            and json.dumps(before, sort_keys=True) != json.dumps(after, sort_keys=True)
        )
    ):
        change = (
            "added"
            if before is _MISSING
            else "removed"
            if after is _MISSING
            else "changed"
        )
        yield ProjectDifference(
            path=_pointer(path),
            change=change,
            redacted=redacted,
            before=None if redacted else _describe(before),
            after=None if redacted else _describe(after),
        )


def compare_projects(before: dict, after: dict) -> ProjectComparisonResponse:
    differences = list(islice(_differences(before, after), _MAX_DIFFERENCES + 1))
    return ProjectComparisonResponse(
        differences=differences[:_MAX_DIFFERENCES],
        truncated=len(differences) > _MAX_DIFFERENCES,
    )
