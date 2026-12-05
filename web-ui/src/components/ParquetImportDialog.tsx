import { useEffect, useState } from 'react';

import { api } from '../api/client';
import type { components } from '../api/schema';
import { ActionDialog } from './ActionDialog';

type ParquetPreview = components['schemas']['ParquetImportResponse'];

export function ParquetImportDialog({ file, input, onClose, onConfirm }: {
  file: File;
  input: string;
  onClose: () => void;
  onConfirm: (input: string, data: string) => void;
}) {
  const [binding, setBinding] = useState(input);
  const [preview, setPreview] = useState<ParquetPreview | null>(null);
  const oversized = file.size > 4 * 1024 * 1024;
  const [requestError, setError] = useState<string | null>(null);
  const error = oversized ? 'Parquet uploads are limited to 4 MiB.' : requestError;

  useEffect(() => {
    if (oversized) return;
    const controller = new AbortController();
    void api.importParquet(file, controller.signal).then(
      (result) => { if (!controller.signal.aborted) setPreview(result); },
      (reason: Error) => { if (!controller.signal.aborted) setError(reason.message); },
    );
    return () => controller.abort();
  }, [file, oversized]);

  return (
    <ActionDialog title="Import Parquet" onClose={onClose} actions={(
      <>
        <button className="ghost-button" type="button" onClick={onClose}>Cancel</button>
        <button
          className="run-button"
          type="button"
          disabled={!preview || !binding.trim()}
          onClick={() => { if (preview) onConfirm(binding.trim(), preview.data); }}
        >Confirm import</button>
      </>
    )}>
      <p>{file.name}</p>
      <label>Bind Parquet to graph input
        <input value={binding} onChange={(event) => setBinding(event.target.value)} />
      </label>
      {error && <p role="alert">{error}</p>}
      {!preview && !error && <p role="status">Reading Parquet…</p>}
      {preview && (
        <>
          <p>Showing {preview.rows.length} of {preview.total_rows} rows. The full table is embedded in saved and exported projects.</p>
          <div className="file-preview-scroll">
            <table className="file-preview-table">
              <thead><tr>{preview.schema_fields.map((field, index) => (
                <th key={index} scope="col">{field.name}<br />{field.type}{field.nullable ? ' (nullable)' : ''}</th>
              ))}</tr></thead>
              <tbody>{preview.rows.map((row, index) => (
                <tr key={index}>{row.map((cell, column) => <td key={column}>{cell ?? 'null'}</td>)}</tr>
              ))}</tbody>
            </table>
          </div>
        </>
      )}
    </ActionDialog>
  );
}
