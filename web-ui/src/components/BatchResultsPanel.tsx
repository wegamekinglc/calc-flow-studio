import type { RunResponse, ValidationReport } from '../types';
import { NodeTimings, type NodeNavigation } from './NodeTimings';
import { OutputPreviewCard } from './OutputPreviewCard';

interface BatchResultsPanelProps extends NodeNavigation {
  draft?: boolean;
  outdated?: boolean;
  preview: RunResponse | null;
  validation: ValidationReport | null;
  busy: boolean;
  onCancel: () => void;
}

export function BatchResultsPanel({
  preview, validation, busy, draft = false, outdated = false, onCancel, canLocate, onLocate,
}: BatchResultsPanelProps) {
  const active = preview?.status === 'pending' || preview?.status === 'running';
  return (
    <section className="results panel" aria-label="Batch results">
      <div className="panel-heading results-heading">
        <div><span className="eyebrow">Batch calculation</span><h2>Results preview</h2></div>
        {preview && (draft || outdated) && (
          <span className="preview-origin">
            {outdated ? 'From an earlier draft' : 'Draft preview · ran without saving'}
          </span>
        )}
        {preview && <span className={`status-pill ${preview.status}`} role="status">{preview.status}</span>}
        {active && <button className="text-button" type="button" disabled={busy} onClick={onCancel}>Cancel batch</button>}
      </div>
      {validation && (
        <div className={`validation-banner ${validation.valid ? 'valid' : 'invalid'}`}>
          <strong>{validation.valid ? 'Graph is valid' : 'Graph needs attention'}</strong>
          <span>{validation.valid ? validation.fingerprint : validation.issues.map((issue) => issue.message).join(' · ')}</span>
        </div>
      )}
      {preview?.error && <div className="validation-banner invalid" role="alert">{preview.error}</div>}
      {!preview && <div className="empty-state"><p>Run the batch project to preview its calculated rows.</p></div>}
      {active && <p role="status">Calculating {draft ? 'draft' : 'saved'} inputs…</p>}
      {preview?.status === 'completed' && (
        <div className="output-stack">
          {Object.entries(preview.result.outputs).map(([name, output]) => (
            <OutputPreviewCard key={name} name={name} output={output} mode="Batch" />
          ))}
          {Object.keys(preview.result.outputs).length === 0 && <p>The calculation completed without outputs.</p>}
          <NodeTimings
            key={preview.id}
            result={preview.result}
            canLocate={canLocate}
            onLocate={onLocate}
          />
        </div>
      )}
    </section>
  );
}
