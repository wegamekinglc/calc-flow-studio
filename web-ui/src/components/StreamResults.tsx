import { useEffect, useState } from 'react';

import { api } from '../api/client';
import type { JobOutputsResponse } from '../types';
import { OutputPreviewCard } from './OutputPreviewCard';

interface StreamResultsProps {
  jobId: string;
  active: boolean;
}

export function StreamResults({ jobId, active }: StreamResultsProps) {
  const [outputs, setOutputs] = useState<JobOutputsResponse['outputs'] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;

    const refresh = async () => {
      try {
        const result = await api.jobOutputs(jobId, controller.signal);
        if (controller.signal.aborted) return;
        setOutputs(result.outputs);
        setError(null);
      } catch (error) {
        if (controller.signal.aborted) return;
        setError(error instanceof Error ? error.message : String(error));
      }
      if (active) timer = setTimeout(() => void refresh(), 1000);
    };

    void refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [jobId, active]);

  const previews = Object.entries(outputs ?? {});
  return (
    <section id="streaming-results" className="stream-results" aria-labelledby="stream-results-heading" tabIndex={-1}>
      <h3 id="stream-results-heading">Streaming results</h3>
      {error && (
        <div className="validation-banner invalid" role="alert">
          <strong>Could not load streaming results</strong>
          <span>{error}</span>
        </div>
      )}
      {previews.length > 0 ? (
        <div className="output-stack">
          {previews.map(([name, output]) => (
            <OutputPreviewCard key={name} name={name} output={output} mode="Stream" />
          ))}
        </div>
      ) : !error && (
        <p className="stream-results-status" role="status">
          {active ? 'Waiting for committed rows from file sinks…'
            : outputs === null ? 'Loading committed results…'
              : 'No committed rows are available to preview from file sinks.'}
        </p>
      )}
    </section>
  );
}
