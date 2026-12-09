import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ApiContractError, ApiError } from '../api/client';
import type { JobResponse, StreamAsofJoinMetrics, StreamJoinMetrics } from '../types';
import { useJobEvents } from './useJobEvents';
import { at } from '../types';

const eventTypes = ['state', 'progress', 'checkpoint', 'terminal'];

class FakeEventSource {
  static readonly CLOSED = 2;
  static instances: FakeEventSource[] = [];

  readyState = 0;
  readonly close = vi.fn();
  readonly removeEventListener = vi.fn((type: string, listener: EventListener) => {
    this.listeners.get(type)?.delete(listener);
  });
  readonly url: string;
  private readonly listeners = new Map<string, Set<EventListener>>();

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: EventListener) {
    const listeners = this.listeners.get(type) ?? new Set();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  emit(type: string, data = '') {
    const event = data
      ? new MessageEvent(type, { data })
      : new Event(type);
    this.listeners.get(type)?.forEach((listener) => {
      listener(event);
    });
  }
}

const job = (status: JobResponse['status']): JobResponse => ({
  id: 'job-1',
  project_id: 'project-1',
  status,
  created_at: '2026-01-01T00:00:00Z',
  started_at: status === 'pending' ? null : '2026-01-01T00:00:01Z',
  finished_at: status === 'completed' || status === 'failed' || status === 'cancelled'
    ? '2026-01-01T00:00:02Z'
    : null,
  error_code: status === 'failed' ? 'worker_failed' : null,
  reason_code: null,
  error: status === 'failed' ? 'worker exited' : null,
} as JobResponse);

