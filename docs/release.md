# Calc Flow Studio releases

Studio publishes a single `py3-none-any` wheel to PyPI. It contains the FastAPI
service, the built React client, and the sample Parquet data and Python source.
Installation requires Python 3.13 or newer and a platform supported by the
Studio package's `calc-flow-python` and `pyarrow` dependencies. Node.js is only
needed when building from source.

## Build locally

From the repository root, with Python, uv, Node.js, and npm installed, run:

```bash
npm --prefix web-ui ci
npm --prefix web-ui run build:wheel
```

The build synchronizes the API snapshots, compiles the frontend, and writes
`dist/calc_flow_studio-<version>-py3-none-any.whl`. To try the wheel locally,
run `uv tool install --python 3.13` with the wheel's path, then `calc-flow-web`.

## Configure Trusted Publishing

Create the `pypi` environment in the GitHub repository. Configure a
[pending Trusted Publisher](https://docs.pypi.org/trusted-publishers/creating-a-project-through-oidc/)
in your PyPI account before the first upload.

| Field | Value |
| --- | --- |
| PyPI project | `calc-flow-studio` |
| GitHub owner | `wegamekinglc` |
| GitHub repository | `calc-flow-studio` |
| Workflow filename | `release.yml` |
| GitHub environment | `pypi` |

## Publish a new version

1. Set the calendar version (`YYYY.M.D`) in `web-ui/backend/pyproject.toml`.
   From the repository root, run `npm --prefix web-ui version "$version"
   --no-git-tag-version` with `version` set to that value. This updates the
   npm manifest and lockfile. Run `npm --prefix web-ui run sync:api` and commit
   the updated OpenAPI snapshot with the version changes.
2. Merge the release changes after CI passes. Run **Calc Flow Studio package
   release** manually on `main` in GitHub Actions. The rehearsal checks the
   wheel metadata, installs the package in a clean environment, and verifies
   the bundled frontend, API, and examples. It retains the wheel and checksum
   as an Actions artifact.
3. From the reviewed `main` head, set `version` to the package version and push
   its annotated tag:

   ```bash
   tag="calc-flow-studio-v${version:?set the Studio package version}"
   git tag -a "$tag" -m "Release calc-flow-studio $version"
   git push origin "$tag"
   ```

4. The tag run checks that the tag points to the current `main` head, matches
   the package version, and identifies an unused PyPI version. After the same
   build and verification, it checks the downloaded wheel's checksum and
   publishes that wheel through the `pypi` environment. Confirm the wheel is
   listed on the [PyPI project page](https://pypi.org/project/calc-flow-studio/).
