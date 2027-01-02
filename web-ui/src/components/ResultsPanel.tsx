import {statusName} from '../labs/labels';
import type { JobEvent, JobResponse, ValidationReport } from '../types';
import { isJobActive } from '../jobStatusModel';
import type { JobHistory } from '../hooks/useJobEvents';
import { CheckpointUsage } from './CheckpointUsage';
import { EventTimeline } from './EventTimeline';
import { JoinProgress } from './JoinProgress';
import { StreamResults } from './StreamResults';

interface ResultsPanelProps {
  validation: ValidationReport | null;
  job: JobResponse | null;
  progress: JobEvent | null;
  history?: JobHistory | null;
  busy: boolean;
  cancelling?: boolean;
  onCheckpoint: () => void;
  onShutdown: () => void;
  onCancel: () => void;
}

const number = (value: number | undefined): string =>
  (value ?? 0).toLocaleString();

export function ResultsPanel({
  validation,
  job,
  progress,
  history,
  busy,
  cancelling = false,
  onCheckpoint,
  onShutdown,
  onCancel,
}: ResultsPanelProps) {
  const active = job !== null && isJobActive(job.status);

  return (
    <section className="results panel job-observatory">
      <div className="panel-heading results-heading">
        <div>
          <span className="eyebrow">流处理</span>
          <h2>任务监控</h2>
        </div>
        {job && <span className={`status-pill ${job.status}`}>{statusName(job.status)}</span>}
        <div className="job-actions">
          <button
            className="ghost-button"
            type="button"
            disabled={busy || !active || cancelling}
            onClick={onCheckpoint}
          >
            创建检查点
          </button>
          <button
            className="ghost-button"
            type="button"
            disabled={busy || !active || cancelling}
            onClick={onShutdown}
          >
            平稳停止
          </button>
          <button
            className="text-button"
            type="button"
            disabled={!active || cancelling}
            onClick={onCancel}
          >
            {cancelling ? '取消中…' : '取消'}
          </button>
        </div>
      </div>

      {validation && (
        <div className={`validation-banner ${validation.valid ? 'valid' : 'invalid'}`}>
          <strong>{validation.valid ? '计算图校验通过' : '计算图存在问题'}</strong>
          <span>
            {validation.valid
              ? validation.fingerprint
                ? `指纹 ${validation.fingerprint}`
                : '未发现问题'
              : validation.issues.map((issue) => issue.message).join(' · ')}
          </span>
        </div>
      )}

      {job?.status === 'failed' && (
        <div className="validation-banner invalid">
          <strong>{job.error_code}</strong>
          <span>{job.error}</span>
        </div>
      )}

      {!job && (
        <div className="empty-state">
          <div className="empty-orbit" />
          <p>启动流处理任务后可在这里查看运行状态。</p>
        </div>
      )}

      {job && (
        <section className="job-metrics" aria-label="流处理任务指标">
          <article className="metric-card">
            <span className="eyebrow">任务状态</span>
            <strong>{statusName(active ? progress?.state ?? job.status : job.status)}</strong>
            <small>{job.id}</small>
          </article>
          <article className="metric-card">
            <span className="eyebrow">批次</span>
            <strong>{progress?.epoch ?? '—'}</strong>
            <small>最近的检查点</small>
          </article>
          <article className="metric-card">
            <span className="eyebrow">水位线</span>
            <strong>{progress?.watermark ? new Date(progress.watermark).toLocaleString() : '—'}</strong>
            <small>聚合事件时间</small>
          </article>
          <article className="metric-card">
            <span className="eyebrow">吞吐量</span>
            <strong>{number(progress?.throughput_rows)} 行</strong>
            <small>累计输入行数</small>
          </article>
          <article className="metric-card">
            <span className="eyebrow">队列</span>
            <strong>{number(progress?.queue_envelopes)} 个消息包</strong>
            <small>{number(progress?.queue_rows)} 行 · {number(progress?.queue_bytes)} 字节</small>
          </article>
          <article className="metric-card">
            <span className="eyebrow">背压</span>
            <strong>{number(progress?.backpressure_events)}</strong>
            <small>次发送阻塞</small>
          </article>
          <article className="metric-card">
            <span className="eyebrow">迟到行数</span>
            <strong>{number(progress?.late_rows)}</strong>
            <small>因事件时间被拒绝</small>
          </article>
        </section>
      )}
      {job && active && <CheckpointUsage key={`usage-${job.id}`} jobId={job.id} />}
      {history && history.jobId === job?.id && (
        <>
          <EventTimeline key={history.jobId} history={history} active={active} />
          {history.joins.size > 0 && <JoinProgress history={history.joins} stale={history.polling} />}
        </>
      )}
      {job && <StreamResults key={job.id} jobId={job.id} active={active} />}
    </section>
  );
}
