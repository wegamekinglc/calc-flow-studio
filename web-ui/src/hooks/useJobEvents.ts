import { useEffect, useState } from 'react';
import type { Dispatch } from 'react';

import { api, ApiContractError, ApiError, pathId } from '../api/client';
import { decodeJobEvent } from '../api/decoders';
import { addJoinSamples, type JoinHistory } from './joinProgress';
import { isTerminalJobStatus } from '../jobStatusModel';
import type { JobEvent, JobResponse } from '../types';

const eventTypes = ['state', 'progress', 'checkpoint', 'terminal'];

export function useJobEvents(
  jobId: string | null,
  onUpdate: Dispatch<JobResponse>,
  onEvent: Dispatch<JobEvent>,
  onError: Dispatch<Error>,
  active = true,
): JoinHistory | null {
  const [joins, setJoins] = useState<JoinHistory | null>(null);
  // A terminal job keeps its history. Leaving the job discards it, even if reopened later.
  if (joins && joins.jobId !== jobId) setJoins(null);

  useEffect(() => {
    if (!jobId || !active) return;

    let lastSequence = -1;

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
      if (error instanceof ApiContractError) onError(error);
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
          onUpdate(current);
          if (terminal) stop();
        }
      } catch (error) {
        if (!isLive()) return;
        if (
          error instanceof ApiContractError
          || (error instanceof ApiError && error.status === 404)
        ) {
          stop();
          onError(error);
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
          const event = decodeJobEvent(JSON.parse(raw.data), raw.type);
          if (event.sequence > lastSequence) {
            lastSequence = event.sequence;
            if (event.type === 'progress' && (event.stream_joins?.length || event.stream_asof_joins?.length)) {
              setJoins((current) => addJoinSamples(current, jobId, event));
            }
            onEvent(event);
          }
        } catch {
          // The status refresh still recovers from a malformed optional summary.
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
        setJoins((current) => current?.jobId === jobId ? { ...current, stale: true } : current);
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
  }, [active, jobId, onError, onEvent, onUpdate]);
  return joins;
}
