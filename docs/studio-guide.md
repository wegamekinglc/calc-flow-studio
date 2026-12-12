# Studio

[Documentation](../README.md) / Studio

Calc Flow Studio edits project-v3 documents, previews finite batch calculations,
and operates continuous jobs on a local computer. Install and start it using
the repository [requirements](../README.md#requirements) and
[run instructions](../README.md#run).
The packaged application opens at `http://127.0.0.1:8765`; the managed
development frontend opens at `http://127.0.0.1:5173`.

## Edit a calculation

Use the order-total calculation in
[01_datafusion_pipeline.py](https://github.com/wegamekinglc/calc-flow/blob/main/examples/01_datafusion_pipeline.py) as a small
calculation to understand: Python expressions calculate `gross`, then filter
and select the large orders. Export a reusable `Program` with `to_project()`
to obtain the native graph. The compiler can fuse those operations into fewer
nodes. Studio edits the lowered node, port, and expression fields in that
document. Validate the graph after
changing nodes or connections, then save the project.

For batch input cards, **Edit data** opens a draft editor. **Confirm** applies
valid input; **Cancel**, Escape, or closing the dialog discards the draft.
Confirming a card does not save the entire project. See the
[Studio application guide](../web-ui/README.md#edit-data-sources) for controls.

In **Batch** mode, select **Run batch** to save the confirmed inputs and execute
the calculation. **Results preview** shows each output's schema, row count,
bounded rows, and truncation indicator. The initial `total = a + b` example
returns `3` and `7`. **Cancel batch** stops an active worker; failures and
timeouts appear in the same panel. Preview limits come from the project's
batch runtime options.

Choose **Preview draft** beside **Run batch** to try a change without creating
or updating a project. Wait for files to finish loading and confirm your input
edits first. For example, save the initial project, change the expression to
`total = a * b`, and preview the draft. You should see `2` and `12`. Reopen the
saved project to get the original addition back. Draft previews use the same
worker limits and **Cancel batch** control. Editing the graph or inputs keeps
the result visible with a **From an earlier draft** label. **Save**,
**Validate**, and **Run batch** still write ordinary projects to storage.

**Node timings** lists the slowest nodes first. Port counts cover the full
calculation even when the output preview is truncated. Expand **DataFusion
queries** to inspect each query's planning time, execution time and spill
bytes. Spill is unavailable when diagnostics are off. Queries without a node
ID appear under **Unassigned queries**. Node and query timings can overlap,
so adding them can double-count work. **Locate** selects the node on the SQL
canvas and opens its inspector while the graph and inputs match the run.

Schema field names and Source/Sink binding names keep keyboard focus during
continuous edits. For stream Source/Sink cards, **Options** accepts a JSON
object as you type. A valid object updates the editable project immediately;
incomplete or invalid JSON stays in the local editor and is excluded from
saved or exported project values.

Each unfinished Options draft stays with its binding during renames and when
other bindings are added or removed. Removing the binding discards its draft.
Switching projects or externally replacing a binding, including a reload that
replaces it, displays the current project Options instead. External changes to
that Options value also replace the draft. These drafts are temporary editor
state.

[Example 14](https://github.com/wegamekinglc/calc-flow/blob/main/examples/14_project_persistence.py) demonstrates the project
serialization used by application code. Executable UDFs and provider callbacks
are registered in a trusted runtime and are not embedded in the saved graph.

## Choose SQL or Python

Choose **SQL** to work with the graph and edit SQL in the node inspector.
Choose **Python** to edit a `calculate(inputs)` function. Input tables get their
schemas from the project bindings. Batch also infers a missing schema from its
saved input data. For Stream, define the schema in the source or bound port
settings. Use table field names in expressions and return a mapping of named
results. Drop, rename, or derive fields with `table.select(...)`. For a
configured file sink, `output(table, format="parquet")` sets the output
format. Studio compiles the current calculation and lays out the graph when you
save, validate, or run it in the Python workspace. If the build fails, Studio
shows the error and keeps the previous saved version. Switching to another
saved project opens its SQL workspace.
**Preview draft** also builds the current Python source and updates the
editor graph. Switch to **SQL** to locate a compiled node. Skipping project
storage still allows Python to run with the permissions of the Studio process.
The browser keeps source drafts locally. Saved and exported projects contain
the built graph.

The SQL and Python editors highlight syntax, suggest completions as you type
or on `Ctrl+Space`, and show syntax errors with the available line and column.
Syntax checking uses Calc Flow's SQL parser or Python's compiler. The **Batch**
and **Stream** runtime choices are available in either authoring language.

## Run the strategy market value example

Click **Load example** next to **New** in the toolbar. Select **Strategy market
value · SQL (batch)** or **Strategy market value · Streaming**. Either opens a fresh
editable draft. Use the **Batch** and **Stream** buttons under **Runtime
mode** to open the other engine's example. Use **Save** when you want the draft
in the project list. Running or validating a draft keeps it out of that list.
The example uses three packaged Parquet inputs.

- `initial_positions.parquet` is the opening cross-section. It has one row per
  contract with no event time or sequence. ALPHA starts at 3 and BETA at −2.
  The `apply_initial_positions` node uses the snapshot as a fixed lookup by
  contract. The saved graph carries the lookup rows in its SQL.
- `market_quotes/` and `trade_flows/` hold two independent event histories with
  their own timestamps and sequences. Each quote time has prices for both
  contracts. The trade flow carries signed quantities to add to the position.

Select **Python** to edit the same example using Calc Flow's Python API.
The Python graph uses a native cumulative sum, ASOF Join, and a tumbling window
for totals in either runtime mode. The **SQL** example uses SQL expressions for
the finite batch aggregation.

- **SQL (batch)** calculates cumulative trade quantities with a SQL window and
  sums contract values with `GROUP BY`. Studio reads the event histories into
  Arrow IPC so the saved batch project carries its input data. Select **Run
  batch** to see both output tables in **Results preview**.
- **Streaming** replays the two Parquet event histories in segments two seconds
  apart, with separate sources and event-time watermarks. It accumulates trades
  with native rolling sums and aggregates the strategy total by event-time
  window. Select **Start job**, then **View results** to jump to both output
  tables as the file sinks commit rows. Use **Cancel job** in the toolbar to
  stop the replay.
  The sinks write `contract_market_value/` and `strategy_market_value/`
  under `.calc-flow-output/<project_id>/runs/<job_id>/`. Each replay uses its
  own checkpoint state and output directory, including when you rerun the same
  draft.

Each quote is a valuation point. The backward ASOF Join attaches the latest
cumulative trade delta for the contract at or before the quote time. At a shared
timestamp, it selects the largest trade sequence. The example adds that delta
to the initial position. BETA has no eligible trade at `09:00:01`, so its
position stays at −2. The one-day ASOF tolerance covers the sample history.
The calculation multiplies the resulting position by quoted price in cents and
contract multiplier. Quotes at `09:00:03` revalue the positions with no new trades.

| Valuation time (UTC) | ALPHA (cents) | BETA (cents) | Strategy total (cents) |
| --- | ---: | ---: | ---: |
| 09:00:01 | 50,000 | −25,000 | 25,000 |
| 09:00:02 | 55,000 | −34,500 | 20,500 |
| 09:00:03 | 60,000 | −36,000 | 24,000 |
| 09:00:04 | 46,000 | −13,000 | 33,000 |

## Inspect symbolic calculations

The programs in [examples 09–13](https://github.com/wegamekinglc/calc-flow/blob/main/docs/symbolic-workflows.md) compile symbolic
declarations into native project nodes. Selecting a node in Studio shows the
**Lowered project inspection** section: serialized expressions, operator and
provider identity, state and watermark requirements, and recognized matrix
copy boundaries.

This inspection reads the document exported by `program.to_project()`. It does
not run the Python builder or reconstruct expression objects or logical aliases.
Reloaded graphs retain physical binding names; Python collection and convenience
stream methods resolve logical names for their own execution. Exporting with
`mode="stream"` still requires
explicit operational connector and state settings before a job can launch. Reported sizes are
declared limits or estimates; use live metrics to observe memory and latency.

## Start and observe a continuous job

Stream execution uses connector bindings. Switching from Batch to Stream
replaces inline input cards with source and sink configuration; choose an
existing server-side input file instead of relying on the earlier inline data.
The default `file` connector takes a snapshot and finishes at EOF. Use a
continuous connector for an ongoing feed.

To run the default graph against a local JSON Lines file, create the input from
the repository root on Linux, macOS, or WSL:

```bash
uv run --no-sync --package calc-flow-studio python - <<'PY'
from pathlib import Path

path = Path(".calc-flow-input/input.json")
path.parent.mkdir(parents=True, exist_ok=True)
with path.open("x", encoding="utf-8") as stream:
    stream.write('{"a":1,"b":2}\n{"a":3,"b":4}\n')
PY
```

This command preserves an existing file; choose an unused path in that case. On
Windows, save the same two UTF-8 JSON Lines records using an editor. In the
stream settings, use graph name `main-pipeline`, source Options
`{"path":".calc-flow-input/input.json","format":"json"}`, and sink Options
`{"path":".calc-flow-output","output":"results"}`. Paths resolve relative to
the backend's working directory; use absolute paths when starting it elsewhere.
Select **Start job**. This example reaches `completed` and writes Parquet
outputs containing totals `3` and `7` beneath `.calc-flow-output`. **Streaming
results** previews committed Parquet sink rows during the job and after it
finishes. It covers up to 16 recent completed checkpoints and displays up
to 1,000 rows per output binding, subject to response size limits. In the
streaming results API, row integers outside JavaScript's safe integer range
are decimal strings, including in nested values.

### Compare Join progress

In **Job observatory**, **Join progress** shows the two latest samples for each
Join or ASOF node, with timestamps. Compare left and right watermarks in
microseconds, late rows, idle and ended flags. Join shows retained rows on
both sides. ASOF shows pending left rows and retained right rows. Changes are
the latest reading minus the previous one. A stationary watermark can help
explain a growing queue. Check the job status to determine the outcome.

A first sample or a missing watermark has no comparison. Studio preserves
decimal watermarks and ASOF counters exactly and skips differences for unsafe
numeric Join counters. If the event stream falls back to status polling,
**Samples stale** marks the last available readings. They remain visible at
completion. Changing jobs or reloading the page clears the in-memory history.

### Checkpoint storage

Checkpoint storage requires a graph name containing only ASCII letters,
numbers, dots, underscores, or dashes. Existing projects using `Main pipeline`
can change **Graph name** to `main-pipeline`. Start-time checks return a `422`
validation report with `graph.name` or `sources[i].options.path` when the name
is invalid or a local file source is missing, before a worker starts.

Configure a stream project with the registered sources, sinks, formats,
watermark policy, delivery requirements, and managed state settings described
in the [connector guide](https://github.com/wegamekinglc/calc-flow/blob/main/docs/connectors/README.md). The Job observatory starts the job,
shows status, results, and bounded metrics, and resumes event observation after
a connection interruption.

Use **Checkpoint** to request a durable epoch and **Graceful stop** to drain
accepted work. **Cancel job** appears in the toolbar while the job is active
and remains available during a checkpoint or graceful stop. Studio shows
**Cancelling…** until the job reaches a terminal state. Reopen the stream
project to resume observing its active job after a page reload. These controls
correspond to the lifecycle demonstrated by
[04_continuous_runtime.py](https://github.com/wegamekinglc/calc-flow/blob/main/examples/04_continuous_runtime.py) and
[08_streaming_recovery.py](https://github.com/wegamekinglc/calc-flow/blob/main/examples/08_streaming_recovery.py); their in-memory
Python connector objects are not serialized into Studio projects.

## Configure late side outputs

Import a complete stream project or select a rolling/cross-section node and
choose **Side output** under **Late row policy**. The runtime must confirm
support for that operator. Studio obtains this through validation probes and
exposes it in `GET /api/v3/capabilities` as
`runtime.lateOutput.operators`, with `schemaVersion` and `metricsVersion`
equal to 1; a package version alone is not proof of support.

The node shows separate `output` and `late` ports. Connect and bind both
external routes in the stream configuration, using the physical names from the
[project guide](https://github.com/wegamekinglc/calc-flow/blob/main/docs/projects-guide.md#late-side-output-projects). Validate, save,
and export the project; its policy, exact schemas, edges, Sink bindings, and
per-output delivery settings remain data in the project document.

Changing policy is disabled while the late route is connected or bound;
disconnect it and remove its Sink binding explicitly first. Switching to
batch mode is disabled while side output is enabled. These controls preserve
the configured late route. The inspector shows its local closing boundary and
explains that late output has no event-time ordering or Watermark/Idle.
Barrier/EOF still pass, including empty late epochs. Normal-node progress
does not represent event-time progress on the late branch.

The standard `POST /api/v3/jobs` body still supplies only `project_id`.
Invalid projects fail before a worker starts. Project create/import/update
errors retain the `422` validation envelope; validation issues carry
`path`, `code`, and `message`. See
[project diagnostics](https://github.com/wegamekinglc/calc-flow/blob/main/docs/projects-guide.md#late-side-output-projects).
There is no raw late-row JSON preview: 64-bit diagnostic times and sequences
remain in Arrow. `late_rows` counts excluded normal rows; Sink/edge metrics
measure delivery. Two Sinks need independent delivery proofs and do not
provide simultaneous cross-system visibility.

## Service limits

Studio binds to loopback and is a local single-user application. Jobs run in
workers with concurrency, resident-memory, checkpoint-disk, and lifecycle
limits. The API accepts only loopback Host headers. Mutating requests require
the launch token from `GET /api/v3/session` in `X-Calc-Flow-Session`; the browser
client obtains it automatically. Token validation rejects missing or invalid
values, including non-ASCII values, with `403` and
`{"detail": "Invalid launch token"}` before a route handler runs.

The REST job API accepts connector-backed stream projects. A project
declaring static inputs can be inspected, but job creation returns `422`
because the REST contract has no field for live static values. Run such a
project through Python with explicit `static_inputs`, as in
[example 11](https://github.com/wegamekinglc/calc-flow/blob/main/examples/11_symbolic_static_matrix.py).

Consult the local [HTTP API reference](../web-ui/backend/README.md) for Studio
routes, the generated `/docs` page for request and response schemas, and
the [core design](https://github.com/wegamekinglc/calc-flow/blob/main/docs/design.md)
for runtime ownership.

Next: [Studio API reference](../web-ui/backend/README.md).

### Importing a local Parquet table

In a Batch data-source card, choose **Import Parquet**, review the column
types and sample rows, and confirm the graph input name. **Cancel** leaves the
draft unchanged. Confirming embeds the full table as Arrow IPC, including its
types and nulls. **Save** persists it, and project exports include the data.
Uploads are limited to 4 MiB, decoded data to 16 MiB, and Arrow IPC to 6 MiB
before base64 encoding. A separate converter applies an OS memory limit before
reading the upload and stops after 15 seconds or when the upload request
disconnects. If the converter cannot install the limit, the import fails.

### Comparing a saved project with a file

Select a saved project and choose **Compare project file** to review a local
project-v3 JSON or YAML file. The dialog compares against the saved copy.
Embedded data and sensitive configuration display change status only. The
dialog shows up to 100 differences and flags partial results.

### Comparing the SQL example in Batch and Stream

Choose **Load example → Compare Batch and Stream → Run comparison**. Studio runs
both presets from the same build and reports missing, extra, or duplicate
valuation keys and differences in cents. The bundled example produces eight
contract rows and four strategy rows, ending at 33,000 cents. The comparison
reports **Results incomplete** if either Batch table is truncated or if any
committed Stream epoch or Parquet part cannot be verified.
