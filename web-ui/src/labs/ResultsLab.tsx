import { useEffect, useEffectEvent, useState } from 'react';
import {
  Activity,
  ChartLine,
  ChevronRight,
  GitBranch,
  GitCompare,
  Layers,
  Workflow,
  Download,
  Pause,
  Pin,
  Play,
  RefreshCw,
  Table2,
  X,
} from 'lucide-react';
import { api } from '../api/client';
import { externalOutputs } from '../portNamesModel';
import type { OutputPreview } from '../types';
import { BatchComparison } from './BatchComparison';
import { Chart } from './Chart';
import { outputKey, outputName, projectName, statusName } from './labels';
import { Rows, SearchBox, Group, CopyKey, exportRows } from './Common';
import { Lineage } from './Lineage';
import { columns } from './series';
import {
  dateLabel,
  display,
  problem,
  type Header,
  type ResultRun,
  type Row,
  type RunPlan,
  type View,
} from './model';

interface Props {
  initial?: string;
  initialOutput: string;
  currentProject: string;
  onSource: (h: Header) => void;
  onLocate: (id?: string) => void;
}

const views = [
  { key: 'table', title: '结果数据', Icon: Table2 },
  { key: 'chart', title: '时序图', Icon: ChartLine },
  { key: 'lineage', title: '数据血缘', Icon: GitBranch },
  { key: 'compare', title: '按键对账', Icon: GitCompare },
] as const;
const modes = { stream: '实时', batch: '批处理' };
function projectGroup(run: ResultRun) {
  return run.project_id.startsWith('market_value_') && run.name.startsWith('Strategy market value · ')
    ? 'example:strategy'
    : run.project_id;
}
export function ResultsLab(props: Props) {
  const [history, setHistory] = useState<ResultRun[]>();
  const [headers, setHeaders] = useState<Header[]>([]);
  const [refresh, reload] = useState(0);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [selection, select] = useState({ id: props.initial, output: props.initialOutput });
  const [view, show] = useState<View>('table');
  useEffect(() => {
    const ctrl = new AbortController();
    void Promise.all([api.resultRuns(ctrl.signal), api.sources(ctrl.signal)])
      .then(([runs, sources]) => {
        if (ctrl.signal.aborted) return;
        setHistory(runs);
        setHeaders(sources);
        setError('');
      })
      .catch((e) => {
        if (!ctrl.signal.aborted) setError(problem(e));
      });
    return () => ctrl.abort();
  }, [refresh, props.initial]);
  const run = history?.find((r) => r.id === selection.id) ?? history?.[0];
  const group = run ? projectGroup(run) : '';
  const groups = new Map<string, { name: string; entries: Map<string, ResultRun> }>();
  const current = history?.filter((h) => projectGroup(h) === group) ?? [];
  for (const r of history ?? []) {
    const id = projectGroup(r);
    const g = groups.get(id) ?? { name: projectName(r.name), entries: new Map<string, ResultRun>() };
    if (!groups.has(id)) groups.set(id, g);
    for (const key of r.outputs) if (!g.entries.has(key)) g.entries.set(key, r);
  }
  for (const g of groups.values())
    if (!g.entries.size) {
      const record = history?.find((r) => groups.get(projectGroup(r)) === g);
      if (record) g.entries.set('', record);
    }
  const output = run?.outputs.includes(selection.output)
    ? selection.output
    : (run?.outputs[0] ?? selection.output);
  const matched = [...groups.entries()]
    .map(([id, g]) => ({
      id,
      name: g.name,
      items: [...g.entries.entries()].filter(([key, r]) =>
        [g.name, key, outputName(key), r.project_id, r.id]
          .join(' ')
          .toLowerCase()
          .includes(query.toLowerCase()),
      ),
    }))
    .filter((g) => g.items.length);
  const choose = (id: string, name: string) => select({ id, output: name });
  return (
    <main className="layout resultpage">
      <aside className="side">
        <div className="sidehead">
          <div className="spread">
            <h2 className="row">
              指标输出<span className="num">{matched.reduce((n, g) => n + g.items.length, 0)}</span>
            </h2>
            <button className="icon" aria-label="刷新运行记录" onClick={() => reload(refresh + 1)}>
              <RefreshCw />
            </button>
          </div>
          <SearchBox value={query} set={setQuery} placeholder="搜索指标或输出" shortcut />
        </div>
        <div className="tree scroll">
          {matched.map((g) => (
            <Group key={g.id} title={g.name} count={g.items.length}>
              {g.items.map(([key, latest]) => {
                const selected = group === g.id && (!key || key === output);
                return (
                  <button
                    key={key}
                    className={'item ' + (selected ? 'on' : '')}
                    title={key || latest.id}
                    aria-current={selected}
                    onClick={() => {
                      const target =
                        group === g.id && run && (run.outputs.includes(key) || !run.outputs.length)
                          ? run
                          : latest;
                      choose(target.id, key);
                    }}
                  >
                    <ChartLine />
                    <span className="truncate">{key ? outputName(key) : '运行详情'}</span>
                    {latest.status === 'running' && <i className="dot" />}
                  </button>
                );
              })}
            </Group>
          ))}
          {query && !matched.length && <p className="empty">无匹配结果</p>}
        </div>
        {run && (
          <section className="runinfo">
            <h3>运行信息</h3>
            <div className="spread">
              <span className="muted">来源指标</span>
              <span className="truncate">{projectName(run.name)}</span>
            </div>
            <div className="spread">
              <span className="muted">运行方式</span>
              {modes[run.mode]}
            </div>
            <div className="spread">
              <span className="muted">运行标识</span>
              <span className="row">
                <code>{run.id.slice(0, 8)}</code>
                <CopyKey value={run.id} />
              </span>
            </div>
            <div className="dim">{dateLabel(run.created_at)}</div>
          </section>
        )}
      </aside>
      {error ? (
        <div className="lab-error">{error}</div>
      ) : run ? (
        <RunDetails
          {...props}
          key={run.id + ':' + output}
          run={run}
          headers={headers}
          history={current}
          initialOutput={output}
          choose={choose}
          show={show}
          view={view === 'compare' && run.mode === 'stream' ? 'table' : view}
          refresh={refresh}
          record={(status, keys) =>
            setHistory((prev) =>
              prev?.map((h) =>
                h.id === run.id ? { ...h, status, outputs: h.outputs.length ? h.outputs : keys } : h,
              ),
            )
          }
        />
      ) : (
        <div className="lab-welcome">
          <ChartLine />
          <h1>{history ? '暂无运行结果' : '正在读取运行记录…'}</h1>
          {history && (
            <>
              <p>在「计算」中运行批处理或启动流式任务，即可查看输出。</p>
              <button className="btn primary" onClick={() => props.onLocate()}>
                前往计算
                <ChevronRight />
              </button>
            </>
          )}
        </div>
      )}
    </main>
  );
}

