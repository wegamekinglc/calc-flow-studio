import type { JoinHistory, JoinSample } from '../hooks/joinProgress';

type Reading = string | number | boolean | null | undefined;

function exact(value: Reading) {
  return typeof value === 'string' || (typeof value === 'number' && Number.isSafeInteger(value));
}

function display(value: Reading) {
  if (value == null) return '—';
  if (typeof value === 'boolean') return value ? '是' : '否';
  return exact(value) ? value : '超出安全整数范围';
}

function change(before: Reading, after: Reading) {
  if (before == null || after == null || !exact(before) || !exact(after)) return '暂无对比';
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
  const rowLabel = side === 'left' && after.kind === 'ASOF' ? '待处理行' : '保留行';
  const readings: [string, Reading, Reading][] = [
    ['水位线（微秒）', previous?.watermark_micros, current.watermark_micros],
    [rowLabel, before && rows(before), rows(after)],
    ['迟到行', previous?.late_rows, current.late_rows],
    ['空闲', previous?.idle, current.idle],
    ['已结束', previous?.ended, current.ended],
  ];
  return (
    <div className="table-wrap">
      <table>
        <caption>{side === 'left' ? '左侧' : '右侧'}</caption>
        <thead><tr><th>指标</th><th>上次</th><th>最新</th><th>变化</th></tr></thead>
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

export function JoinProgress({ history, stale }: { history: JoinHistory; stale: boolean }) {
  return (
    <section className="run-metrics join-progress" aria-label="关联进度">
      <h3>关联进度</h3>
      {stale && <p className="samples-stale">样本已过期。状态轮询无法更新关联指标。</p>}
      <p>对比各节点最近两次采样。运行结果请以任务状态为准。</p>
      {[...history].map(([key, { current, previous }]) => {
        const label = `${current.kind} · ${current.metric.node_id}`;
        return (
          <article className="metric-card" key={key} aria-label={label}>
            <strong>{label}</strong>
            {previous && previous.lastGap !== current.lastGap && (
              <p className="samples-stale">两次采样间存在事件断档，变化仅反映这两个时点的差额。</p>
            )}
            <p>
              {previous && <>上次 <time dateTime={previous.timestamp}>{previous.timestamp}</time> · </>}
              最新 <time dateTime={current.timestamp}>{current.timestamp}</time>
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
