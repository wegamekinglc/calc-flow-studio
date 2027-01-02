import { useEffect, useState } from 'react';
import { api } from '../api/client';
import type { components } from '../api/schema';

const refreshMs = 5_000;
const staleMs = 3 * refreshMs;

export function CheckpointUsage({ jobId }: { jobId: string }) {
  const [sample, setSample] = useState<components['schemas']['CheckpointUsage']>();
  const [stale, setStale] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let poll: number | undefined;
    let expire: number | undefined;
    async function refresh() {
      try {
        const next = await api.checkpointUsage(jobId, signal);
        if (signal.aborted) return;
        setSample(next);
        setFailed(false);
        window.clearTimeout(expire);
        const remaining = next.sampled_at ? Date.parse(next.sampled_at) + staleMs - Date.now() : null;
        setStale(remaining !== null && remaining <= 0);
        if (remaining !== null && remaining > 0) {
          expire = window.setTimeout(() => setStale(true), remaining);
        }
      } catch {
        if (signal.aborted) return;
        setFailed(true);
      }
      poll = window.setTimeout(() => void refresh(), refreshMs);
    }
    void refresh();
    return () => {
      controller.abort();
      window.clearTimeout(poll);
      window.clearTimeout(expire);
    };
  }, [jobId]);

  const used = sample?.used_bytes == null ? null : BigInt(sample.used_bytes);
  const limit = sample && BigInt(sample.limit_bytes);
  const tenths = used !== null && limit ? used * 1000n / limit : null;
  const warning = tenths !== null && tenths >= 800n;
  return (
    <section className="metric-card checkpoint-usage" aria-label="检查点工作目录总量">
      <h3>检查点工作目录总量</h3>
      {tenths !== null && used !== null && limit ? (
        <div>
          <strong>{String(tenths / 10n)}.{String(tenths % 10n)}%</strong>
          {' · '}{used.toLocaleString()} / {limit.toLocaleString()} 字节（含历史文件）
        </div>
      ) : (
        <span>{failed || sample?.status === 'unavailable' ? '目录用量不可用' : '等待目录采样…'}</span>
      )}
      {sample?.sampled_at && <small>采样于 {new Date(sample.sampled_at).toLocaleString()}</small>}
      {(stale || (failed && sample)) && <span className="error">用量样本已过期</span>}
      {warning && (
        <strong className="error" role="alert">
          {stale || failed ? '上次采样' : '目录用量'}已达上限的 80% 或以上，超过上限将终止任务。
        </strong>
      )}
    </section>
  );
}
