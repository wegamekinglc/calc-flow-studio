"""Python authoring sources for the Studio editor."""

from pathlib import Path

_MARKET_VALUE_SOURCE = Path(__file__).with_name("example_data") / "market_value.py.txt"


def market_value_python_source() -> str:
    return _MARKET_VALUE_SOURCE.read_text(encoding="utf-8")
