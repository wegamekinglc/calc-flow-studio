# Studio

[Documentation](../README.md) / Studio

Calc Flow Studio edits project-v3 documents, previews finite batch calculations,
and operates continuous jobs on a local computer. Install and start it using
the repository [requirements](../README.md#requirements) and
[run instructions](../README.md#run).
The packaged application opens at `http://127.0.0.1:8765`; the managed
development frontend opens at `http://127.0.0.1:5173`.

## Data, calculation and output

Studio opens in **计算** (Calculation) with a calculation canvas.
Click the indicator name at the top left to open **指标管理**. Use **运行配置**
for local inputs, connector options and output bindings.
The three tabs share the current draft and the local service.

The project format remains v3. Before reopening older projects, follow the
[upgrade steps](../README.md#run) to remove the obsolete rolling field
`graph.nodes[].operator.spec.numerical_profile` and check whether a stream
needs a fresh checkpoint lineage. Keep the old checkpoints and sink output
together for rollback. Use a fresh sink destination if replay could duplicate
previous output.

### 数据 · Data

#### Try the bundled inputs

Click **浏览样例数据** in **计算**, or open **数据 → 内置样例**. All six
samples are available without uploading files, creating sources or connecting
to an external service.

- **分时行情** contains 60 simulated one-minute quotes. Choose **新建指标**,
  confirm and click **运行批处理**. The generated SQL calculates turnover
  from price and volume. Open **输出 → 时序图** to switch between measures.
  In **数据血缘**, select the input and choose **查看样例数据** to return.
- **合约行情**, **成交流水** and **期初持仓** are the Parquet inputs for
  the strategy valuation example. Use one independently or choose
  **打开样例指标** to load the full calculation.
- **合约行情回放** and **成交流水回放** replay the corresponding files as
  finite streams. Load the example or create an indicator, then click
  **启动任务**. Replay ends after the packaged records have been consumed.

Use **复制为数据源** to edit and publish a separate copy, or **导出 CSV** to
download the displayed rows. The built-in samples are read-only and are
kept separate from workspace publications, including those with the same key.

#### Connect your own inputs

1. Choose **接入数据源**. Enter a display name and a stable identifier starting with
   an ASCII letter. Choose a pasted CSV or JSON table, a CSV, JSON or Parquet
   upload, or a server-side file stream. You can also start from a batch input
   in the current project under **从当前指标接入**.
2. Choose **下一步** to infer fields for a table or file. Review the column order, edit field
   names and types, and specify nullability. Column mapping is positional.
   **校验并预览** casts the entire input and shows up to 20 rows. Batch sources
   have limits of 100,000 rows, 128 columns and 6 MiB of encoded Arrow IPC
   before base64. Parquet uploads also have a 4 MiB input limit.
3. For a stream, enter a path accessible to the local service and declare
   fields matching the file. Assigning **事件时间** to a timestamp enables
   bounded out-of-orderness with the specified delay in milliseconds. Other
   roles document the data. The job opens the file when it starts. Publishing
   a stream stores its configuration and schema, so later file changes can
   affect a replay.
   The rate chart uses the change in cumulative source row counts between
   runtime samples. It requires a unique version match and a single source
   in the run because counts include all inputs.
4. Choose **发布** to create an immutable version. **编辑字段** starts from
   the latest definition. Existing indicators keep their previous inputs.
   **下游指标** lists matching saved project inputs for the selected version.

Before publishing an updated batch source, choose **校验并预览**. Under
**下游试算**, select a saved indicator and input port, then choose **确认试算**.
Studio checks the parent version and input binding and substitutes the entire
validated Arrow table and its schema on that port in a temporary copy. A
changed or ambiguous binding, or a project containing unsafe numeric values,
prevents the trial. Studio preserves numeric types in other inline inputs,
including floats such as `1.0`. If your browser cannot preserve the original
numbers, Studio disables the trial. The saved project, current calculation
draft and published source remain unchanged.

Trials use the normal batch preview limits. **取消试算** requests cancellation.
Leaving the confirmation step or switching targets also requests cancellation
of an active trial. If the status is unknown, choose **重新查询** to check the
same preview. If it has expired, choose **确认试算** to start a new trial for
the selected port. Open **输出** to find submitted trials under separate **试算**
entries in the session history.

Published versions, including the supplied batch values, live in
`.studio.sqlite3` in the project's workspace directory (by default
`.calc-flow-projects/`). Include this file in workspace backups. A project
export contains its executable input snapshots or connector configuration.
Copy the catalog separately to retain the version browser.

### 计算 · Calculation

Choose **新建指标** on a published version to start a SQL project with
`SELECT * FROM input`. To use an existing project, choose **绑定当前指标**
and an unconnected input port in the matching execution mode. This updates
the draft's binding and port schema. Review the calculation and save the
project. You can continue to use the project-local input editor, SQL canvas,
Python editor and stream job controls. Expand **输入别名** or **输入与输出结构**
in the right panel to edit ports. **任务监控** below the canvas opens run
previews, timing details and job controls.

### 输出 · Output

Click a named output under the canvas or open **输出**. The left
pane groups outputs by indicator. Choose **实时** or **批处理** and select
a run above the table. Restarting the local service clears this history. Run snapshots retain the submitted graph and
input identifiers, so editing the draft leaves earlier results unchanged.

* **结果数据** filters the available rows and exports the filtered preview to
  CSV. The row count can exceed the preview when a result is truncated.
* **时序图** plots a numeric column over UTC timestamps or dates. Choose a
  group to isolate one series. Row order is available without a time column.
  Batch mode can overlay a completed run of the same project and output.
  Stream mode refreshes once per second while active and reads the bounded
  preview of the latest 16 committed file-sink epochs. Pausing follow or
  pinning a point leaves the job running.
  For an integer column, click a point and choose **设为起点**, then select
  another point and choose **设为终点**. Use the left and right arrow keys
  on the chart to step through overlapping points. Studio subtracts the
  original start value from the end value within one run, output, group and
  column. **无法比较** indicates that an exact integer cannot be established.
  Pinning pauses live updates. **恢复跟随** and changing groups clear the
  comparison.
* **按键对账** compares two completed batch runs with the same project ID and
  output name. Pick the current **运行批次**, a **基准批次**, a string or integer
  **业务键列**, and a separate **整数值列**. Both columns must have matching
  names and Arrow types. Studio reads both snapshots again without rerunning
  the project. It ignores table filters and row order, lists added and missing
  keys, and subtracts baseline values from current values using exact integers.
  Duplicate keys show counts only. **结果一致** applies to the selected columns.
  Expired or truncated results, row count mismatches, empty keys, null amounts,
  and integers of uncertain precision prevent a match.
* **数据血缘** follows the selected output upstream. Click a node to inspect
  the submitted expression or operator. Highlighted columns are inferred
  for simple projections and expressions. Complex operators show graph-level
  dependencies. Catalog links require a unique matching input version.
  An edited binding or identical stream configurations can leave no unique
  match.

To try the workflow with the included example, load **策略市值**
in Batch or Streaming, run it and select `strategy_market_value.output`.
Compare 09:00:01 with 09:00:04 UTC to see **+8,000 分** (25,000 to 33,000).
Pin 09:00:04 UTC in the chart and open **追踪血缘**. Studio shows the
contract amounts when the sibling output for that timestamp sums exactly to
the selected strategy value.

## Edit a calculation

Use the order-total calculation in
[01_datafusion_pipeline.py](https://github.com/wegamekinglc/calc-flow/blob/main/examples/01_datafusion_pipeline.py) as a small
calculation to understand: Python expressions calculate `gross`, then filter
and select the large orders. Export a reusable `Program` with `to_project()`
to obtain the native graph. The compiler can fuse those operations into fewer
nodes. Studio edits the lowered node, port, and expression fields in that
document. Validate the graph after
changing nodes or connections, then save the project.

In **运行配置**, on a batch input card, **编辑数据** opens a draft editor. **确认** applies
valid input; **取消**, Escape, or closing the dialog discards the draft.
Confirming a card does not save the entire project. See the
[Studio application guide](../web-ui/README.md#edit-data-sources) for controls.

On the SQL canvas, choose **仅校验草稿** to check the confirmed batch or
stream graph without saving, previewing, or starting a job. Wait for file
imports to finish first. Open **校验信息** and choose **定位** beside a
recognized node path to inspect that node. Edit the graph or inputs and
validate again to refresh the links. This action does not build Python code
or check local input paths needed at job start.

In **批处理** mode, select **运行批处理** to save the confirmed inputs and execute
the calculation. **运行预览** shows each output's schema, row count,
bounded rows, and truncation indicator. The initial `total = a + b` example
returns `3` and `7`. **取消批处理** stops an active worker; failures and
timeouts appear in the same panel. Preview limits come from the project's
batch runtime options.

Choose **预览草稿** beside **运行批处理** to try a change without creating
or updating a project. Wait for files to finish loading and confirm your input
edits first. For example, save the initial project, change the expression to
`total = a * b`, and preview the draft. You should see `2` and `12`. Reopen the
saved project to get the original addition back. Draft previews use the same
worker limits and **取消批处理** control. Editing the graph or inputs keeps
the result visible with a **来自先前草稿** label. **保存**,
**校验**, and **运行批处理** still write ordinary projects to storage.

**节点耗时** lists the slowest nodes first. Port counts cover the full
calculation even when the output preview is truncated. Expand **DataFusion 查询** to inspect each query's planning time, execution time and spill
bytes. Spill is unavailable when diagnostics are off. Queries without a node
ID appear under **未归属查询**. Node and query timings can overlap,
so adding them can double-count work. **定位** selects the node on the SQL
canvas and opens its inspector while the graph and inputs match the run.

Schema field names and Source/Sink binding names keep keyboard focus during
continuous edits. For stream Source/Sink cards, **配置参数** accepts a JSON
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
**预览草稿** also builds the current Python source and updates the
editor graph. Switch to **SQL** to locate a compiled node. Skipping project
storage still allows Python to run with the permissions of the Studio process.
The browser keeps source drafts locally. Saved and exported projects contain
the built graph.

The SQL and Python editors highlight syntax, suggest completions as you type
or on `Ctrl+Space`, and show syntax errors with the available line and column.
Syntax checking uses Calc Flow's SQL parser or Python's compiler. The **批处理**
and **流处理** runtime choices are available in either authoring language.

## Run the strategy market value example

Click the current indicator name, then **加载示例**. Select **策略市值 · 批处理**
or **策略市值 · 流处理**. Either opens a fresh
editable draft. Use the **批处理** and **流处理** buttons in the toolbar to open the other engine's example. Use **保存** when you want the draft
in the project list. Running or validating a draft keeps it out of that list.
The example uses three packaged Parquet inputs. Click **展开底层算子** on the
canvas to inspect the individual operators behind the simplified graph.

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
  Arrow IPC so the saved batch project carries its input data. Select **运行批处理** to see both output tables in **运行预览**.
- **流处理** replays the two Parquet event histories in segments two seconds
  apart, with separate sources and event-time watermarks. It accumulates trades
  with native rolling sums and aggregates the strategy total by event-time
  window. Select **启动任务**, then open **输出** to browse both output
  tables as the file sinks commit rows. Use **取消任务** in the toolbar to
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
**编译后的计算图** section: serialized expressions, operator and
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
Select **启动任务**. This example reaches `completed` and writes Parquet
outputs containing totals `3` and `7` beneath `.calc-flow-output`. **流式结果** previews committed Parquet sink rows during the job and after it
finishes. It covers up to 16 recent completed checkpoints and displays up
to 1,000 rows per output binding, subject to response size limits. In the
streaming results API, row integers outside JavaScript's safe integer range
are decimal strings, including in nested values.

### Inspect job events

In **任务监控**, **事件时间线** shows the first observed sequence number
and the latest 100 event summaries for this job. Each row shows the sequence
number, timestamp, event type and checkpoint number when available. Studio
checks continuity before applying the **事件类型** filter. If optional Join or
ASOF metrics fail validation, Studio keeps the otherwise valid event summary
and skips that progress sample. A late connection establishes a starting
point. A later jump marks the range the browser did not observe. A gap alone
cannot establish checkpoint failure or missing output rows.
Status polling cannot supply event sequences. Switching jobs or reloading
clears the timeline.

### Compare Join progress

In **任务监控**, **关联进度** shows the two latest samples for each
Join or ASOF node, with timestamps. Compare left and right watermarks in
microseconds, late rows, idle and ended flags. Join shows retained rows on
both sides. ASOF shows pending left rows and retained right rows. Changes are
the latest reading minus the previous one. A stationary watermark can help
explain a growing queue. Check the job status to determine the outcome.

A first sample or a missing watermark has no comparison. Studio preserves
decimal watermarks and ASOF counters exactly and skips differences for unsafe
numeric Join counters. When the two samples span an event gap, Studio flags
the comparison even after the gap scrolls out of the timeline. If the event
stream falls back to status polling,
**样本已过期** marks the last available readings. They remain visible at
completion. Changing jobs or reloading the page clears the in-memory history.

### Checkpoint storage

Checkpoint storage requires a graph name containing only ASCII letters,
numbers, dots, underscores, or dashes. Existing projects using `Main pipeline`
can change **计算图名称** to `main-pipeline`. Start-time checks return a `422`
validation report with `graph.name` or `sources[i].options.path` when the name
is invalid or a local file source is missing, before a worker starts.

Configure a stream project with the registered sources, sinks, formats,
watermark policy, delivery requirements, and managed state settings described
in the [connector guide](https://github.com/wegamekinglc/calc-flow/blob/main/docs/connectors/README.md). The Job observatory starts the job,
shows status, results, and bounded metrics, and resumes event observation after
a connection interruption.

While **任务监控** is open for an active job, **检查点工作目录总量**
refreshes about every five seconds. It includes historical files in the
project directory. The strategy replay uses a separate directory per run.
Studio marks samples stale after 15 seconds or a failed refresh. A warning
appears at 80% of the byte limit (512 MiB by default). It leaves the job
and its files untouched. You can request a graceful stop. A sudden increase
can exceed the hard limit and fail the job before the next refresh.

Use **创建检查点** to request a durable epoch and **平稳停止** to drain
accepted work. **取消任务** appears in the toolbar while the job is active
and remains available during a checkpoint or graceful stop. Studio shows
**取消中…** until the job reaches a terminal state. Reopen the stream
project to resume observing its active job after a page reload. These controls
correspond to the lifecycle demonstrated by
[04_continuous_runtime.py](https://github.com/wegamekinglc/calc-flow/blob/main/examples/04_continuous_runtime.py) and
[08_streaming_recovery.py](https://github.com/wegamekinglc/calc-flow/blob/main/examples/08_streaming_recovery.py); their in-memory
Python connector objects are not serialized into Studio projects.

## Configure late side outputs

Import a complete stream project or select a rolling/cross-section node and
choose **侧输出** under **迟到数据策略**. The runtime must confirm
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

In a Batch data-source card, choose **导入 Parquet**, review the column
types and sample rows, and confirm the graph input name. **取消** leaves the
draft unchanged. Confirming embeds the full table as Arrow IPC, including its
types and nulls. **保存** persists it, and project exports include the data.
Uploads are limited to 4 MiB, decoded data to 16 MiB, and Arrow IPC to 6 MiB
before base64 encoding. A separate converter applies an OS memory limit before
reading the upload and stops after 15 seconds or when the upload request
disconnects. If the converter cannot install the limit, the import fails.

### Comparing a saved project with a file

Select a saved project and choose **对比项目文件** to review a local
project-v3 JSON or YAML file. The dialog compares against the saved copy.
Embedded data and sensitive configuration display change status only. The
dialog shows up to 100 differences and flags partial results.

### Comparing the SQL example in Batch and Stream

Choose **Load example → Compare Batch and Stream → Run comparison**. Studio runs
both presets from the same build and reports missing, extra, or duplicate
valuation keys and differences in cents. The bundled example produces eight
contract rows and four strategy rows, ending at 33,000 cents. The comparison
reports **结果不完整** if either Batch table is truncated or if any
committed Stream epoch or Parquet part cannot be verified.
