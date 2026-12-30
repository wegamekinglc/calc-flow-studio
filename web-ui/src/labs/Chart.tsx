import { useEffect, useState } from 'react';
import { useElementWidth } from '../components/panelLayout';
import { readableField } from './labels';
import { Maximize, Minimize, ArrowRight, GitBranch } from 'lucide-react';
import { api } from '../api/client';
import { columns, exactInteger, groupKey, series, timeLabel, type Point } from './series';
import { dateLabel, display, problem, type ResultRun, type Row, type Table } from './model';

const number = (n: number) => n.toLocaleString('en-US', { maximumSignificantDigits: 7 });
const signed = new Intl.NumberFormat('en-US', { signDisplay: 'exceptZero' });
const left = 96,
  top = 24,
  bottom = 298;

function Plot({
  points,
  prior,
  selected,
  timed,
  streaming,
  onPin,
}: {
  points: Point[];
  prior: Point[];
  selected?: Row;
  timed: boolean;
  streaming: boolean;
  onPin: (row: Row) => void;
}) {
  const [hover, setHover] = useState<Point>();
  const { ref, width: panelWidth } = useElementWidth<HTMLDivElement>();
  const width = Math.max(535, panelWidth || 1000);
  const right = width - 36;
  const all = [...points, ...prior];
  const minT = Math.min(...all.map((p) => p.t)),
    maxT = Math.max(...all.map((p) => p.t));
  const low = Math.min(...all.map((p) => p.y)),
    high = Math.max(...all.map((p) => p.y));
  const pad = (high - low || Math.abs(high) || 1) * 0.1;
  const min = low - pad,
    max = high + pad;
  const x = (p: Point) => left + (right - left) * (maxT === minT ? 0.5 : (p.t - minT) / (maxT - minT));
  const y = (p: Point) => bottom - ((bottom - top) * (p.y - min)) / (max - min);
  const path = (list: Point[]) => list.map((p) => x(p) + ',' + y(p)).join(' ');
  const focus =
    points.find((p) => p.row === hover?.row) ?? points.find((p) => p.row === selected) ?? points.at(-1);
  const start = points[0],
    end = points.at(-1);
  if (!start || !end || !focus) return <p className="lab-empty">当前范围没有可绘制的数值</p>;
  const label = (t: number) =>
    timed ? timeLabel(t).slice(maxT - minT >= 86400000 ? 5 : 11) : '#' + Math.round(t);
  const nearest = (e: React.MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const dist = (p: Point) =>
      Math.hypot(
        e.clientX - rect.left - (x(p) * rect.width) / width,
        e.clientY - rect.top - (y(p) * rect.height) / 345,
      );
    return points.reduce((best, p) => (dist(p) < dist(best) ? p : best), start);
  };
  const ticks = Math.min(Math.floor(width / 155), 6, new Set(all.map((p) => p.t)).size);
  const ys = points.map((p) => p.y);
  return (
    <div className="plot" ref={ref}>
      <div className="KPI spread">
        <div className="stats flex">
          {[
            [streaming ? '最新值' : '期末值', end.y],
            ['最高值', Math.max(...ys)],
            ['最低值', Math.min(...ys)],
            ['平均值', ys.reduce((sum, v) => sum + v, 0) / ys.length],
          ].map(([title, v], i) => (
            <div key={title}>
              <small className="muted">{title}</small>
              <div className={'statnum ' + (i === 0 ? 'latest mint' : '')}>{number(Number(v))}</div>
            </div>
          ))}
        </div>
        <div className="legend">
          <span className="mint">━ 当前运行</span>
          {!!prior.length && <span className="violet">┅ 对比批次</span>}
          <span>
            {points.length} 个点{timed ? ' · UTC' : ''}
          </span>
        </div>
      </div>
      <svg
        viewBox={'0 0 ' + width + ' 345'}
        preserveAspectRatio="none"
        role="img"
        aria-label="时序图"
        tabIndex={0}
        aria-description="点击或按左右方向键选择数据点"
        onKeyDown={(e) => {
          if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
          e.preventDefault();
          const i = points.indexOf(focus) + (e.key === 'ArrowLeft' ? -1 : 1);
          const point = points[Math.min(points.length - 1, Math.max(0, i))];
          if (point) {
            setHover(undefined);
            onPin(point.row);
          }
        }}
        onMouseMove={(e) => setHover(nearest(e))}
        onMouseLeave={() => setHover(undefined)}
        onClick={(e) => onPin(nearest(e).row)}
      >
        <defs>
          <linearGradient id="area" x2="0" y2="1">
            <stop stopColor="var(--mint)" stopOpacity=".21" />
            <stop offset="1" stopColor="var(--mint)" stopOpacity=".01" />
          </linearGradient>
        </defs>
        {Array.from({ length: 6 }, (_, i) => {
          const pos = top + ((bottom - top) * i) / 5;
          return (
            <g key={i}>
              <line x1={left} x2={right} y1={pos} y2={pos} stroke="var(--line)" strokeDasharray="4 4" />
              <text x={left - 12} y={pos + 4} textAnchor="end">
                {number(max - ((max - min) * i) / 5)}
              </text>
            </g>
          );
        })}
        {Array.from({ length: ticks }, (_, i) => {
          const f = ticks === 1 ? 0.5 : i / (ticks - 1);
          return (
            <text
              key={i}
              x={left + (right - left) * f}
              y={326}
              textAnchor={i === ticks - 1 && ticks > 1 ? 'end' : 'middle'}
            >
              {label(minT + f * (maxT - minT))}
            </text>
          );
        })}
        <polygon
          fill="url(#area)"
          points={x(start) + ',' + bottom + ' ' + path(points) + ' ' + x(end) + ',' + bottom}
        />
        {!!prior.length && (
          <polyline points={path(prior)} fill="none" stroke="#a491f4" strokeWidth={2} strokeDasharray="6 5" />
        )}
        <polyline
          points={path(points)}
          fill="none"
          stroke="var(--mint)"
          strokeWidth={2.4}
          strokeLinejoin="round"
        />
        {points.length <= 60 &&
          points.map((p, i) => <circle key={i} cx={x(p)} cy={y(p)} r={3} fill="var(--mint)" />)}
        <line x1={x(focus)} x2={x(focus)} y1={top} y2={bottom} stroke="var(--mint)" strokeDasharray="3 4" />
        <circle cx={x(focus)} cy={y(focus)} r={5} stroke="#12211d" fill="var(--mint)" strokeWidth={2} />
        {(hover ?? selected) && (
          <g
            transform={`translate(${x(focus) > right - 220 ? x(focus) - 214 : x(focus) + 10},${Math.max(4, y(focus) - 63)})`}
          >
            <rect width={200} height={53} rx={6} fill="#252e39" stroke="#3d4856" />
            <text x={12} y={20}>
              {timed ? timeLabel(focus.t) : label(focus.t)}
            </text>
            <text x={12} y={40} className="amount">
              {number(focus.y)}
            </text>
          </g>
        )}
      </svg>
    </div>
  );
}

