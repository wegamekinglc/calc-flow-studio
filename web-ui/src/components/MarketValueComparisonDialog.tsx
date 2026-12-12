import { useEffect, useRef, useState } from 'react';

import { api } from '../api/client';
import type { components } from '../api/schema';
import { ActionDialog } from './ActionDialog';

type Comparison = components['schemas']['MarketValueComparison'];
type RunIds = components['schemas']['MarketValueComparisonRun'];

const statusText: Record<Comparison['status'], string> = {
  pending: '正在运行批处理和流处理…',
  incomplete: '结果不完整',
  match: '结果一致',
  different: '结果不一致',
};

const tableTitles: Record<string, string> = {
  'contract_market_value.output': '合约市值',
  'strategy_market_value.output': '策略市值',
};

function pollDelay(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const finish = () => {
      clearTimeout(timeout);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timeout = setTimeout(finish, 350);
    signal.addEventListener('abort', finish, { once: true });
  });
}

export function MarketValueComparisonDialog({ onClose }: { onClose: () => void }) {
  const active = useRef<AbortController | null>(null);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<Comparison | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => () => active.current?.abort(), []);

  const start = async () => {
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    const aborted = () => signal.aborted;
    let ids: RunIds | undefined;
    let finished = false;
    setRunning(true);
    setResult(null);
    setError(null);
    try {
      // Keep the submission response available so a close during startup can cancel both runs.
      ids = await api.startMarketValueComparison();
      while (!aborted()) {
        const current = await api.marketValueComparison(ids.job_id, signal);
        if (aborted()) break;
        if (current.job_id !== ids.job_id || current.preview_id !== ids.preview_id) {
          throw new Error('对比响应与请求的运行记录不匹配。');
        }
        if (current.status !== 'pending') {
          finished = true;
          setResult(current);
          break;
        }
        await pollDelay(signal);
      }
    } catch (reason) {
      if (!aborted()) setError((reason as Error).message);
    } finally {
      if (ids && !finished) {
        await Promise.allSettled([api.cancelPreview(ids.preview_id), api.cancelJob(ids.job_id)]);
      }
      if (!aborted()) setRunning(false);
    }
  };

  const close = () => {
    active.current?.abort();
    onClose();
  };

  return (
    <ActionDialog title="对比批处理与流处理" onClose={close} actions={(
      <>
        <button className="ghost-button" type="button" onClick={close}>
          {running ? '取消对比' : '关闭'}
        </button>
        {!running && (
          <button className="run-button" type="button" onClick={() => void start()}>
            开始对比
          </button>
        )}
      </>
    )}>
      <p>分别用批处理和流处理运行内置的策略市值 SQL 示例。</p>
      {running && <p role="status">{statusText.pending}</p>}
      {error && <p role="alert">结果不完整。 {error}</p>}
      {result && (
        <>
          <h3 role="status">{statusText[result.status]}</h3>
          {result.reason && <p>{result.reason}</p>}
          {result.final_strategy_cents != null && (
            <p>最终策略市值 {BigInt(result.final_strategy_cents).toLocaleString('en-US')} 分</p>
          )}
          {result.tables.map((table) => (
            <section key={table.binding} aria-label={tableTitles[table.binding] ?? table.binding}>
              <h4>{tableTitles[table.binding] ?? table.binding}</h4>
              <p>批处理 {table.batch_complete ? `${table.batch_rows} 行` : '不完整'} · 流处理 {table.stream_complete ? `${table.stream_rows} 行` : '不完整'}</p>
              {table.reason && <p>{table.reason}</p>}
              {table.differences.length > 0 && (
                <div className="file-preview-scroll">
                  <table className="file-preview-table">
                    <thead><tr><th>键</th><th>差异</th><th>批处理（分）</th><th>流处理（分）</th></tr></thead>
                    <tbody>{table.differences.map((difference, index) => (
                      <tr key={index}>
                        <td>{difference.key.join(' · ')}</td>
                        <td>{difference.change}{difference.side && ` · ${difference.side}`}</td>
                        <td>{difference.batch_cents ?? '—'}</td>
                        <td>{difference.stream_cents ?? '—'}</td>
                      </tr>
                    ))}</tbody>
                  </table>
                </div>
              )}
            </section>
          ))}
        </>
      )}
    </ActionDialog>
  );
}
