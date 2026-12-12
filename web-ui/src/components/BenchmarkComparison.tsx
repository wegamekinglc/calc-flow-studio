import { useMemo, useRef, useState } from 'react';

import {
  compareBenchmarkReports,
  parseBenchmarkReport,
  type BenchmarkReport,
} from './benchmarkComparisonModel';

const duration = (seconds: number): string => {
  if (seconds >= 1) return `${seconds.toFixed(3)} s`;
  if (seconds >= 0.001) return `${(seconds * 1_000).toFixed(3)} ms`;
  return `${(seconds * 1_000_000).toFixed(2)} µs`;
};

const reportLabel = (report: BenchmarkReport | null): string => {
  if (!report) return '尚未加载报告';
  const commit = report.commit_info?.id;
  return `${report.benchmarks.length} 个用例${typeof commit === 'string' ? ` · ${commit.slice(0, 8)}` : ''}`;
};

const issueValue = (value: unknown): string => {
  if (value === undefined) return 'missing';
  if (typeof value === 'string') return value;
  return JSON.stringify(value);
};

export function BenchmarkComparison() {
  const [baseline, setBaseline] = useState<BenchmarkReport | null>(null);
  const [current, setCurrent] = useState<BenchmarkReport | null>(null);
  const [error, setError] = useState('');
  const loadGeneration = useRef({ baseline: 0, current: 0 });
  const result = useMemo(
    () => (baseline && current ? compareBenchmarkReports(baseline, current) : null),
    [baseline, current],
  );

  const load = async (file: File | undefined, target: 'baseline' | 'current') => {
    if (!file) return;
    const generation = loadGeneration.current[target] + 1;
    loadGeneration.current[target] = generation;
    if (target === 'baseline') setBaseline(null);
    else setCurrent(null);
    setError('');
    try {
      const contents = await file.text();
      if (loadGeneration.current[target] !== generation) return;
      const report = parseBenchmarkReport(JSON.parse(contents) as unknown);
      if (target === 'baseline') setBaseline(report);
      else setCurrent(report);
    } catch (caught) {
      if (loadGeneration.current[target] !== generation) return;
      setError((caught as Error).message);
    }
  };

  return (
    <section className="benchmark-panel panel">
      <div className="panel-heading benchmark-heading">
        <div>
          <span className="eyebrow">性能报告</span>
          <h2>基准测试对比</h2>
          <p>可选择两份兼容的 pytest-benchmark JSON 报告。变异系数超过 5% 的场景仅供参考。</p>
        </div>
        <div className="benchmark-loaders">
          <label className="benchmark-file">
            基线
            <span>{reportLabel(baseline)}</span>
            <input aria-label="基线测试报告" type="file" accept="application/json,.json" onChange={(event) => void load(event.target.files?.[0], 'baseline')} />
          </label>
          <label className="benchmark-file">
            当前
            <span>{reportLabel(current)}</span>
            <input aria-label="当前测试报告" type="file" accept="application/json,.json" onChange={(event) => void load(event.target.files?.[0], 'current')} />
          </label>
        </div>
      </div>

      {error && <div role="alert" className="validation-banner invalid">{error}</div>}
      {result?.status === 'incompatible' && (
        <div role="alert" className="validation-banner invalid">
          <strong>测试报告不兼容</strong>
          <ul>
            {result.issues.map((issue, index) => (
              <li key={`${issue.code}-${issue.field}-${index}`}>
                <code>{issue.code}</code>{' '}
                <span>{issue.field}</span>{' '}
                {issueValue(issue.baseline)} → {issueValue(issue.current)}
              </li>
            ))}
          </ul>
        </div>
      )}
      {result?.status === 'unverified' && result.issues.length > 0 && (
        <div className="validation-banner">
          <strong>未验证</strong>
          <span>缺少 contract-v2 元数据，无法评估性能变化。</span>
        </div>
      )}
      {result?.status === 'unverified' && result.issues.length === 0 && (
        <div className="validation-banner">两份报告没有匹配的 contract-v2 测试场景。</div>
      )}
      {!baseline || !current ? (
        <div className="benchmark-empty">请加载测试规模和运行环境一致的基线报告和当前报告。</div>
      ) : result?.status === 'compatible' && result.rows.length > 0 && (
        <div className="table-wrap benchmark-table">
          <table>
            <thead>
              <tr><th>场景</th><th>基线</th><th>当前</th><th>变化</th><th>变异系数</th><th>评估</th></tr>
            </thead>
            <tbody>
              {result.rows.map((row) => (
                <tr key={row.key}>
                  <td>{row.scenario}{row.backend && <small>{row.backend}</small>}</td>
                  <td>{duration(row.baselineMean)}</td>
                  <td>{duration(row.currentMean)}</td>
                  <td className={row.deltaPercent > 0 ? 'negative-delta' : 'positive-delta'}>{row.deltaPercent > 0 ? '+' : ''}{row.deltaPercent.toFixed(1)}%</td>
                  <td>{row.baselineCovPercent.toFixed(1)}% → {row.currentCovPercent.toFixed(1)}%</td>
                  <td><span className={`comparison-status ${row.status}`}>{{regression:'性能下降',improvement:'性能提升',stable:'稳定',noisy:'波动较大'}[row.status]}</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
