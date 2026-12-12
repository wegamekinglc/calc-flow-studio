import { useState } from 'react';
import { useElementWidth } from '../components/panelLayout';
import { ArrowRight, Database, GitBranch, Sigma, Table2 } from 'lucide-react';
import type { OutputPreview } from '../types';
import { display, type Header, type Row, type RunPlan } from './model';
import { titleOf, operatorName, outputName } from './labels';
import { lineage, reconcile } from './lineage';

export function Lineage({
  plan,
  output,
  outputs,
  headers,
  at,
  selected,
  onSource,
  onLocate,
  field,
  onField,
}: {
  plan: RunPlan;
  output: string;
  outputs: Record<string, OutputPreview>;
  headers: Header[];
  at: string;
  selected?: Row;
  onSource: (h: Header) => void;
  onLocate?: (id: string) => void;
  field: string;
  onField: (name: string) => void;
}) {
  const [choice, choose] = useState('');
  const { ref, width: viewport } = useElementWidth<HTMLDivElement>();
  const [fit, setFit] = useState(true);
  const graph = lineage(plan, output, field, headers, at);
  if (!graph) return <p className="lab-empty">无法匹配该输出的图端口，未推断依赖。</p>;
  const { vertices, links, width, height, root } = graph;
  const scale = fit && viewport ? Math.max(0.64, Math.min(1, (viewport - 2) / width)) : 1;
  const active = vertices.get(choice) ?? vertices.get(root);
  const table = outputs[output];
  const parts = selected ? reconcile(selected, outputs) : [];
  return (
    <>
      <div className="lab-bar">
        <GitBranch />
        <h2>数据血缘</h2>
        {table?.kind === 'table' && (
          <select aria-label="追踪字段" value={field} onChange={(e) => onField(e.target.value)}>
            <option value="">全部字段</option>
            {table.schema.map((c) => (
              <option key={c.name}>{c.name}</option>
            ))}
          </select>
        )}
        <div className="lab-grow" />
        <small>运行时快照 · 仅显示当前输出的上游</small>
        {viewport < width && <button onClick={() => setFit(!fit)}>{fit ? '原始大小' : '适应宽度'}</button>}
      </div>
      <div className="lineage-board" ref={ref}>
        <div style={{ width, height, position: 'relative', margin: 'auto', zoom: scale }}>
          <svg width={width} height={height}>
            <defs>
              <marker
                id="tip"
                viewBox="0 0 10 10"
                refX="9"
                refY="5"
                markerWidth="5"
                markerHeight="5"
                orient="auto"
              >
                <path d="M 0 0 L 10 5 L 0 10 z" fill="#69ab9c" />
              </marker>
            </defs>
            {links.map(({ from, to, port }) => {
              const a = vertices.get(from),
                b = vertices.get(to);
              if (!a || !b) return null;
              const x = a.x + 150,
                mid = (x + b.x) / 2,
                y = a.y + 40;
              return (
                <path
                  key={from + ':' + to + ':' + port}
                  d={`M ${x} ${y} C ${mid} ${y} ${mid} ${b.y + 40} ${b.x} ${b.y + 40}`}
                  stroke={a.fields.length ? 'var(--mint)' : '#648280'}
                  strokeWidth={1.6}
                  fill="none"
                  markerEnd="url(#tip)"
                >
                  <title>{port}</title>
                </path>
              );
            })}
          </svg>
          {[...vertices.values()].map((v) => {
            const Icon = v.node ? Sigma : v.key.startsWith('input:') ? Database : Table2;
            return (
              <button
                key={v.key}
                className="lineage-node"
                aria-pressed={active?.key === v.key}
                style={{ left: v.x, top: v.y }}
                onClick={() => choose(v.key)}
                title={v.title + ' ' + v.fields.join(', ')}
              >
                <small>
                  <Icon />
                  {(operatorName as Partial<Record<string, string>>)[v.kind] ?? v.kind}
                </small>
                <b>{v.kind === '结果' ? outputName(v.title) : titleOf(v.title)}</b>
                <code>{v.fields.join(', ') || '节点依赖'}</code>
              </button>
            );
          })}
        </div>
      </div>
      <p>连线来自提交时的计算图。高亮标出可从简单投影或表达式推断的字段，复杂算子可查看原始定义。</p>
      {active && (
        <div className="lab-card">
          <div className="lab-bar">
            <h2 className="lab-grow">
              {active.kind === '结果' ? outputName(active.title) : titleOf(active.title)}
            </h2>
            {active.source && (
              <button onClick={() => active.source && onSource(active.source)}>
                {active.source.version === 0 ? '查看样例数据' : '查看数据源 v' + active.source.version}
                <ArrowRight />
              </button>
            )}
            {active.node && onLocate && (
              <button onClick={() => active.node && onLocate(active.node)}>
                定位指标节点
                <ArrowRight />
              </button>
            )}
          </div>
          <pre>{active.details}</pre>
        </div>
      )}
      {selected && (
        <div className="lab-card">
          <h2>选中记录</h2>
          <pre>{JSON.stringify(selected, null, 2)}</pre>
          {parts.length > 0 && (
            <>
              <h2>同一估值时刻 · 合约市值核对（分）</h2>
              <p>
                {parts
                  .map((p) => display(p.contract) + ' (' + display(p.market_value_cents) + ')')
                  .join(' + ')}{' '}
                = {display(selected.strategy_market_value_cents)}
              </p>
            </>
          )}
        </div>
      )}
    </>
  );
}
