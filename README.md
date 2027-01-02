# Calc Flow Studio

Calc Flow Studio is the local FastAPI and React companion application for
[Calc Flow](https://github.com/wegamekinglc/calc-flow). It serves the
batch-preview and continuous-job APIs under `/api/v3` together with the browser client for
editing, validating, previewing, and running Calc Flow projects locally.

## Install a release

Install and start the published Studio package with uv and Python 3.13 or newer.
The wheel bundles the React client and example data.

```bash
uv tool install --python 3.13 calc-flow-studio
calc-flow-web
```

Open `http://127.0.0.1:8765`. Start Studio from the directory where you want to
store its projects, checkpoints, and example outputs. See the
[release procedure](docs/release.md) for building a wheel from source or
publishing a new version.

## Layout

- `web-ui/backend/` — the `calc-flow-studio` Python package (FastAPI backend).
- `web-ui/src/` — the React/TypeScript client (Vite and React Flow 12).
- `web-ui/scripts/` — managed start/stop helpers and API-contract tooling.
- `schemas/` — the checked project-v3 JSON Schema for the supported core
  release floor.
- `docs/` — Studio guides.

## Requirements

- Python 3.13 or newer and uv.
- Node.js 20.19+ (20.x), 22.13+ (22.x), or 24+, with npm. CI uses 20.20.0.
- `calc-flow-python>=2026.12.13,<2027`.

Install the published core and the editable Studio package with:

```bash
uv sync --package calc-flow-studio --extra dev
```

CI runs the full backend and browser suites with the published `2026.12.13`
core wheel.

To test a source build, run this command from the Calc Flow core checkout:

```bash
uv build --wheel --config-setting 'build-args=--features pyo3/abi3-py313'
```

Then create the environment and overlay the core wheel:

```bash
uv sync --package calc-flow-studio --extra dev --no-install-workspace
uv pip install --python .venv/bin/python --no-deps /path/to/calc_flow_python-*.whl
uv pip install --python .venv/bin/python --no-deps --editable web-ui/backend
```

Use `uv run --no-sync` after installing a source-built core wheel to preserve
that installation. The managed start scripts also use the installed core.

## Run

After upgrading an existing checkout, rerun `uv sync --package calc-flow-studio
--extra dev` to refresh the dependencies. For a source-built core, reinstall
your wheel afterward and preserve it with `uv run --no-sync`.
Reinstall frontend dependencies with `npm --prefix web-ui ci`, then stop and
restart the managed services. Project documents still use format 3. If an
existing rolling project explicitly sets `graph.nodes[].operator.spec.numerical_profile`,
remove the field before importing or reopening the document. The core now uses
compensated sliding arithmetic for rolling floating-point aggregates.

Managed stream jobs write v4 checkpoint manifests. Jobs with v3 manifests,
DataFusion 55 SQL state, or Arrow 59 native ASOF state need a fresh lineage.
When upgrading from `2026.12.5`, also start a fresh lineage for table/array
bridge streams affected by the new array type or null handling rules.
For Float32 array inputs, `sqrt`, `log` and `exp` now return Float64.
Update any explicit output schemas for these results.
Stop Studio and move the affected project's checkpoint directory out of
`.calc-flow-checkpoints` before restarting the job. Keep the previous checkpoints
and sink output together for rollback. Use a fresh sink destination if replaying
the source would duplicate existing output. See the core's
[December upgrade notes](https://github.com/wegamekinglc/calc-flow/blob/calc-flow-python-v2026.12.13/CHANGELOG.md#2026-12).

Start the API and Vite server together from the repository root on macOS,
Linux, or WSL:

```bash
./web-ui/scripts/start_web_ui.sh
```

On native Windows PowerShell:

```powershell
.\web-ui\scripts\start_web_ui.ps1
```

Open `http://127.0.0.1:5173`. Logs and PID state are written to
`.calc-flow-web/`. Stop both managed process groups with the matching command
for your platform:

```bash
./web-ui/scripts/stop_web_ui.sh
```

```powershell
.\web-ui\scripts\stop_web_ui.ps1
```

To serve the frontend directly from the backend in this checkout, build it
first, then start only the API and open `http://127.0.0.1:8765`:

```bash
npm --prefix web-ui run build
uv run --no-sync --package calc-flow-studio calc-flow-web
```

The packaged Studio wheel includes those frontend assets.

For a batch project, click **运行批处理** and open **输出** to view the
calculated rows. For a stream project, click **启动任务** to read the
configured connector sources. The [Studio guide](docs/studio-guide.md) includes
a file-stream example and troubleshooting for graph names and input paths.
Click the indicator name at the top left, then choose **指标管理 → 加载示例**
to try the [Parquet strategy market value example](docs/studio-guide.md#run-the-strategy-market-value-example)
with ASOF Join in SQL batch or streaming mode.

See [web-ui/README.md](web-ui/README.md) for the development workflow and
[web-ui/backend/README.md](web-ui/backend/README.md) for the package contract.

## Verification

```bash
cd web-ui
npm ci
npm run sync:api
npm run build
npm test
npx playwright install chromium
npm run test:e2e
npm audit --omit=dev
cd backend
uv run --no-sync --project . pytest --cov=calc_flow_studio
```

The backend test suite enforces an 85% coverage floor. The running server's
project schema and OpenAPI project components follow the installed core.
`npm run sync:api` and `npm run build:wheel` generate the checked-in project
schema, OpenAPI, and TypeScript snapshots in an isolated Python 3.13 environment
using the [pinned API dependencies](web-ui/api-schema-constraints.txt),
including the `2026.12.13` core wheel.
Use `npm ci` to install the generator from the npm lockfile. CI checks the
snapshots against this toolchain.

CI splits Playwright by spec file across two runners. Each uses one worker
with its own local servers and temporary project data. The browser gate checks
both reports against the full test list and requires every case to pass,
allowing the configured retry. The wheel job verifies the SHA-256 digest of
the frontend build from the same workflow run before packaging its assets
and smoke-testing an isolated installation.

## License

Calc Flow Studio is licensed under Apache-2.0.
