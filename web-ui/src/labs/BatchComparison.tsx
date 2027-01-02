import { useEffect, useMemo, useState } from 'react';
import { api } from '../api/client';
import { compareTables, comparisonColumns } from './batchComparisonModel';
import { dateLabel, problem, type ResultRun, type Table } from './model';

interface Pair {
  baseline: Table;
  current: Table;
}

export function BatchComparison({ run, output, history }: {
  run: ResultRun;
  output: string;
  history: ResultRun[];
}) {
  const [baseline, select] = useState('');
  const candidates = history.filter((r) => r.id !== run.id && r.project_id === run.project_id &&
    r.mode === 'batch' && r.status === 'completed' && r.outputs.includes(output));
  return (
    <section aria-label="批处理对账">
      <label className="row">
        基准批次
        <select className="run-select" value={baseline} disabled={!candidates.length}
          onChange={(e) => select(e.target.value)}>
          <option value="">请选择基准批次</option>
          {candidates.map((r) => (
            <option key={r.id} value={r.id}>{dateLabel(r.created_at)} · {r.id.slice(0, 6)}</option>
          ))}
        </select>
      </label>
      {!baseline ? (
        <p className="lab-empty">
          {candidates.length ? '按业务键核对两份完整输出，差额为当前减基准。' : '暂无同一项目、同名输出的其他已完成批次。'}
        </p>
      ) : candidates.some((r) => r.id === baseline) ? (
        <LoadPair key={baseline} baseline={baseline} current={run.id} project={run.project_id} output={output} />
      ) : <p role="alert" className="lab-error">基准批次已过期，请重新选择。</p>}
    </section>
  );
}

function LoadPair({ baseline, current, project, output }: {
  baseline: string;
  current: string;
  project: string;
  output: string;
}) {
  const [pair, setPair] = useState<Pair>();
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function read(id: string) {
      const preview = await api.preview(id, signal);
      const table = preview.result?.outputs[output];
      if (preview.id !== id || preview.project_id !== project || preview.status !== 'completed' ||
          table?.kind !== 'table') throw new Error('未找到匹配的已完成批处理输出表。');
      return table;
    }
    void Promise.all([read(baseline), read(current)])
      .then(([a, b]) => {
        if (!signal.aborted) setPair({ baseline: a, current: b });
      })
      .catch((e) => {
        if (!signal.aborted) setError(problem(e));
        controller.abort();
      });
    return () => controller.abort();
  }, [baseline, current, project, output]);

  if (error) return <p className="lab-error" role="alert">无法对账 · {error}</p>;
  return pair ? <Differences {...pair} /> : <p className="lab-empty">正在读取两份批处理结果…</p>;
}

function compare(baseline: Table, current: Table, key: string, value: string) {
  try {
    return { changes: compareTables(baseline, current, key, value) };
  } catch (e) {
    return { error: problem(e) };
  }
}

function Differences({ baseline, current }: Pair) {
  const { keys, values } = useMemo(() => comparisonColumns(baseline, current), [baseline, current]);
  const [key, setKey] = useState(keys.find((k) => !values.includes(k))?.name ?? keys[0]?.name ?? '');
  const [field, setField] = useState('');
  const amounts = values.filter((f) => f.name !== key);
  const value = amounts.find((f) => f.name === field)?.name ?? amounts[0]?.name ?? '';
  const result = compare(baseline, current, key, value);
  return (
    <>
      <div className="flex comparison-fields">
        <label className="row">
          业务键列
          <select value={key} onChange={(e) => setKey(e.target.value)}>
            {keys.map((f) => <option key={f.name} value={f.name}>{f.name} · {f.type}</option>)}
          </select>
        </label>
        <label className="row">
          整数值列
          <select value={value} onChange={(e) => setField(e.target.value)}>
            {amounts.map((f) => <option key={f.name} value={f.name}>{f.name} · {f.type}</option>)}
          </select>
        </label>
      </div>
      {!result.changes ? (
        <p role="alert" className="lab-error">{result.error}</p>
      ) : !result.changes.length ? (
        <p className="mint">结果一致 · 已核对 {current.total_rows} 个业务键的 {value}</p>
      ) : (
        <>
          <p className="muted">基准 {baseline.total_rows} 行 · 当前 {current.total_rows} 行 · {result.changes.length} 个差异键，重复键只列行数。</p>
          <div className="lab-scroll card scroll">
            <table aria-label="对账差异">
              <thead><tr><th>{key}</th><th>类型</th><th>基准</th><th>当前</th><th>差额（当前减基准）</th></tr></thead>
              <tbody>
                {result.changes.map((row) => (
                  <tr key={row.key}>
                    <td>{row.key}</td><td>{row.kind}</td><td>{row.baseline}</td>
                    <td>{row.current}</td><td>{row.delta}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </>
  );
}
