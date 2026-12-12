import type { JobEvent, StreamAsofJoinMetrics, StreamJoinMetrics } from '../types';

type Join = { kind: 'Join'; metric: StreamJoinMetrics } | { kind: 'ASOF'; metric: StreamAsofJoinMetrics };
export type JoinSample = Join & { timestamp: string };

interface Pair {
  current: JoinSample;
  previous?: JoinSample;
}

export interface JoinHistory {
  jobId: string;
  stale: boolean;
  pairs: ReadonlyMap<string, Pair>;
}

export function addJoinSamples(history: JoinHistory | null, jobId: string, event: JobEvent): JoinHistory {
  const pairs = new Map(history?.jobId === jobId ? history.pairs : undefined);
  const append = (join: Join) => {
    const key = `${join.kind}:${join.metric.node_id}`;
    pairs.set(key, {
      previous: pairs.get(key)?.current,
      current: { ...join, timestamp: event.timestamp },
    });
  };
  event.stream_joins?.forEach((metric) => append({ kind: 'Join', metric }));
  event.stream_asof_joins?.forEach((metric) => append({ kind: 'ASOF', metric }));
  return { jobId, stale: false, pairs };
}
