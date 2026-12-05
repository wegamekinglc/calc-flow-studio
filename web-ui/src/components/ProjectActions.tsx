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
        New
      </button>
      <button
        className="ghost-button topbar-control load-example-button"
        type="button"
        aria-haspopup="dialog"
        disabled={busy || !examplesReady}
        onClick={openExamples}
      >
        Load example
      </button>
      <dialog ref={examples} className="example-dialog" aria-labelledby={examplesTitle}>
        <h2 id={examplesTitle}>Load example</h2>
        <div className="example-options">
          <button className="ghost-button" type="button" onClick={() => loadExample('batch')}>
            Strategy market value · SQL (batch)
          </button>
          <button className="ghost-button" type="button" onClick={() => loadExample('stream')}>
            Strategy market value · Streaming
          </button>
          <button className="ghost-button" type="button" onClick={() => {
            closeExamples();
            setMarketComparisonOpen(true);
          }}>
            Compare Batch and Stream
          </button>
        </div>
        <button className="text-button" type="button" onClick={closeExamples}>Cancel</button>
      </dialog>
      {marketComparisonOpen && (
        <MarketValueComparisonDialog onClose={() => setMarketComparisonOpen(false)} />
      )}
      <label className="ghost-button file-button topbar-control">
        Import
        <input
          key={importKey}
          aria-label="Import project"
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
          Compare project file
          <input
            aria-label="Compare project file"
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
        Export JSON
      </button>
      <button
        className="ghost-button topbar-control"
        type="button"
        disabled={busy || !persisted}
        onClick={() => onExport('yaml')}
      >
        Export YAML
      </button>
      <button
        className="text-button topbar-control"
        type="button"
        disabled={busy || !persisted}
        onClick={onDelete}
      >
        Delete
      </button>
    </div>
  );
}
