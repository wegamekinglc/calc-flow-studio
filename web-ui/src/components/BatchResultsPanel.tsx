import {statusName} from '../labs/labels';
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
    <section className="results panel" aria-label="批处理结果">
      <div className="panel-heading results-heading">
        <div><span className="eyebrow">批处理</span><h2>运行预览</h2></div>
        {preview && (draft || outdated) && (
          <span className="preview-origin">
            {outdated ? '来自先前草稿' : '草稿预览 · 未保存'}
          </span>
        )}
        {preview && <span className={`status-pill ${preview.status}`} role="status">{statusName(preview.status)}</span>}
        {active && <button className="text-button" type="button" disabled={busy} onClick={onCancel}>取消预览</button>}
      </div>
      {validation && (
        <div className={`validation-banner ${validation.valid ? 'valid' : 'invalid'}`}>
          <strong>{validation.valid ? '计算图校验通过' : '计算图存在问题'}</strong>
          <span>{validation.valid ? validation.fingerprint : validation.issues.map((issue) => issue.message).join(' · ')}</span>
        </div>
      )}
      {preview?.error && <div className="validation-banner invalid" role="alert">{preview.error}</div>}
      {!preview && <div className="empty-state"><p>运行批处理后可查看计算结果。</p></div>}
      {active && <p role="status">{draft ? '正在计算草稿输入…' : '正在计算已保存的输入…'}</p>}
      {preview?.status === 'completed' && (
        <div className="output-stack">
          {Object.entries(preview.result.outputs).map(([name, output]) => (
            <OutputPreviewCard key={name} name={name} output={output} mode="Batch" />
          ))}
          {Object.keys(preview.result.outputs).length === 0 && <p>计算完成，没有输出。</p>}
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
