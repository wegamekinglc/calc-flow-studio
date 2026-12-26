import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api/client';
import { OutputPreviewCard } from '../components/OutputPreviewCard';
import { useBatchPreview } from '../hooks/useBatchPreview';
import type { ProjectDocument, RunResponse } from '../types';
import { projectName, statusName } from './labels';
import { problem, type Draft, type Header, type Sample, type Source } from './model';
import { checkTrial, parseTrialProject, trialProject, type Consumer } from './trialModel';

interface Candidate {
  draft: Draft;
  sample: Sample;
  catalog: Header[];
}

const identity = (c: Consumer) => JSON.stringify([c.id, c.port, c.label, c.signature]);

export function SourceTrial({ downstream, ...candidate }: Candidate & { downstream: Consumer[] }) {
  const [selection, select] = useState('');
  const target = downstream.find((c) => identity(c) === selection);
  return (
    <section className="source-trial card" aria-label="下游试算">
      <h3>下游试算</h3>
      <p className="muted sm">
        {downstream.length
          ? '仅替换已保存指标副本中的所选输入。使用整表数据，占用一次批处理预览，不发布或保存。'
          : '没有可唯一匹配原版本的已保存指标。'}
      </p>
      <label className="field">
        试算指标与端口
        <select value={selection} disabled={!downstream.length} onChange={(e) => select(e.target.value)}>
          <option value="">选择下游指标与输入端口</option>
          {downstream.map((c) => (
            <option key={identity(c)} value={identity(c)}>{projectName(c.name)} · {c.port} · {c.id}</option>
          ))}
        </select>
      </label>
      {target && <TrialPreview key={selection} target={target} {...candidate} />}
    </section>
  );
}

const ongoing = (run: RunResponse) => run.status === 'running' || run.status === 'pending';

function TrialPreview({ draft, sample, catalog, target }: Candidate & { target: Consumer }) {
  const [parent, setParent] = useState<Source>();
  const [run, setRun] = useState<RunResponse>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);
  const pending = useRef<RunResponse | null>(null);

  useEffect(() => {
    const ctrl = new AbortController();
    request.current = ctrl;
    void Promise.all([api.source(draft.key, draft.parent, ctrl.signal), api.projectText(target.id, ctrl.signal)])
      .then(([source, text]) => {
        if (ctrl.signal.aborted) return;
        checkTrial(parseTrialProject(text), source, catalog, target, draft, sample);
        setParent(source);
      })
      .catch((e) => {
        if (!ctrl.signal.aborted) setError(problem(e));
      });
    return () => {
      ctrl.abort();
      // The dialog is gone. The server can already have released this preview.
      if (pending.current) void api.cancelPreview(pending.current.id).catch(() => undefined);
      pending.current = null;
    };
  }, [catalog, draft, sample, target]);

  const update = useCallback((next: RunResponse) => {
    const current = pending.current;
    if (!current) return;
    if (current.id !== next.id || current.project_id !== next.project_id) {
      setError('试算结果与请求不匹配。');
      return;
    }
    if (!ongoing(next)) pending.current = null;
    setRun(next);
  }, []);
  const fail = useCallback((e: unknown) => {
    if (e instanceof ApiError && e.status === 404) {
      pending.current = null;
      setRun(undefined);
      setError('试算记录已失效，请重新试算。');
    } else {
      setError(problem(e));
    }
  }, []);
  const active = run && ongoing(run);
  useBatchPreview(active && !busy && !error ? run.id : null, update, fail);

  const start = async () => {
    const signal = request.current?.signal;
    if (!signal || !parent) return;
    const isLive = () => !signal.aborted;
    setError('');
    setRun(undefined);
    setBusy(true);
    let trial: ProjectDocument | undefined;
    try {
      // A different tab may have published a version or rebound the input since selection.
      const [text, headers] = await Promise.all([api.projectText(target.id, signal), api.sources(signal)]);
      if (!isLive()) return;
      trial = trialProject(parseTrialProject(text), parent, headers, target, draft, sample);
      // Keep the POST response so a late submission can still be cancelled after closing.
      const next = await api.startPreview(trial.id, trial);
      if (next.project_id !== trial.id) throw new Error('试算响应与临时指标不匹配。');
      if (!isLive()) {
        if (ongoing(next)) await api.cancelPreview(next.id);
        return;
      }
      pending.current = ongoing(next) ? next : null;
      setRun(next);
    } catch (e) {
      if (isLive()) {
        if (!trial) setParent(undefined);
        setError(problem(e));
      }
    } finally {
      if (isLive()) setBusy(false);
    }
  };

  const cancel = async () => {
    if (!run) return;
    const signal = request.current?.signal;
    setBusy(true);
    setError('');
    pending.current = null;
    try {
      const next = await api.cancelPreview(run.id);
      if (signal?.aborted) return;
      if (next.id !== run.id || next.project_id !== run.project_id) throw new Error('取消响应与试算不匹配。');
      if (ongoing(next)) pending.current = next;
      setRun(next);
    } catch (e) {
      if (!signal?.aborted) {
        pending.current = run;
        fail(e);
      }
    } finally {
      if (!signal?.aborted) setBusy(false);
    }
  };

  return (
    <>
      <div className="lab-bar">
        {active ? (
          <>
            {error && <button className="btn" onClick={() => setError('')}>重新查询</button>}
            <button className="btn" disabled={busy} onClick={() => void cancel()}>取消试算</button>
          </>
        ) : (
          <button className="btn" disabled={busy || !parent} onClick={() => void start()}>确认试算</button>
        )}
        <span role="status">
          {busy ? (active ? '正在取消…' : '正在提交…')
            : active && error ? '状态未知'
            : run ? statusName(run.status)
            : !parent && !error && '正在核对输入…'}
        </span>
      </div>
      {(error || run?.error) && <div className="lab-error" role="alert">{error || run?.error}</div>}
      {run?.status === 'completed' && (
        <div className="output-stack">
          {Object.entries(run.result.outputs).map(([name, output]) => (
            <OutputPreviewCard key={name} name={name} output={output} mode="Batch" />
          ))}
          {!Object.keys(run.result.outputs).length && <p>试算完成，没有输出。</p>}
        </div>
      )}
    </>
  );
}
