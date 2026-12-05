"""Check the Studio calendar version before building a release wheel."""

import argparse
import json
import tomllib
from datetime import date
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import urlopen

WEB_UI = Path(__file__).resolve().parents[1]


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--tag", help="Annotated Studio release tag name")
    args = parser.parse_args()

    with (WEB_UI / "backend/pyproject.toml").open("rb") as stream:
        project = tomllib.load(stream)["project"]
    version = project["version"]
    try:
        release_date = date(*map(int, version.split(".")))
    except (TypeError, ValueError):
        parser.error(f"Invalid calendar version {version!r}; expected YYYY.M.D")
    if release_date.year < 1000 or version != (
        f"{release_date.year}.{release_date.month}.{release_date.day}"
    ):
        parser.error(f"Invalid calendar version {version!r}; expected YYYY.M.D")

    package = json.loads((WEB_UI / "package.json").read_text(encoding="utf-8"))
    lock = json.loads((WEB_UI / "package-lock.json").read_text(encoding="utf-8"))
    for field, metadata in (
        ("package.json", package),
        ("package-lock.json", lock),
        ('package-lock.json packages[""]', lock["packages"][""]),
    ):
        if metadata.get("version") != version:
            parser.error(f"{field} must use Studio version {version}")

    if args.tag is not None:
        expected_tag = f"{project['name']}-v{version}"
        if args.tag != expected_tag:
            parser.error(f"Expected release tag {expected_tag}, got {args.tag}")
        check_pypi(project["name"], version)

    print(version)


def check_pypi(name: str, version: str) -> None:
    url = f"https://pypi.org/pypi/{name}/{version}/json"
    try:
        with urlopen(url, timeout=15):
            pass
    except HTTPError as error:
        if error.code == 404:
            return
        raise SystemExit(f"PyPI returned HTTP {error.code} for {url}") from error
    except (URLError, TimeoutError) as error:
        raise SystemExit(f"Unable to reach PyPI: {error}") from error
    raise SystemExit(f"PyPI already has {name} {version}")


if __name__ == "__main__":
    main()
