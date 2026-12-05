"""Lower editor calculations into native Calc Flow project stages."""

from __future__ import annotations

import re
from collections import defaultdict
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from datetime import timedelta

import calc_flow as cf

from calc_flow_studio.market_value_example import load_initial_positions
from calc_flow_studio.python_project_bindings import input_tables, rebind_project


def _identifier(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


def _port(name: str, schema: list[dict]) -> dict:
    return {"name": name, "kind": "table", "required": True, "schema": schema}


@dataclass(frozen=True)
class _Snapshot:
    name: str
    rows: tuple[tuple[str, int], ...]


@dataclass(frozen=True)
class Table:
    """A table supplied by the project or derived by a calculation."""

    _graph: _Calculation
    _node: str
    _schema: list[dict]
    _event_time: str | None = None
    _sequence_by: tuple[str, ...] = ()

    def _input(self, by: tuple[str, ...] = ()) -> cf.TableExpr:
        return cf.table_input(
            "stage_input",
            schema=tuple(cf.Field(**field) for field in self._schema),
            entity_by=by,
            event_time=self._event_time,
            sequence_by=self._sequence_by,
        )

    def __getitem__(self, field: str) -> cf.ColumnExpr:
        return self._input()[field]

    def select(self, *fields: str, **columns: cf.ColumnExpr) -> Table:
        """Select output fields and name the results of row expressions."""
        return self._stage(
            "select", "expression", self._input().select(*fields, **columns)
        )

    def cumulative_sum(self, field: str, *, by: str, output: str) -> Table:
        """Accumulate a column by key in the input's event order."""
        source = self._input((by,))
        result = source.with_columns({output: cf.ts.cumulative_sum(source[field])})
        return self._stage("cumulative_sum", "rolling", result)

    def asof_join(
        self,
        right: Table,
        *,
        by: str,
        tolerance: timedelta,
        prefixes: tuple[str, str] = ("left", "right"),
    ) -> Table:
        """Match each left event to the latest eligible event for its key."""
        node = (
            cf.PipelineBuilder("stage")
            .stream_asof_join(
                "asof_join",
                left_schema=[cf.ArrowFieldSpec(**field) for field in self._schema],
                right_schema=[cf.ArrowFieldSpec(**field) for field in right._schema],
                spec=cf.AsofJoinSpec(
                    cf.AsofJoinSide(
                        [by], self._event_time, self._sequence_by, prefixes[0]
                    ),
                    cf.AsofJoinSide(
                        [by], right._event_time, right._sequence_by, prefixes[1]
                    ),
                    tolerance,
                    cf.AsofStateLimits(10_000, 16 * 1024**2),
                ),
            )
            .project["graph"]["nodes"][0]
        )
        return self._graph.add("asof_join", node, {"left": self, "right": right})

    def lookup(self, snapshot: _Snapshot, *, by: str, output: str) -> Table:
        """Add a value from a configured cross-section by key."""
        rows = [
            "('{}', CAST({} AS BIGINT))".format(key.replace("'", "''"), value)
            for key, value in snapshot.rows
        ]
        values = (
            "VALUES " + ", ".join(rows)
            if rows
            else "SELECT CAST(NULL AS VARCHAR), CAST(NULL AS BIGINT) WHERE FALSE"
        )
        name = _identifier(snapshot.name)
        query = f"""
            WITH {name}(lookup_key, lookup_value) AS ({values})
            SELECT input.*, {name}.lookup_value AS {_identifier(output)}
            FROM input LEFT JOIN {name} ON input.{_identifier(by)} = {name}.lookup_key
        """
        return self._stage(f"apply_{snapshot.name}", "sql", self._input().sql(query))

    def sum_by_time(self, field: str, *, time: str, output: str) -> Table:
        """Sum a field across all rows with the same event time."""
        result = cf.window.tumbling(
            self._input(),
            event_time=time,
            size_micros=1,
            aggregates=[cf.window.sum(field, output=output)],
        )
        return self._stage("sum_by_time", "window", result)

    def _stage(self, name: str, kind: str, result: cf.TableExpr) -> Table:
        program = cf.Program("stage", mode=self._graph.mode, outputs={"result": result})
        lowered = program.to_project().root["graph"]
        if kind == "expression":
            stage = self._expression_stage(name, lowered, program)
        else:
            node = next(
                node for node in lowered["nodes"] if node["operator"]["kind"] == kind
            )
            stage = self._graph.add(name, node, {"input": self})
        names = {field["name"] for field in stage._schema}
        return Table(
            self._graph,
            stage._node,
            stage._schema,
            self._event_time if self._event_time in names else None,
            self._sequence_by if set(self._sequence_by) <= names else (),
        )

    def _expression_stage(self, name: str, lowered: dict, program: cf.Program) -> Table:
        # Native lowering can materialize reused expressions in upstream nodes.
        dependencies: dict[str, dict[str, str]] = defaultdict(dict)
        for edge in lowered["edges"]:
            dependencies[edge["target_node"]][edge["target_port"]] = edge["source_node"]
        fragments = {"stage_input": self}
        for node in lowered["nodes"]:
            node_id = node["id"]
            if node_id == "stage_input":
                continue
            final = node_id == "result"
            parents = {
                port: fragments[source]
                for port, source in dependencies[node_id].items()
            } or {"input": self}
            if not node["output_ports"]:
                schema = (
                    [
                        {
                            "name": field.name,
                            "data_type": str(field.type).replace(", tz=", ", "),
                            "nullable": field.nullable,
                        }
                        for field in program.collect_schema()["result"]
                    ]
                    if final
                    else []
                )
                node["output_ports"] = [_port("output", schema)]
            fragments[node_id] = self._graph.add(
                name if final else f"{name}_step", node, parents
            )
        return fragments["result"]


@dataclass(frozen=True)
class Output:
    """Name a result in calculate() and optionally select its sink format."""

    table: Table
    format: str | None = None


class _Calculation:
    def __init__(self, project: dict) -> None:
        self.project = project
        self.mode = project["runtime"]["mode"]
        self.nodes: dict[str, dict] = {}
        self.edges: list[dict] = []
        self.parents: dict[str, list[str]] = {}
        self.sources: dict[str, str] = {}

    def _node_id(self, name: str) -> str:
        if name not in self.nodes:
            return name
        index = 2
        while f"{name}_{index}" in self.nodes:
            index += 1
        return f"{name}_{index}"

    def add(self, name: str, node: dict, parents: Mapping[str, Table]) -> Table:
        node_id = self._node_id(name)
        self.nodes[node_id] = {**node, "id": node_id}
        self.parents[node_id] = [source._node for source in parents.values()]
        for port, source in parents.items():
            self.edges.append(
                {
                    "source_node": source._node,
                    "source_port": "output",
                    "target_node": node_id,
                    "target_port": port,
                }
            )
        return Table(self, node_id, node["output_ports"][0]["schema"])

    def inputs(self) -> dict[str, Table | _Snapshot]:
        tables: dict[str, Table | _Snapshot] = {}
        for name, spec in input_tables(self.project).items():
            node = {
                "operator": {
                    "kind": "sql",
                    "query": "SELECT * FROM input",
                    "aliases": ["input"],
                },
                "input_ports": [_port("input", spec.schema)],
                "output_ports": [_port("output", spec.schema)],
            }
            stage = self.add(f"python_input_{name}", node, {})
            tables[name] = Table(
                self, stage._node, spec.schema, spec.event_time, spec.sequence_by
            )
            self.sources[stage._node] = spec.binding
        if {"market_quotes", "trade_flows"} <= tables.keys() and self.project[
            "id"
        ].startswith("market_value_"):
            tables["initial_positions"] = _Snapshot(
                "initial_positions", load_initial_positions()
            )
        return tables

    def finish(self, results: object) -> dict:
        if not isinstance(results, Mapping) or not results:
            raise ValueError(
                "calculate(inputs) must return a nonempty mapping of named outputs."
            )
        outputs = {}
        terminals = []
        for name, result in results.items():
            if not isinstance(name, str) or not re.fullmatch(
                r"[A-Za-z_]\w*", name, re.ASCII
            ):
                raise ValueError("Output names must be Python identifiers.")
            if isinstance(result, Table):
                result = Output(result)
            if not isinstance(result, Output) or not isinstance(result.table, Table):
                raise TypeError(
                    f"Output {name!r} must be a table or output(table, format=...)."
                )
            if result.table._graph is not self:
                raise ValueError(
                    f"Output {name!r} uses a table from another calculation."
                )
            if result.format is not None and not isinstance(result.format, str):
                raise TypeError(f"Output {name!r} format must be a string.")
            if name in self.nodes:
                raise ValueError(
                    f"Output name {name!r} is already used by a calculation stage."
                )
            schema = result.table._schema
            terminal = self.add(
                name,
                {
                    "operator": {
                        "kind": "sql",
                        "query": "SELECT * FROM input",
                        "aliases": ["input"],
                    },
                    "input_ports": [_port("input", schema)],
                    "output_ports": [_port("output", schema)],
                },
                {"input": result.table},
            )
            terminals.append(terminal._node)
            outputs[name] = result.format
        graph, sources = self._layout(terminals)
        return rebind_project(self.project, graph, sources, outputs)

    def _layout(self, terminals: list[str]) -> tuple[dict, dict[str, str]]:
        visible: set[str] = set()
        remaining = terminals.copy()
        while remaining:
            node_id = remaining.pop()
            if node_id not in visible:
                visible.add(node_id)
                remaining.extend(self.parents[node_id])

        depths: dict[str, int] = {}
        columns: dict[int, list[str]] = defaultdict(list)
        for node_id in self.nodes:
            if node_id in visible:
                depth = max(
                    (depths[parent] + 1 for parent in self.parents[node_id]), default=0
                )
                depths[node_id] = depth
                columns[depth].append(node_id)

        for depth, column in columns.items():
            for row, node_id in enumerate(column):
                self.nodes[node_id]["position"] = {
                    "x": 80 + 260 * depth,
                    "y": 60 + 150 * row,
                }
        graph = {
            **self.project["graph"],
            "nodes": [
                node for node_id, node in self.nodes.items() if node_id in visible
            ],
            "edges": [edge for edge in self.edges if edge["target_node"] in visible],
        }
        source_nodes = {
            node_id: self.sources[node_id] for node_id in visible & self.sources.keys()
        }
        sources = {
            binding: "input" if len(source_nodes) == 1 else f"{node_id}.input"
            for node_id, binding in source_nodes.items()
        }
        return graph, sources


def compile_calculation(calculate: Callable, project: dict) -> dict:
    graph = _Calculation(project)
    return graph.finish(calculate(graph.inputs()))
