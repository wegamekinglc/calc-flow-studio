import type { RunResponse } from '../types';

type Result = Extract<RunResponse, { status: 'completed' }>['result'];
type Query = Result['datafusion_metrics'][number];

export interface NodeNavigation {
  canLocate?: (id: string) => boolean;
  onLocate?: (id: string) => void;
}

function duration(ns: number | undefined) {
  if (ns === undefined) return '不可用';
  return ns < 1_000_000 ? `${ns.toLocaleString()} ns` : `${(ns / 1_000_000).toFixed(3)} ms`;
}

function Ports({ rows }: { rows: Record<string, number> }) {
  const entries = Object.entries(rows);
  if (!entries.length) return '不可用';
  return entries.map(([name, count]) => <span key={name}>{name} · {count.toLocaleString()}</span>);
}

function Queries({ queries }: { queries: Query[] }) {
  if (!queries.length) return <small>无法获取 DataFusion 查询</small>;
  return (
    <details>
      <summary>DataFusion 查询（{queries.length}）</summary>
      <div className="table-wrap">
        <table>
          <thead><tr><th>查询</th><th>规划</th><th>执行</th><th>磁盘溢写</th></tr></thead>
          <tbody>
            {queries.map((query) => (
              <tr key={query.query_id}>
                <td>查询 {query.query_id}</td>
                <td>{duration(query.planning_ns)}</td>
                <td>{duration(query.execution_ns)}</td>
                <td>{query.diagnostics_collected && Number.isSafeInteger(query.spill_bytes)
                  ? `${query.spill_bytes.toLocaleString()} B` : '不可用'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

export function NodeTimings({ result, canLocate, onLocate }: NodeNavigation & { result: Result }) {
  const groups = new Map<string | null, Query[]>();
  for (const query of result.datafusion_metrics) {
    const group = groups.get(query.node_id);
    if (group) group.push(query);
    else groups.set(query.node_id, [query]);
  }
  const nodes = Object.entries(result.node_timings).sort(([, a], [, b]) => b.duration_ns - a.duration_ns);
  return (
    <section className="run-metrics" aria-label="节点耗时">
      <h3>节点耗时</h3>
      {nodes.length
        ? <p>按耗时降序排列。统计端口全部行数，节点与查询耗时可能重叠。</p>
        : <p>暂无节点耗时</p>}
      {nodes.map(([id, timing]) => (
        <article className="metric-card" key={id} aria-label={id}>
          <div className="node-timing">
            <strong>{id}</strong>
            <span title={`${timing.duration_ns} ns`}>{duration(timing.duration_ns)}</span>
            <div><small>输入</small><Ports rows={timing.input_rows} /></div>
            <div><small>输出</small><Ports rows={timing.output_rows} /></div>
            <button className="text-button" type="button" aria-label={`定位 ${id}`}
              disabled={!canLocate?.(id)} onClick={() => onLocate?.(id)}>定位</button>
          </div>
          <Queries queries={groups.get(id) ?? []} />
        </article>
      ))}
      {[...groups].map(([id, queries]) => {
        if (id !== null && Object.hasOwn(result.node_timings, id)) return null;
        const label = id ?? '未归属查询';
        return (
          <article className="metric-card" key={id} aria-label={label}>
            <strong>{label}</strong> {id !== null && <small>暂无耗时</small>}
            <Queries queries={queries} />
          </article>
        );
      })}
    </section>
  );
}