afterEach(() => {
  FakeEventSource.instances = [];
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('useJobEvents', () => {
  it('rejects a job ID that cannot match the backend event route', () => {
    vi.stubGlobal('EventSource', FakeEventSource);
    const onError = vi.fn();

    renderHook(() => {
      useJobEvents('a/b?c#d', vi.fn(), vi.fn(), onError);
    });

    expect(FakeEventSource.instances).toEqual([]);
    expect(onError).toHaveBeenCalledWith(expect.any(ApiContractError));
  });

  it('preserves full Join and ASOF progress strings and refreshes authoritative job state', async () => {
    const onUpdate = vi.fn();
    const onEvent = vi.fn();
    const onError = vi.fn();
    vi.stubGlobal('EventSource', FakeEventSource);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      new Response(JSON.stringify(job('running'))),
    ));

    renderHook(() => {
      useJobEvents('job-1', onUpdate, onEvent, onError);
    });
    const source = at(FakeEventSource.instances);
    const asof: StreamAsofJoinMetrics = {
      node_id: 'asof',
      left: {
        accepted_rows: '18446744073709551615', late_rows: '0', duplicate_rows: '0',
        watermark_micros: '-9223372036854775808', idle: false, ended: false,
      },
      right: {
        accepted_rows: '1', late_rows: '0', duplicate_rows: '0',
        watermark_micros: '9223372036854775807', idle: true, ended: false,
      },
      pending_left_rows: '0', retained_right_rows: '1', identity_only_rows: '0',
      state_rows: '1', state_bytes: '9007199254740991',
      emitted_left_rows: '18446744073709551615', matched_rows: '18446744073709551615',
      unmatched_rows: '0', evicted_right_rows: '0', state_limit_failures: '0',
      workspace_limit_failures: '0', output_limit_failures: '0',
      output_watermark_micros: null,
    };
    const side = {
      retained_rows: 0, retained_bytes: 0, evicted_rows: 0, late_rows: 0,
      late_affected_batches: 0, max_lateness_micros: null,
      null_event_time_rows: 0, null_key_rows: 0,
      watermark_micros: '-9223372036854775808', idle: false, ended: false,
    };
    const join: StreamJoinMetrics = {
      node_id: 'join', left: side,
      right: { ...side, watermark_micros: null, idle: true },
      emitted_match_rows: 1, state_limit_failures: 0, match_limit_failures: 0,
    };
    const progress = {
      sequence: 2,
      timestamp: '2026-01-01T00:00:02Z',
      type: 'progress',
      message: 'running',
      epoch: 7,
      throughput_rows: 42,
      stream_asof_joins: [asof],
      stream_joins: [join],
    };
    act(() => {
      source.emit('progress', JSON.stringify(progress));
    });

    await waitFor(() => expect(onUpdate).toHaveBeenCalledWith(job('running')));
    expect(onEvent).toHaveBeenCalledWith(progress);
    expect(onError).not.toHaveBeenCalled();
    expect(source.url).toBe('/api/v3/jobs/job-1/events');
  });

  it('receives the final progress before closing on a terminal job', async () => {
    const onUpdate = vi.fn();
    const onEvent = vi.fn();
    vi.stubGlobal('EventSource', FakeEventSource);
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () =>
      new Response(JSON.stringify(job('completed'))),
    ));

    renderHook(() => {
      useJobEvents('job-1', onUpdate, onEvent, vi.fn());
    });
    const source = at(FakeEventSource.instances);
    await act(async () => {
      source.emit('progress', JSON.stringify({ type: 'progress', throughput_rows: 0 }));
    });
    expect(onUpdate).not.toHaveBeenCalled();
    expect(source.close).not.toHaveBeenCalled();

    const finalProgress = { type: 'progress', throughput_rows: 8 };
    act(() => {
      source.emit('progress', JSON.stringify(finalProgress));
      source.emit('terminal');
    });

    await waitFor(() => expect(onUpdate).toHaveBeenCalledWith(job('completed')));
    expect(onEvent).toHaveBeenLastCalledWith(finalProgress);
    expect(source.close).toHaveBeenCalledOnce();
  });

  it('surfaces contract failures and stops tracking stale state', async () => {
    const onUpdate = vi.fn();
    const onError = vi.fn();
    vi.stubGlobal('EventSource', FakeEventSource);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ...job('running'), status: 'timed_out' })),
    ));

    renderHook(() => {
      useJobEvents('job-1', onUpdate, vi.fn(), onError);
    });
    const source = at(FakeEventSource.instances);
    act(() => {
      source.emit('state');
    });

    await waitFor(() => expect(onError).toHaveBeenCalledOnce());
    expect(at(onError.mock.calls)[0]).toBeInstanceOf(ApiContractError);
    expect(onUpdate).not.toHaveBeenCalled();
    expect(source.close).toHaveBeenCalledOnce();
  });

  it('coalesces a burst of events and refreshes again for the terminal event', async () => {
    const requests: ((response: Response) => void)[] = [];
    const fetchMock = vi.fn().mockImplementation(
      () => new Promise<Response>((resolve) => {
        requests.push(resolve);
      }),
    );
    const onUpdate = vi.fn();
    vi.stubGlobal('EventSource', FakeEventSource);
    vi.stubGlobal('fetch', fetchMock);

    renderHook(() => {
      useJobEvents('job-1', onUpdate, vi.fn(), vi.fn());
    });
    const source = at(FakeEventSource.instances);
    act(() => {
      source.emit('progress');
      source.emit('progress');
      source.emit('checkpoint');
      source.emit('terminal');
    });
    expect(requests).toHaveLength(1);

    await act(async () => {
      at(requests)(new Response(JSON.stringify(job('running'))));
    });
    await waitFor(() => expect(requests).toHaveLength(2));
    await act(async () => {
      at(requests, 1)(new Response(JSON.stringify(job('completed'))));
    });

    expect(onUpdate.mock.calls.map(([current]) => current.status)).toEqual(['running', 'completed']);
    expect(source.close).toHaveBeenCalledOnce();
  });

  it('aborts in-flight refreshes on job replacement and unmount', async () => {
    const requests: { signal: AbortSignal; resolve: (response: Response) => void }[] = [];
    vi.stubGlobal('EventSource', FakeEventSource);
    vi.stubGlobal('fetch', vi.fn((_input: RequestInfo | URL, init: RequestInit) =>
      new Promise<Response>((resolve) => {
        if (!init.signal) throw new Error('Job refresh requires an abort signal');
        requests.push({ signal: init.signal, resolve });
      }),
    ));
    const onUpdate = vi.fn();
    const onEvent = vi.fn();
    const onError = vi.fn();
    const { rerender, unmount } = renderHook(({ id }) => {
      useJobEvents(id, onUpdate, onEvent, onError);
    }, { initialProps: { id: 'job-1' } });

    act(() => at(FakeEventSource.instances).emit('progress'));
    rerender({ id: 'job-2' });
    expect(at(requests).signal.aborted).toBe(true);
    act(() => at(FakeEventSource.instances, 1).emit('progress'));
    unmount();
    expect(at(requests, 1).signal.aborted).toBe(true);
    await act(async () => {
      for (const { resolve } of requests) resolve(new Response(JSON.stringify(job('running'))));
    });
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it('refreshes immediately when the first stream error leaves the source closed', async () => {
    const onUpdate = vi.fn();
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(job('running'))),
    );
    vi.stubGlobal('EventSource', FakeEventSource);
    vi.stubGlobal('fetch', fetchMock);

    renderHook(() => {
      useJobEvents('job-1', onUpdate, vi.fn(), vi.fn());
    });
    const source = at(FakeEventSource.instances);
    source.readyState = FakeEventSource.CLOSED;
    act(() => {
      source.emit('error');
    });

    await waitFor(() => expect(onUpdate).toHaveBeenCalledWith(job('running')));
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(source.close).toHaveBeenCalledOnce();
  });

  it('stops observing a job whose status request reports 404', async () => {
    vi.useFakeTimers();
    const onUpdate = vi.fn();
    const onError = vi.fn();
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ detail: 'Job not found' }), { status: 404 }),
    );
    vi.stubGlobal('EventSource', FakeEventSource);
    vi.stubGlobal('fetch', fetchMock);

    renderHook(() => {
      useJobEvents('job-1', onUpdate, vi.fn(), onError);
    });
    const source = at(FakeEventSource.instances);
    source.readyState = FakeEventSource.CLOSED;
    await act(async () => {
      source.emit('error');
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(onError).toHaveBeenCalledOnce();
    const error = at(onError.mock.calls)[0] as ApiError;
    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(404);
    expect(onUpdate).not.toHaveBeenCalled();
    expect(source.close).toHaveBeenCalledOnce();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('falls back to polling after two consecutive stream errors', async () => {
    const onUpdate = vi.fn();
    vi.stubGlobal('EventSource', FakeEventSource);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      new Response(JSON.stringify(job('completed'))),
    ));

    renderHook(() => {
      useJobEvents('job-1', onUpdate, vi.fn(), vi.fn());
    });
    const source = at(FakeEventSource.instances);
    act(() => {
      source.emit('error');
      source.emit('error');
    });

    await waitFor(() => expect(onUpdate).toHaveBeenCalledWith(job('completed')));
    expect(source.close).toHaveBeenCalledOnce();
  });

  it('removes every stream listener when the owner unmounts', () => {
    vi.stubGlobal('EventSource', FakeEventSource);
    const { unmount } = renderHook(
      () => {
        useJobEvents('job-1', vi.fn(), vi.fn(), vi.fn());
      },
    );
    const source = at(FakeEventSource.instances);

    unmount();

    expect(source.removeEventListener).toHaveBeenCalledTimes(eventTypes.length + 2);
    expect(source.removeEventListener).toHaveBeenCalledWith('open', expect.any(Function));
    expect(source.removeEventListener).toHaveBeenCalledWith('error', expect.any(Function));
  });
});