function PointComparison({ point, field, timed, table }: {
  point: Point;
  field: Table['schema'][number];
  timed: boolean;
  table: Table;
}) {
  const [start, setStart] = useState<Point>();
  const [end, setEnd] = useState<Point>();
  const integer = (p: Point) => exactInteger(field.type, p.row[field.name]);
  const valid = integer(point) !== undefined;
  const describe = (p: Point) =>
    (timed ? timeLabel(p.t) + ' UTC · ' : '') +
    '第 ' + (table.rows.indexOf(p.row) + 1) + ' 行 · ' + display(p.row[field.name]);
  const first = start && integer(start);
  const last = end && integer(end);
  const delta = first !== undefined && last !== undefined ? last - first : undefined;
  return (
    <div className="lab-bar point-comparison" role="group" aria-label="两点差额">
      <button className="btn" disabled={!valid} onClick={() => setStart(point)}>设为起点</button>
      <button className="btn" disabled={!valid} onClick={() => setEnd(point)}>设为终点</button>
      {valid && delta !== undefined && (
        <strong className="mint" role="status">
          差额 {signed.format(delta)}
          {field.name.endsWith('_cents') && ' 分'}
        </strong>
      )}
      <div aria-live="polite">
        {valid && point.row !== start?.row && point.row !== end?.row && (
          <div className="muted">当前 {describe(point)}</div>
        )}
        {start && <div>起点 {describe(start)}</div>}
        {end && <div>终点 {describe(end)}</div>}
        {!valid && <span className="lab-note">当前点无法比较，需选取可精确读取的整数。</span>}
      </div>
      {(start ?? end) && (
        <button className="lab-link" onClick={() => { setStart(undefined); setEnd(undefined); }}>
          清空选点
        </button>
      )}
    </div>
  );
}

