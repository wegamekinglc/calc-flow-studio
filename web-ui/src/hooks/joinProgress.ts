import type { JobEvent, StreamAsofJoinMetrics, StreamJoinMetrics } from '../types';

type Join = { kind: 'Join'; metric: StreamJoinMetrics } | { kind: 'ASOF'; metric: StreamAsofJoinMetrics };
export type JoinSample = Join & { timestamp: string; lastGap?: number };

interface Pair {
  current: JoinSample;
  previous?: JoinSample;
}

export type JoinHistory = ReadonlyMap<string, Pair>;

export function addJoinSamples(history: JoinHistory, event: JobEvent, lastGap?: number): JoinHistory {
  if (event.type !== 'progress' || !(event.stream_joins?.length || event.stream_asof_joins?.length)) {
    return history;
  }
  const pairs = new Map(history);
  const append = (join: Join) => {
    const key = `${join.kind}:${join.metric.node_id}`;
    pairs.set(key, {
      previous: pairs.get(key)?.current,
      current: { ...join, timestamp: event.timestamp, lastGap },
    });
  };
  event.stream_joins?.forEach((metric) => append({ kind: 'Join', metric }));
  event.stream_asof_joins?.forEach((metric) => append({ kind: 'ASOF', metric }));
  return pairs;
}
