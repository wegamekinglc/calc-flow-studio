import { useEffect, useState } from 'react';
import { Activity } from 'lucide-react';
import { api } from '../api/client';
import { dateLabel, findSource, problem, type Header, type ResultRun, type Source } from './model';
import { statusName } from './labels';

export function SourceMonitor({
  source,
  header,
  catalog,
}: {
  source: Source;
  header: Header;
  catalog: Header[];
}) {
  const [run, select] = useState<ResultRun>();
  const [error, setError] = useState('');
  const [windowMs, setWindow] = useState(60000);
  const d = source.definition;
  useEffect(() => {
    const ctrl = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      try {
        const runs = await api.resultRuns(ctrl.signal);
        if (ctrl.signal.aborted) return;
        const match = runs.find((r) => {
          if (!r.input_signature || r.input_signature !== header.signature) return false;
          const target = findSource(
            catalog,
            { label: 'file', port: '', signature: r.input_signature, fields: [] },
            r.created_at,
          );
          return target?.key === header.key && target.version === header.version;
        });
        select(match);
        setError('');
        if (match?.status === 'running' || match?.status === 'pending')
          timer = setTimeout(() => void load(), 1500);
      } catch (e) {
        if (!ctrl.signal.aborted) setError(problem(e));
      }
    };
    void load();
    return () => {
      ctrl.abort();
      clearTimeout(timer);
    };
  }, [header, catalog]);
  const points = run?.readings ?? [];
  const last = points.at(-1);
  const end = last ? Date.parse(last.at) : 0;
  const rates = points.flatMap((p, i) => {
    const previous = points[i - 1],
      at = Date.parse(p.at);
    if (!previous || at < end - windowMs || p.rows < previous.rows) return [];
    const elapsed = at - Date.parse(previous.at);
    return elapsed > 0 ? [{ at, rate: ((p.rows - previous.rows) * 1000) / elapsed }] : [];
  });
  const max = Math.max(...rates.map((p) => p.rate), 1);
  const start = rates[0]?.at ?? end;
  const path = rates
    .map((p) => [((p.at - start) * 1000) / (end - start || 1), 95 - (p.rate / max) * 87].join(','))
    .join(' ');
  const fmt = (t: number) => new Date(t).toLocaleTimeString('zh-CN', { hour12: false });
  return (
    <div className="monitor card">
      <div className="chart">
        <div className="spread">
          <div className="charttop">
            <span className="muted">接入速率</span>
            <strong className="big">
              {rates.at(-1)?.rate.toLocaleString('zh-CN', { maximumFractionDigits: 1 }) ?? '—'}
            </strong>
            <span className="sm muted">行 / 秒</span>
          </div>
          <select
            aria-label="接入速率时间范围"
            value={windowMs}
            onChange={(e) => setWindow(Number(e.target.value))}
          >
            <option value={60000}>最近 1 分钟</option>
            <option value={300000}>最近 5 分钟</option>
            <option value={900000}>最近 15 分钟</option>
          </select>
        </div>
        {rates.length > 1 ? (
          <>
            <div className="plot">
              <svg
                width="100%"
                height="100%"
                viewBox="0 0 1000 100"
                preserveAspectRatio="none"
                aria-label="接入速率随时间的变化"
              >
                <defs>
                  <linearGradient id="intake" x2="0" y2="1">
                    <stop stopColor="var(--mint)" stopOpacity=".23" />
                    <stop offset="1" stopColor="var(--mint)" stopOpacity="0" />
                  </linearGradient>
                </defs>
                {[10, 50, 95].map((y) => (
                  <line key={y} y1={y} y2={y} x1="0" x2="1000" stroke="var(--line)" strokeDasharray="3 4" />
                ))}
                <polygon points={'0,100 ' + path + ' 1000,100'} fill="url(#intake)" />
                <polyline
                  points={path}
                  stroke="var(--mint)"
                  strokeWidth="2"
                  vectorEffect="non-scaling-stroke"
                  fill="none"
                />
              </svg>
            </div>
            <div className="axis">
              {[0, 0.25, 0.5, 0.75, 1].map((x) => (
                <span key={x}>{fmt(start + (end - start) * x)}</span>
              ))}
            </div>
          </>
        ) : (
          <div className="intake-empty">
            <Activity />
            {error
              ? '读取速率失败 · ' + error
              : run
                ? '暂无足够的采样点'
                : '单独使用此版本启动流式任务后，可查看接入速率。'}
          </div>
        )}
        {run && (
          <small className="muted">
            {statusName(run.status)} · {dateLabel(run.created_at)}
            {last ? ' · 已读取 ' + last.rows.toLocaleString() + ' 行' : ''}
          </small>
        )}
      </div>
      <div className="meta">
        {[
          ['连接器', '文件流 · ' + d.format.toUpperCase()],
          ['数据位置', d.origin],
          ['事件时间', d.fields.find((f) => f.role === 'event_time')?.name ?? '未设置'],
          ['水位线延迟', d.delay_ms + ' ms'],
        ].map(([k, v]) => (
          <div className="spread" key={k}>
            <span className="muted">{k}</span>
            <code className="truncate" title={v}>
              {v}
            </code>
          </div>
        ))}
      </div>
    </div>
  );
}
