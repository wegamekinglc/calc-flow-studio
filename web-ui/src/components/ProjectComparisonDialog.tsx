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
  const error = oversized ? '指标文件上限为 10 MiB。' : requestError;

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
    <ActionDialog title="对比项目文件" onClose={onClose} actions={(
      <button className="ghost-button" type="button" onClick={onClose}>关闭</button>
    )}>
      <p>已保存的指标 <strong>{projectId}</strong> 对比 <strong>{file.name}</strong></p>
      {error && <p role="alert">{error}</p>}
      {!result && !error && <p role="status">正在对比项目文件…</p>}
      {result && (
        <>
          <p role="status">{result.truncated ? '仅展示前 100 处差异'
            : result.differences.length ? `${result.differences.length} 处差异` : '没有差异'}</p>
          {result.differences.length > 0 && (
            <div className="file-preview-scroll">
              <table className="file-preview-table">
                <thead><tr><th>字段</th><th>变化</th><th>已保存</th><th>文件</th></tr></thead>
                <tbody>{result.differences.map((item, index) => (
                  <tr key={index}>
                    <td>{item.path}</td>
                    <td>{item.change}</td>
                    {item.redacted ? <td colSpan={2}>值已隐藏</td>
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
