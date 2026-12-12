"""Read-only sample inputs. Version zero is outside the user publication sequence."""

from functools import cache
from pathlib import Path

from calc_flow_studio.lab_models import (
    LabField,
    SourceDraft,
    SourceSample,
    SourceVersion,
)
from calc_flow_studio.market_value_example import encode_example_table, example_tables
from calc_flow_studio.output_preview import json_safe

_FIELDS = {
    "event_time": ("event_time", "事件时间（UTC）"),
    "contract": ("dimension", "合约代码"),
    "sequence": ("sequence", "同一合约下的事件序号"),
    "price_cents": ("value", "合约价格（分）"),
    "contract_multiplier": ("value", "合约乘数"),
    "quantity_delta": ("value", "成交数量变化，买入为正，卖出为负"),
    "initial_position": ("value", "开盘时的持仓数量"),
    "price": ("value", "每分钟收盘价（元）"),
    "volume": ("value", "每分钟成交量（份）"),
}


def _field(name: str, dtype: str, nullable: bool = False) -> LabField:
    role, description = _FIELDS[name]
    return LabField(
        name=name,
        data_type=dtype,
        nullable=nullable,
        role=role,
        description=description,
    )


def _intraday() -> SourceDraft:
    csv = Path(__file__).with_name("example_data") / "intraday_quotes.csv"
    return SourceDraft(
        key="intraday_quotes",
        name="分时行情",
        kind="table",
        format="csv",
        content=csv.read_text(encoding="utf-8"),
        origin="",
        parent=0,
        delay_ms=0,
        fields=[
            _field("event_time", "timestamp[us, UTC]"),
            _field("contract", "string"),
            _field("price", "float64"),
            _field("volume", "int64"),
        ],
    )


@cache
def sample_sources() -> dict[str, SourceVersion]:
    """Build only from trusted package files. Never open a submitted stream path."""
    # Loading Studio should not pre-import the executable module of the worker.
    from calc_flow_studio.lab_worker import convert, infer_type

    result: dict[str, SourceVersion] = {}

    def add(draft: SourceDraft, sample: SourceSample) -> None:
        result[draft.key] = SourceVersion(
            definition=draft, sample=sample, version=0, published=None
        )

    intraday = _intraday()
    add(intraday, convert(intraday, preview_rows=60))
    for path, table in example_tables().items():
        key = path.stem
        name = {
            "market_quotes": "合约行情",
            "trade_flows": "成交流水",
            "initial_positions": "期初持仓",
        }[key]
        fields = [_field(f.name, infer_type(f.type), f.nullable) for f in table.schema]
        ipc = encode_example_table(table)
        preview = SourceSample(
            fields=fields,
            rows=json_safe(table.to_pylist(), lossless_integers=True),
            total=table.num_rows,
            ipc=ipc,
        )
        add(
            SourceDraft(
                key=key,
                name=name,
                kind="file",
                format="arrow_ipc",
                origin=path.name,
                content=ipc,
                fields=fields,
                parent=0,
                delay_ms=0,
            ),
            preview,
        )
        if key != "initial_positions":
            add(
                SourceDraft(
                    key=key + "_stream",
                    name=name + "回放",
                    kind="stream",
                    format="parquet",
                    origin=str(path),
                    content="",
                    fields=fields,
                    parent=0,
                    delay_ms=1,
                ),
                preview.model_copy(update={"ipc": ""}),
            )
    return result
