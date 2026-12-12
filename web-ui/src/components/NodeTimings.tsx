import type { RunResponse } from '../types';

type Result = Extract<RunResponse, { status: 'completed' }>['result'];
type Query = Result['datafusion_metrics'][number];

export interface NodeNavigation {
  canLocate?: (id: string) => boolean;
  onLocate?: (id: string) => void;
}

function duration(ns: number | undefined) {
  if (ns === undefined) return 'Unavailable';
  return ns < 1_000_000 ? `${ns.toLocaleString()} ns` : `${(ns / 1_000_000).toFixed(3)} ms`;
}

function Ports({ rows }: { rows: Record<string, number> }) {
  const entries = Object.entries(rows);
  if (!entries.length) return 'Unavailable';
  return entries.map(([name, count]) => <span key={name}>{name} · {count.toLocaleString()}</span>);
}

function Queries({ queries }: { queries: Query[] }) {
  if (!queries.length) return <small>DataFusion queries unavailable</small>;
  return (
    <details>
      <summary>DataFusion queries ({queries.length})</summary>
      <div className="table-wrap">
        <table>
          <thead><tr><th>Query</th><th>Planning</th><th>Execution</th><th>Spill</th></tr></thead>
          <tbody>
            {queries.map((query) => (
              <tr key={query.query_id}>
                <td>Query {query.query_id}</td>
                <td>{duration(query.planning_ns)}</td>
                <td>{duration(query.execution_ns)}</td>
                <td>{query.diagnostics_collected && Number.isSafeInteger(query.spill_bytes)
                  ? `${query.spill_bytes.toLocaleString()} B` : 'Unavailable'}</td>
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
    <section className="run-metrics" aria-label="Node timings">
      <h3>Node timings</h3>
      {nodes.length
        ? <p>Slowest first · Full port row counts · Node and query times can overlap.</p>
        : <p>Node timings unavailable</p>}
      {nodes.map(([id, timing]) => (
        <article className="metric-card" key={id} aria-label={id}>
          <div className="node-timing">
            <strong>{id}</strong>
            <span title={`${timing.duration_ns} ns`}>{duration(timing.duration_ns)}</span>
            <div><small>Inputs</small><Ports rows={timing.input_rows} /></div>
            <div><small>Outputs</small><Ports rows={timing.output_rows} /></div>
            <button className="text-button" type="button" aria-label={`Locate ${id}`}
              disabled={!canLocate?.(id)} onClick={() => onLocate?.(id)}>Locate</button>
          </div>
          <Queries queries={groups.get(id) ?? []} />
        </article>
      ))}
      {[...groups].map(([id, queries]) => {
        if (id !== null && Object.hasOwn(result.node_timings, id)) return null;
        const label = id ?? 'Unassigned queries';
        return (
          <article className="metric-card" key={id} aria-label={label}>
            <strong>{label}</strong> {id !== null && <small>Timing unavailable</small>}
            <Queries queries={queries} />
          </article>
        );
      })}
    </section>
  );
}