function RunDetails({
  run,
  history,
  headers,
  currentProject,
  onSource,
  onLocate,
  initialOutput: output,
  choose,
  show,
  view,
  refresh,
  record,
}: Props & {
  run: ResultRun;
  history: ResultRun[];
  headers: Header[];
  choose: (id: string, name: string) => void;
  show: (view: View) => void;
  view: View;
  refresh: number;
  record: (status: string, keys: string[]) => void;
}) {
  const [plan, setPlan] = useState<RunPlan>();
  const [status, setStatus] = useState(run.status);
  const [outputs, setOutputs] = useState<Record<string, OutputPreview>>({});

  const [paused, pause] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [revision, retry] = useState(0);
  const [pin, setPin] = useState<Row>();
  const [field, setField] = useState<string>();
  const stream = run.mode === 'stream';
  const onRecord = useEffectEvent((status: string, keys: string[]) => {
    if (status !== run.status || (!run.outputs.length && keys.length)) record(status, keys);
  });
  const active = status === 'running' || status === 'pending';
  useEffect(() => {
    const ctrl = new AbortController();
    void api
      .resultPlan(run.id, ctrl.signal)
      .then(setPlan)
      .catch((e) => {
        if (!ctrl.signal.aborted) setMessage(problem(e));
      });
    return () => ctrl.abort();
  }, [run.id, revision]);
  useEffect(() => {
    if (paused) return;
    const ctrl = new AbortController();
    const { signal } = ctrl;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const batch = stream ? undefined : await api.preview(run.id, signal);
        const response = batch ?? (await api.job(run.id, signal));
        const data = stream ? (await api.jobOutputs(run.id, signal)).outputs : (batch?.result?.outputs ?? {});
        if (signal.aborted) return;
        setOutputs(data);
        onRecord(response.status, Object.keys(data));
        setStatus(response.status);
        setError(response.error ?? '');
        if (response.status === 'pending' || response.status === 'running')
          timer = setTimeout(() => void poll(), 1000);
      } catch (e) {
        if (!signal.aborted) setError(problem(e));
      }
    }
    void poll();
    return () => {
      ctrl.abort();
      clearTimeout(timer);
    };
  }, [run.id, stream, paused, revision]);
  // A stream preview only contains sinks with committed rows so far.
  const names = Object.keys(outputs);
  if (!output && !names.length && plan) names.push(...externalOutputs(plan.graph).map((o) => o.binding));
  const name = output || (names[0] ?? '');
  const table = outputs[name];
  const numeric = table?.kind === 'table' ? columns(table).values : [];
  const value = numeric.find((c) => c.name === field)?.name ?? numeric.at(-1)?.name ?? '';
  const pick = (row?: Row) => {
    setPin(row);
    if (active && row && stream) pause(true);
  };
  const available = (r: ResultRun) => r.id === run.id || !name || r.outputs.includes(name);
  const runs = history.filter((h) => h.mode === run.mode);
  return (
    <section className="detail scroll">
      <div className="detail-inner">
        <div className="spread detail-header">
          <div className="identity">
            <div className="tile mint">
              <ChartLine size={26} />
            </div>
            <div>
              <div className="flex">
                <h1>{outputName(name) || projectName(run.name)}</h1>
                <span className={active || status === 'completed' ? 'chip' : 'tag'}>
                  {active && <i className="dot" />}
                  {statusName(status)}
                </span>
              </div>
              <div className="row">
                <code>{outputKey(name) || run.id}</code>
                <CopyKey value={name || run.id} />
              </div>
            </div>
          </div>
          <div className="actions">
            {currentProject === run.project_id && (
              <button className="btn" onClick={() => onLocate()}>
                <Workflow />
                查看计算图
              </button>
            )}
            {stream && active && (
              <button
                className="btn"
                onClick={() => {
                  pause(!paused);
                  if (paused) setPin(undefined);
                }}
              >
                {paused ? <Play /> : <Pause />}
                {paused ? '恢复跟随' : '暂停跟随'}
              </button>
            )}
            {table?.kind === 'table' && view !== 'table' && view !== 'compare' && (
              <button className="btn" onClick={() => exportRows(name, table.schema, table.rows)}>
                <Download />
                导出 CSV
              </button>
            )}
          </div>
        </div>
        <div className="run-tabs spread">
          <div className="tabs">
            {views.filter(({ key }) => key !== 'compare' || !stream).map(({ key, title, Icon }) => (
              <button className={key === view ? 'on' : ''} key={key} onClick={() => show(key)}>
                <Icon />
                {title}
              </button>
            ))}
          </div>
          <div className="actions">
            <div className="mode">
              {(['stream', 'batch'] as const).map((m) => {
                const matches = history.filter((h) => h.mode === m && available(h));
                const target =
                  matches.find((h) => h.status === 'completed' || h.status === 'running') ?? matches[0];
                return (
                  <button
                    key={m}
                    className={run.mode === m ? 'on' : ''}
                    disabled={!target}
                    onClick={() => {
                      if (target && run.mode !== m) choose(target.id, name);
                    }}
                  >
                    {m === 'stream' ? <Activity /> : <Layers />}
                    {modes[m]}
                  </button>
                );
              })}
            </div>
            <select
              aria-label="运行批次"
              className="run-select"
              value={run.id}
              onChange={(e) => choose(e.target.value, name)}
            >
              {runs.map((h) => (
                <option key={h.id} value={h.id}>
                  {dateLabel(h.created_at)} · {h.id.slice(0, 6)}
                  {!available(h) ? ' · ' + statusName(h.status) : ''}
                </option>
              ))}
            </select>
          </div>
        </div>
        {(error || message) && (
          <div className="lab-error" role="alert">
            {error || message}
            <button
              onClick={() => {
                setMessage('');
                retry(revision + 1);
              }}
            >
              重试
            </button>
          </div>
        )}
        {view === 'table' && (
          <div className="tablebar spread muted sm">
            <span>
              {table && (
                <>
                  {table.total_rows.toLocaleString()} 行{' '}
                  {table.kind === 'table' && ' · ' + table.schema.length + ' 列'}{' '}
                  {table.truncated && ' · 预览已截断'}
                </>
              )}
            </span>
            <span>
              {stream
                ? (paused ? '已暂停 · ' : active ? '每秒刷新 · ' : '') + '最近 16 个已提交批次内的文件输出'
                : '批处理快照'}
            </span>
          </div>
        )}
        {pin && view !== 'compare' && (
          <div className="lab-pin">
            <Pin />
            <span className="lab-grow">
              {Object.entries(pin)
                .map(([k, v]) => k + ' = ' + display(v))
                .join(' · ')}
            </span>
            {view !== 'table' && <button onClick={() => show('table')}>查看明细</button>}
            {view !== 'lineage' && <button onClick={() => show('lineage')}>追踪血缘</button>}
            <button className="lab-link" aria-label="取消固定" onClick={() => pick()}>
              <X />
            </button>
          </div>
        )}
        {view === 'compare' ? (
          error ? null : status === 'completed' && table?.kind === 'table' ? (
            <BatchComparison key={refresh} run={run} history={history} output={name} />
          ) : (
            <p className="lab-empty">请选择已完成的批处理输出表。</p>
          )
        ) : view === 'lineage' ? (
          plan && (
            <Lineage
              key={name}
              plan={plan}
              outputs={outputs}
              output={name}
              headers={headers}
              at={run.created_at}
              field={field ?? value}
              onField={setField}
              selected={pin}
              onSource={onSource}
              onLocate={currentProject === run.project_id ? onLocate : undefined}
            />
          )
        ) : !table ? (
          <p className="lab-empty">{active ? '等待可用输出…' : '当前运行没有可预览的输出。'}</p>
        ) : table.kind !== 'table' ? (
          <pre>{JSON.stringify(table.data, null, 2)}</pre>
        ) : view === 'table' ? (
          <Rows
            key={name}
            rows={table.rows}
            name={name}
            columns={table.schema}
            selected={pin}
            onPin={pick}
            onTrace={(r) => {
              pick(r);
              show('lineage');
            }}
          />
        ) : null}
        {table?.kind === 'table' && (
          <div hidden={view !== 'chart'}>
            <Chart
              key={name}
              table={table}
              output={name}
              run={run}
              history={history}
              selected={pin}
              value={value}
              onValue={setField}
              onPin={pick}
              onView={show}
            />
          </div>
        )}
      </div>
    </section>
  );
}
