import { useId, useRef, useState } from 'react';

import { MarketValueComparisonDialog } from './MarketValueComparisonDialog';
import { ProjectComparisonDialog } from './ProjectComparisonDialog';

interface ProjectActionsProps {
  persisted: boolean;
  compareProjectId?: string;
  busy: boolean;
  examplesReady: boolean;
  onNew: () => void;
  onLoadExample: (mode: 'batch' | 'stream') => void;
  onDelete: () => void;
  onImport: (file: File) => void;
  onExport: (format: 'json' | 'yaml') => void;
}

export function ProjectActions({
  persisted,
  compareProjectId,
  busy,
  examplesReady,
  onNew,
  onLoadExample,
  onDelete,
  onImport,
  onExport,
}: ProjectActionsProps) {
  const [importKey, setImportKey] = useState(0);
  const [comparison, setComparison] = useState<{ projectId: string; file: File } | null>(null);
  const [marketComparisonOpen, setMarketComparisonOpen] = useState(false);
  const examples = useRef<HTMLDialogElement>(null);
  const examplesTitle = useId();

  const openExamples = () => {
    const dialog = examples.current;
    if (!dialog || dialog.open) return;
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.open = true;
  };

  const closeExamples = () => {
    const dialog = examples.current;
    if (!dialog?.open) return;
    if (typeof dialog.close === 'function') dialog.close();
    else dialog.open = false;
  };

  const loadExample = (mode: 'batch' | 'stream') => {
    closeExamples();
    onLoadExample(mode);
  };

  return (
    <div className="project-actions">
      <button
        className="ghost-button topbar-control"
        type="button"
        disabled={busy}
        onClick={onNew}
      >
        新建指标
      </button>
      <button
        className="ghost-button topbar-control load-example-button"
        type="button"
        aria-haspopup="dialog"
        disabled={busy || !examplesReady}
        onClick={openExamples}
      >
        加载示例
      </button>
      <dialog ref={examples} className="example-dialog" aria-labelledby={examplesTitle}>
        <h2 id={examplesTitle}>加载示例</h2>
        <div className="example-options">
          <button className="ghost-button" type="button" onClick={() => loadExample('batch')}>
            策略市值 · 批处理
          </button>
          <button className="ghost-button" type="button" onClick={() => loadExample('stream')}>
            策略市值 · 流处理
          </button>
          <button className="ghost-button" type="button" onClick={() => {
            closeExamples();
            setMarketComparisonOpen(true);
          }}>
            对比批处理与流处理
          </button>
        </div>
        <button className="text-button" type="button" onClick={closeExamples}>取消</button>
      </dialog>
      {marketComparisonOpen && (
        <MarketValueComparisonDialog onClose={() => setMarketComparisonOpen(false)} />
      )}
      <label className="ghost-button file-button topbar-control">
        导入
        <input
          key={importKey}
          aria-label="导入项目"
          type="file"
          accept=".json,.yaml,.yml,application/json,application/yaml"
          disabled={busy}
          onChange={(event) => {
            const file = event.target.files?.[0];
            if (!file) return;
            onImport(file);
            setImportKey((current) => current + 1);
          }}
        />
      </label>
      {compareProjectId && (
        <label className="ghost-button file-button topbar-control">
          对比项目文件
          <input
            aria-label="对比项目文件"
            type="file"
            accept=".json,.yaml,.yml,application/json,application/yaml"
            disabled={busy}
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file) setComparison({ projectId: compareProjectId, file });
              event.target.value = '';
            }}
          />
        </label>
      )}
      {comparison && comparison.projectId === compareProjectId && (
        <ProjectComparisonDialog
          projectId={comparison.projectId}
          file={comparison.file}
          onClose={() => setComparison(null)}
        />
      )}
      <button
        className="ghost-button topbar-control"
        type="button"
        disabled={busy || !persisted}
        onClick={() => onExport('json')}
      >
        导出 JSON
      </button>
      <button
        className="ghost-button topbar-control"
        type="button"
        disabled={busy || !persisted}
        onClick={() => onExport('yaml')}
      >
        导出 YAML
      </button>
      <button
        className="text-button topbar-control"
        type="button"
        disabled={busy || !persisted}
        onClick={onDelete}
      >
        删除指标
      </button>
    </div>
  );
}
