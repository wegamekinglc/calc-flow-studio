import type { JoinHistory, JoinSample } from '../hooks/joinProgress';

type Reading = string | number | boolean | null | undefined;

function exact(value: Reading) {
  return typeof value === 'string' || (typeof value === 'number' && Number.isSafeInteger(value));
}

function display(value: Reading) {
  if (value == null) return '—';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  return exact(value) ? value : 'Unsafe integer';
}

function change(before: Reading, after: Reading) {
  if (before == null || after == null || !exact(before) || !exact(after)) return 'No comparison yet';
  const delta = BigInt(after) - BigInt(before);
  return `${delta > 0n ? '+' : ''}${delta}`;
}

function Side({ side, before, after }: { side: 'left' | 'right'; before?: JoinSample; after: JoinSample }) {
  const current = after.metric[side];
  const previous = before?.metric[side];
  const rows = (sample: JoinSample) => {
    if (sample.kind === 'Join') return sample.metric[side].retained_rows;
    return side === 'left' ? sample.metric.pending_left_rows : sample.metric.retained_right_rows;
  };
  const rowLabel = side === 'left' && after.kind === 'ASOF' ? 'Pending rows' : 'Retained rows';
  const readings: [string, Reading, Reading][] = [
    ['Watermark (µs)', previous?.watermark_micros, current.watermark_micros],
    [rowLabel, before && rows(before), rows(after)],
    ['Late rows', previous?.late_rows, current.late_rows],
    ['Idle', previous?.idle, current.idle],
    ['Ended', previous?.ended, current.ended],
  ];
  return (
    <div className="table-wrap">
      <table>
        <caption>{side === 'left' ? 'Left' : 'Right'}</caption>
        <thead><tr><th>Metric</th><th>Previous</th><th>Latest</th><th>Change</th></tr></thead>
        <tbody>
          {readings.map(([label, from, to]) => (
            <tr key={label}>
              <th scope="row">{label}</th>
              <td>{display(from)}</td>
              <td>{display(to)}</td>
              <td>{typeof to === 'boolean' ? '—' : change(from, to)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function JoinProgress({ history }: { history: JoinHistory }) {
  return (
    <section className="run-metrics join-progress" aria-label="Join progress">
      <h3>Join progress</h3>
      {history.stale && <p className="samples-stale">Samples stale · Status polling cannot refresh Join metrics.</p>}
      <p>Compare the last two samples per node. Use job status to confirm success or failure.</p>
      {[...history.pairs].map(([key, { current, previous }]) => {
        const label = `${current.kind} · ${current.metric.node_id}`;
        return (
          <article className="metric-card" key={key} aria-label={label}>
            <strong>{label}</strong>
            <p>
              {previous && <>Previous <time dateTime={previous.timestamp}>{previous.timestamp}</time> · </>}
              Latest <time dateTime={current.timestamp}>{current.timestamp}</time>
            </p>
            <div className="join-sides">
              <Side side="left" before={previous} after={current} />
              <Side side="right" before={previous} after={current} />
            </div>
          </article>
        );
      })}
    </section>
  );
}
