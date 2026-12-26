import { useEffect, useEffectEvent, useState } from 'react';
import type { Dispatch } from 'react';

import { api, ApiContractError, ApiError, pathId } from '../api/client';
import { decodeJobEvent } from '../api/decoders';
import { addJoinSamples, type JoinHistory } from './joinProgress';
import { isTerminalJobStatus } from '../jobStatusModel';
import type { JobEvent, JobResponse } from '../types';

const eventTypes = ['state', 'progress', 'checkpoint', 'terminal'];

type Summary = Pick<JobEvent, 'sequence' | 'timestamp' | 'type' | 'epoch'> & {
  gap?: { from: number; to: number };
};

export interface JobHistory {
  jobId: string;
  firstSequence?: number;
  events: readonly Summary[];
  polling: boolean;
  joins: JoinHistory;
  lastGap?: number;
}

function emptyHistory(jobId: string): JobHistory {
  return { jobId, events: [], polling: false, joins: new Map() };
}

function readEvent(raw: MessageEvent) {
  const data: unknown = JSON.parse(raw.data);
  try {
    return { event: decodeJobEvent(data, raw.type), complete: true };
  } catch (error) {
    if (!(error instanceof ApiContractError) || !data || typeof data !== 'object' ||
        !('stream_joins' in data || 'stream_asof_joins' in data)) throw error;
    // A bad Join sample still counts as observed if the rest of the event is valid.
    const summary = { ...data, stream_joins: null, stream_asof_joins: null };
    return { event: decodeJobEvent(summary, raw.type), complete: false };
  }
}

function append(history: JobHistory, event: JobEvent): JobHistory {
  const { sequence, timestamp, type, epoch } = event;
  const previous = history.events.at(-1)?.sequence;
  const gap = previous !== undefined && sequence > previous + 1
    ? { from: previous + 1, to: sequence - 1 } : undefined;
  // A Join can go unsampled for longer than the visible event window.
  const lastGap = gap ? sequence : history.lastGap;
  return {
    jobId: history.jobId,
    firstSequence: history.firstSequence ?? sequence,
    events: [...history.events.slice(-99), { sequence, timestamp, type, epoch, gap }],
    polling: false,
    lastGap,
    joins: addJoinSamples(history.joins, event, lastGap),
  };
}

export function useJobEvents(
  jobId: string | null,
  onUpdate: Dispatch<JobResponse>,
  onEvent: Dispatch<JobEvent>,
  onError: Dispatch<Error>,
  active = true,
): JobHistory | null {
  const [history, setHistory] = useState<JobHistory | null>(null);
  // A terminal job keeps its history. Leaving the job discards it, even if reopened later.
  if (history && history.jobId !== jobId) setHistory(null);
  const lastObserved = useEffectEvent(() => history?.events.at(-1)?.sequence ?? -1);
  const update = useEffectEvent(onUpdate);
  const received = useEffectEvent(onEvent);
  const fail = useEffectEvent(onError);

  useEffect(() => {
    if (!jobId || !active) return;

    let lastSequence = lastObserved();

    const controller = new AbortController();
    const isLive = (): boolean => !controller.signal.aborted;
    let closed = false;
    let consecutiveErrors = 0;
    let refreshing = false;
    let refreshPending = false;
    let terminalSeen = false;
    let pollTimer: number | undefined;
    let encodedJobId: string;
    try {
      encodedJobId = pathId(jobId);
    } catch (error) {
      if (error instanceof ApiContractError) fail(error);
      return;
    }
    const source = new EventSource(`/api/v3/jobs/${encodedJobId}/events`);

    const closeSource = () => {
      if (closed) return;
      closed = true;
      source.close();
    };

    const stop = () => {
      controller.abort();
      closeSource();
      if (pollTimer !== undefined) {
        window.clearTimeout(pollTimer);
        pollTimer = undefined;
      }
    };

    const refresh = async (): Promise<void> => {
      if (!isLive()) return;
      refreshing = true;
      try {
        const current = await api.job(jobId, controller.signal);
        if (!isLive()) return;
        const terminal = isTerminalJobStatus(current.status);
        // Keep receiving progress until the terminal SSE event arrives.
        if (!terminal || terminalSeen || closed) {
          update(current);
          if (terminal) stop();
        }
      } catch (error) {
        if (!isLive()) return;
        if (
          error instanceof ApiContractError
          || (error instanceof ApiError && error.status === 404)
        ) {
          stop();
          fail(error);
        }
        // A later event or polling attempt can recover a transient request failure.
      } finally {
        refreshing = false;
      }

      if (!isLive()) return;
      if (refreshPending) {
        refreshPending = false;
        void refresh();
      } else if (closed || terminalSeen) {
        pollTimer = window.setTimeout(() => {
          pollTimer = undefined;
          void refresh();
        }, 500);
      }
    };

    const queueRefresh = () => {
      if (refreshing) refreshPending = true;
      else if (pollTimer === undefined) void refresh();
    };

    const refreshFromEvent = (raw: Event) => {
      if (!isLive() || closed) return;
      if (raw instanceof MessageEvent) {
        try {
          const { event, complete } = readEvent(raw);
          if (event.sequence > lastSequence) {
            lastSequence = event.sequence;
            setHistory((current) => append(current ?? emptyHistory(jobId), event));
            if (complete) received(event);
          }
        } catch {
          // Refresh authoritative status even when the event itself is malformed.
        }
      }
      terminalSeen ||= raw.type === 'terminal';
      queueRefresh();
    };
    const handleOpen = () => {
      consecutiveErrors = 0;
    };
    const handleError = () => {
      if (!isLive() || closed) return;
      consecutiveErrors += 1;
      if (source.readyState !== EventSource.CLOSED && consecutiveErrors < 2) return;
      closeSource();
      if (!terminalSeen) {
        setHistory((current) => ({ ...(current ?? emptyHistory(jobId)), polling: true }));
      }
      queueRefresh();
    };
    eventTypes.forEach((type) => source.addEventListener(type, refreshFromEvent));
    source.addEventListener('open', handleOpen);
    source.addEventListener('error', handleError);

    return () => {
      stop();
      eventTypes.forEach((type) => source.removeEventListener(type, refreshFromEvent));
      source.removeEventListener('open', handleOpen);
      source.removeEventListener('error', handleError);
    };
  }, [active, jobId]);
  return history;
}
