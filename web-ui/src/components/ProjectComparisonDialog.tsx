import { useEffect, useState } from 'react';

import { api } from '../api/client';
import type { components } from '../api/schema';
import { ActionDialog } from './ActionDialog';

export function ProjectComparisonDialog({ projectId, file, onClose }: {
  projectId: string;
  file: File;
  onClose: () => void;
}) {
  const format = /\.ya?ml$/i.test(file.name) ? 'yaml' : 'json';
  const oversized = file.size > 10 * 1024 * 1024;
  const [result, setResult] = useState<components['schemas']['ProjectComparisonResponse'] | null>(null);
  const [requestError, setRequestError] = useState<string | null>(null);
  const error = oversized ? 'Project files are limited to 10 MiB.' : requestError;

  useEffect(() => {
    if (oversized) return;
    const controller = new AbortController();
    void api.compareProject(projectId, file, format, controller.signal).then(
      (comparison) => { if (!controller.signal.aborted) setResult(comparison); },
      (reason: Error) => { if (!controller.signal.aborted) setRequestError(reason.message); },
    );
    return () => controller.abort();
  }, [file, format, oversized, projectId]);

  return (
    <ActionDialog title="Compare project file" onClose={onClose} actions={(
      <button className="ghost-button" type="button" onClick={onClose}>Close</button>
    )}>
      <p>Saved project <strong>{projectId}</strong> compared with <strong>{file.name}</strong></p>
      {error && <p role="alert">{error}</p>}
      {!result && !error && <p role="status">Comparing project files…</p>}
      {result && (
        <>
          <p role="status">{result.truncated ? 'Partial differences · showing the first 100 changes'
            : result.differences.length ? `${result.differences.length} changes` : 'No differences'}</p>
          {result.differences.length > 0 && (
            <div className="file-preview-scroll">
              <table className="file-preview-table">
                <thead><tr><th>Field</th><th>Change</th><th>Saved</th><th>File</th></tr></thead>
                <tbody>{result.differences.map((item, index) => (
                  <tr key={index}>
                    <td>{item.path}</td>
                    <td>{item.change}</td>
                    {item.redacted ? <td colSpan={2}>Values hidden</td>
                      : <><td>{item.before ?? '—'}</td><td>{item.after ?? '—'}</td></>}
                  </tr>
                ))}</tbody>
              </table>
            </div>
          )}
        </>
      )}
    </ActionDialog>
  );
}
