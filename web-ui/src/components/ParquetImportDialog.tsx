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
  const error = oversized ? 'Parquet 文件上限为 4 MiB。' : requestError;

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
    <ActionDialog title="导入 Parquet" onClose={onClose} actions={(
      <>
        <button className="ghost-button" type="button" onClick={onClose}>取消</button>
        <button
          className="run-button"
          type="button"
          disabled={!preview || !binding.trim()}
          onClick={() => { if (preview) onConfirm(binding.trim(), preview.data); }}
        >确认导入</button>
      </>
    )}>
      <p>{file.name}</p>
      <label>绑定到输入端口
        <input value={binding} onChange={(event) => setBinding(event.target.value)} />
      </label>
      {error && <p role="alert">{error}</p>}
      {!preview && !error && <p role="status">正在读取 Parquet…</p>}
      {preview && (
        <>
          <p>显示 {preview.rows.length} 行，共 {preview.total_rows} 行。保存和导出时将嵌入整张表。</p>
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
