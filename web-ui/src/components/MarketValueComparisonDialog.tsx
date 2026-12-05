import { useEffect, useRef, useState } from 'react';

import { api } from '../api/client';
import type { components } from '../api/schema';
import { ActionDialog } from './ActionDialog';

type Comparison = components['schemas']['MarketValueComparison'];
type RunIds = components['schemas']['MarketValueComparisonRun'];

const statusText: Record<Comparison['status'], string> = {
  pending: 'Running Batch and Stream…',
  incomplete: 'Results incomplete',
  match: 'Results match',
  different: 'Results differ',
};

const tableTitles: Record<string, string> = {
  'contract_market_value.output': 'Contract market value',
  'strategy_market_value.output': 'Strategy market value',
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
          throw new Error('Comparison response does not match the requested runs.');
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
    <ActionDialog title="Compare Batch and Stream" onClose={close} actions={(
      <>
        <button className="ghost-button" type="button" onClick={close}>
          {running ? 'Cancel comparison' : 'Close'}
        </button>
        {!running && (
          <button className="run-button" type="button" onClick={() => void start()}>
            Run comparison
          </button>
        )}
      </>
    )}>
      <p>Runs the built-in SQL strategy market value example in both modes.</p>
      {running && <p role="status">{statusText.pending}</p>}
      {error && <p role="alert">Results incomplete. {error}</p>}
      {result && (
        <>
          <h3 role="status">{statusText[result.status]}</h3>
          {result.reason && <p>{result.reason}</p>}
          {result.final_strategy_cents != null && (
            <p>Final strategy total: {BigInt(result.final_strategy_cents).toLocaleString('en-US')} cents</p>
          )}
          {result.tables.map((table) => (
            <section key={table.binding} aria-label={tableTitles[table.binding] ?? table.binding}>
              <h4>{tableTitles[table.binding] ?? table.binding}</h4>
              <p>Batch: {table.batch_complete ? `${table.batch_rows} rows` : 'Incomplete'} · Stream: {table.stream_complete ? `${table.stream_rows} rows` : 'Incomplete'}</p>
              {table.reason && <p>{table.reason}</p>}
              {table.differences.length > 0 && (
                <div className="file-preview-scroll">
                  <table className="file-preview-table">
                    <thead><tr><th>Key</th><th>Difference</th><th>Batch (cents)</th><th>Stream (cents)</th></tr></thead>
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