export function Chart({
  table,
  output,
  run,
  history,
  selected,
  value,
  onValue,
  onView,
  onPin,
}: {
  table: Table;
  output: string;
  run: ResultRun;
  history: ResultRun[];
  selected?: Row;
  value: string;
  onView: (v: 'lineage' | 'table') => void;
  onValue: (v: string) => void;
  onPin: (row?: Row) => void;
}) {
  const { times, values, groups } = columns(table);
  const [large, enlarge] = useState(false);
  const [axis, setAxis] = useState(times[0]?.name ?? '');
  const [group, setGroup] = useState(() => {
    if (!axis || new Set(table.rows.map((row) => row[axis])).size === table.rows.length) return '';
    return groups.find((c) => new Set(table.rows.map((row) => groupKey(row[c.name]))).size > 1)?.name ?? '';
  });
  const [filter, setFilter] = useState(() => (selected && group ? groupKey(selected[group]) : ''));
  const [windowMs, setWindow] = useState(0);
  const [range, setRange] = useState([0, 100]);
  const [compare, setCompare] = useState('');
  const [previous, setPrevious] = useState<{ id: string; table?: Table; error?: string }>();
  useEffect(() => {
    if (!compare) return;
    const ctrl = new AbortController();
    void api
      .preview(compare, ctrl.signal)
      .then((res) => {
        if (ctrl.signal.aborted) return;
        const data = res.result?.outputs[output];
        if (data?.kind !== 'table') throw new Error('所选批次未产生同名表');
        setPrevious({ id: compare, table: data });
      })
      .catch((e) => {
        if (!ctrl.signal.aborted) setPrevious({ id: compare, error: problem(e) });
      });
    return () => ctrl.abort();
  }, [compare, output]);
  if (!values.length) return <p className="lab-empty">当前结果没有数值字段，请选择包含数值的输出表。</p>;
  const options = new Map<string, string>();
  if (group) {
    for (const row of table.rows) {
      const raw = row[group];
      options.set(groupKey(raw), raw == null ? '∅（空值）' : display(raw));
    }
  }
  const groupValue = options.has(filter) ? filter : (options.keys().next().value ?? '');
  const points = series(table.rows, axis, value, group, groupValue);
  const streaming = run.mode === 'stream';
  const from = range[0] ?? 0,
    to = range[1] ?? 100;
  const last = points.at(-1)?.t ?? 0;
  const visible = streaming
    ? points.filter((p) => !windowMs || !axis || p.t >= last - windowMs)
    : points.slice(Math.floor((points.length * from) / 100), Math.ceil((points.length * to) / 100));
  const other = compare && previous?.id === compare ? previous : undefined;
  const prior = other?.table
    ? series(other.table.rows, axis, value, group, groupValue).filter(
        (p) => (from === 0 || p.t >= (visible[0]?.t ?? 0)) && (to === 100 || p.t <= (visible.at(-1)?.t ?? 0)),
      )
    : [];
  const pinned = visible.find((p) => p.row === selected);
  const field = values.find((c) => c.name === value && /^u?int/i.test(c.type));
  const recent = pinned ? [pinned] : visible.slice(-5).reverse();
  const batches = history.filter(
    (h) =>
      h.id !== run.id && h.project_id === run.project_id && h.mode === 'batch' && h.status === 'completed',
  );
  return (
    <>
      <section className={'series card ' + (large ? 'enlarged' : '')}>
        <div className="chartcontrols flex">
          <h3 className="truncate" title={value}>
            {readableField(value)}
            {value.endsWith('_cents') ? '（分）' : ''}
          </h3>
          <span className="rule" />
          <label className="row">
            时间轴
            <select value={axis} onChange={(e) => setAxis(e.target.value)}>
              {times.map((c) => (
                <option value={c.name} key={c.name}>
                  {readableField(c.name)}
                </option>
              ))}
              <option value="">行号</option>
            </select>
          </label>
          <label className="row">
            数值
            <select value={value} onChange={(e) => onValue(e.target.value)}>
              {values.map((c) => (
                <option value={c.name} key={c.name}>
                  {readableField(c.name)}
                </option>
              ))}
            </select>
          </label>
          {!!groups.length && (
            <label className="row">
              分组
              <select
                value={group}
                onChange={(e) => {
                  setGroup(e.target.value);
                  setFilter('');
                  onPin();
                }}
              >
                <option value="">不分组</option>
                {groups.map((c) => (
                  <option value={c.name} key={c.name}>
                    {readableField(c.name)}
                  </option>
                ))}
              </select>
            </label>
          )}
          {group && (
            <label className="row">
              组值
              <select value={groupValue} onChange={(e) => {
                setFilter(e.target.value);
                onPin();
              }}>
                {[...options].map(([key, label]) => (
                  <option key={key} value={key}>{label}</option>
                ))}
              </select>
            </label>
          )}
          <div className="lab-grow" />
          {streaming ? (
            <div className="segments time-range">
              {[0, 10000, 60000, 300000, 900000].map((ms, i) => (
                <button
                  key={ms}
                  disabled={!axis && !!ms}
                  className={windowMs === ms ? 'on' : ''}
                  onClick={() => setWindow(ms)}
                >
                  {['全部', '10 秒', '1 分钟', '5 分钟', '15 分钟'][i]}
                </button>
              ))}
            </div>
          ) : (
            <label className="row">
              批次对比
              <select value={compare} onChange={(e) => setCompare(e.target.value)}>
                <option value="">{batches.length ? '选择对比批次' : '暂无同项目历史批次'}</option>
                {batches.map((b) => (
                  <option key={b.id} value={b.id}>
                    {dateLabel(b.created_at)} · {b.id.slice(0, 6)}
                  </option>
                ))}
              </select>
            </label>
          )}
          <button
            className="icon"
            aria-label={large ? '缩小时序图' : '放大时序图'}
            onClick={() => enlarge(!large)}
          >
            {large ? <Minimize /> : <Maximize />}
          </button>
        </div>
        {!axis && <p className="lab-note">使用记录顺序展示趋势。输出日期或时间戳字段即可按时间绘制。</p>}
        {other && !prior.length && (
          <p className="lab-note">{other.error ?? '对比批次中没有匹配的字段或时间点。'}</p>
        )}
        <Plot
          streaming={streaming}
          points={visible}
          prior={prior}
          selected={selected}
          timed={!!axis}
          onPin={onPin}
        />
        {pinned && field ? (
          <PointComparison
            key={JSON.stringify([run.id, output, axis, group, pinned.row[group], value, field.type])}
            point={pinned}
            field={field}
            timed={!!axis}
            table={table}
          />
        ) : (
          <p className="muted sm">
            {field
              ? (selected || !visible.length ? '当前记录无法比较。' : '') + '点击图表或按左右方向键选点，核对两点差额。'
              : '当前列无法比较，请选择整数列核对两点差额。'}
          </p>
        )}
        {!streaming && (
          <div className="lab-bar lab-range">
            <small>起点 {from}%</small>
            <input
              type="range"
              aria-label="区间起点"
              min="0"
              max="99"
              value={from}
              onChange={(e) => setRange([Math.min(+e.target.value, to - 1), to])}
            />
            <small>终点 {to}%</small>
            <input
              type="range"
              aria-label="区间终点"
              min="1"
              max="100"
              value={to}
              onChange={(e) => setRange([from, Math.max(+e.target.value, from + 1)])}
            />
            <button className="lab-link" onClick={() => setRange([0, 100])}>
              重置
            </button>
          </div>
        )}
      </section>
      <div className="sampleHead spread">
        <h3 className="row">
          {pinned ? '选中记录' : '最近数据'}{' '}
          <small className="muted">
            {pinned
              ? axis
                ? timeLabel(pinned.t) + ' UTC'
                : '第 ' + pinned.t + ' 行'
              : axis
                ? '按时间倒序'
                : '按行号倒序'}
          </small>
        </h3>
        <button className="bare mint" onClick={() => onView('table')}>
          查看结果数据
          <ArrowRight />
        </button>
      </div>
      <div className="card scroll">
        <table className="res-table">
          <thead>
            <tr>
              {table.schema.map((f) => (
                <th key={f.name}>
                  <code>{f.name}</code>
                </th>
              ))}
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {recent.map(({ row }, i) => (
              <tr key={i} className={row === selected ? 'point-row' : ''} onClick={() => onPin(row)}>
                {table.schema.map((f) => (
                  <td key={f.name} className={f.name === value ? 'value' : ''}>
                    <code>{display(row[f.name])}</code>
                  </td>
                ))}
                <td>
                  <button
                    className="bare mint"
                    onClick={() => {
                      onPin(row);
                      onView('lineage');
                    }}
                  >
                    <GitBranch />
                    追溯
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
