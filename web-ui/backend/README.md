# Calc Flow Studio

`calc-flow-studio` packages the local FastAPI service and built React client for
Calc Flow. It requires `calc-flow-python>=2026.12.13,<2027` and serves
the batch-preview and continuous-job APIs under `/api/v3`.

Install a published Studio wheel with uv and start the loopback-only service
from your working directory. The wheel includes the React assets.

```bash
uv tool install --python 3.13 calc-flow-studio
calc-flow-web
```

Open `http://127.0.0.1:8765`. The server rejects non-loopback hosts by default.
HTTP clients can read a launch-specific token from `GET /api/v3/session` and
send it as `X-Calc-Flow-Session` on `POST`, `PUT`, `PATCH`, and `DELETE` requests.
The browser client handles this automatically. Cross-origin requests must come
from the local Studio development origin.
See the [Studio guide](https://github.com/wegamekinglc/calc-flow-studio/blob/main/docs/studio-guide.md)
for execution and configuration, and the [development requirements](https://github.com/wegamekinglc/calc-flow-studio#requirements)
for installing a source-built core wheel.

`GET /api/v3/examples/strategy-market-value?mode=batch` returns a fresh editable
project backed by a packaged Parquet opening-position snapshot and two Parquet
event histories for quotes and trade flows. Use `mode=stream` for a paced replay
with Parquet output. Each job gets a fresh checkpoint and output directory.
To run a draft without saving it, send it as `project` alongside `project_id`
to the preview or job endpoint. Save projects through `POST /api/v3/projects`.

`GET /api/v3/examples/strategy-market-value/python` returns the editable Python
source. `POST /api/v3/python/compile` takes `source` and `project`, runs
`calculate(inputs)` in a local Python worker, and returns the generated project
with input schemas from the project and an automatic graph layout. Existing
drafts using `build(project)` remain supported.
`POST /api/v3/python/check` and `POST /api/v3/sql/check` accept `source` and
return syntax diagnostics without executing the submitted code.

Batch execution uses the project's input data and bounded preview options.

| Method   | Path                         | Behavior                         |
|----------|------------------------------|----------------------------------|
| `POST`   | `/api/v3/previews`            | Submit `{"project_id": "..."}`   |
| `GET`    | `/api/v3/previews/{id}`       | Read status and bounded results  |
| `DELETE` | `/api/v3/previews/{id}`       | Cancel an active preview         |

Preview states include `pending`, `running`, `completed`, `failed`, `cancelled`,
and `timed_out`. Completed responses contain output schemas, rows, truncation
flags, and execution diagnostics. Batch table rows, array data, metadata and
stream preview rows use decimal strings for integers outside JavaScript's
safe range, including nested values.

Stream jobs use `/api/v3/jobs` and persist
their output through configured sinks. `GET /api/v3/jobs/{job_id}/outputs`
returns bounded previews of committed Parquet file sink rows, keyed by output
binding. Interactive API documentation is served at `/docs`; the old v2 run
endpoints remain removed.

`GET /api/v3/jobs/{job_id}/checkpoint-usage` reads the latest working
directory quota sample for that job. It returns no paths and does no I/O
on the directory. `limit_bytes` and available `used_bytes` are decimal
strings. While `status` is `pending`, `sampled_at` and `used_bytes` are null.
An `available` sample has a UTC timestamp and total bytes, including earlier
runs in a shared directory. A failed directory check reports `unavailable`
with the attempt time and null usage, and fails the job under the disk limit
policy. The numeric limit is exceeded only when usage is strictly greater.

`GET /api/v3/jobs/{job_id}/events` retains the latest 1,024 events per job.
Reconnect with `Last-Event-ID` to resume after that event. A missing or
expired cursor starts at the oldest retained event. IDs stay monotonic, so a
gap identifies events that have expired. The input readings in the results
list still use the last 60 events. Progress events omit the aggregate
`watermark` when the Arrow timestamp is outside the datetime range.
Per-side Join watermarks retain their signed decimal microseconds.

Calc Flow Studio is licensed under Apache-2.0.
