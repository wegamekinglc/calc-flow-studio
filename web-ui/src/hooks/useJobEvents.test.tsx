import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ApiContractError, ApiError } from '../api/client';
import type { JobResponse, StreamAsofJoinMetrics, StreamJoinMetrics } from '../types';
import { ResultsPanel } from '../components/ResultsPanel';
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

function joinFixture() {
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
  return { progress, join, asof };
}

afterEach(() => {
  FakeEventSource.instances = [];
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('useJobEvents', () => {
  it('detects gaps across all events before filtering and retains only the last 100 summaries', async () => {
    vi.stubGlobal('EventSource', FakeEventSource);
    vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(JSON.stringify(
      url.endsWith('/outputs') ? { outputs: {} } : job('running'),
    ))));
    const onUpdate = vi.fn();
    const onEvent = vi.fn();
    const onError = vi.fn();
    const { result } = renderHook(() => useJobEvents('job-1', onUpdate, onEvent, onError));
    const source = at(FakeEventSource.instances);
    const { progress } = joinFixture();
    const emit = (sequence: number, type = 'state') => source.emit(type, JSON.stringify({
      ...(type === 'progress' ? progress : {}),
      type, sequence, timestamp: progress.timestamp, message: 'private payload',
      ...(type === 'checkpoint' ? { epoch: 0 } : {}),
    }));
    await act(async () => {
      emit(0);
      emit(1, 'progress');
      emit(4, 'checkpoint');
      emit(4, 'checkpoint');
      emit(5);
    });
    expect(onEvent).toHaveBeenCalledTimes(4);
    const panel = () => (
      <ResultsPanel job={job('running')} validation={null} progress={null} history={result.current}
        busy={false} onCheckpoint={vi.fn()} onShutdown={vi.fn()} onCancel={vi.fn()} />
    );
    const view = render(panel());
    const timeline = within(screen.getByRole('region', { name: '事件时间线' }));
    expect(timeline.getByText(/从序号 0 开始观察/)).toBeVisible();
    expect(timeline.getByText('未观察到序号 2–3')).toBeVisible();
    expect(timeline.getAllByRole('row')).toHaveLength(5);
    expect(timeline.getByRole('row', { name: /4 .*检查点 0/ })).toBeVisible();
    fireEvent.change(timeline.getByLabelText('事件类型'), { target: { value: 'state' } });
    expect(timeline.getAllByRole('row')).toHaveLength(3);
    expect(timeline.getAllByText(/未观察到序号/)).toHaveLength(1);
    expect(timeline.getByText('未观察到序号 2–3')).toBeVisible();
    expect(JSON.stringify(result.current?.events)).not.toMatch(/private payload|stream_joins|throughput_rows/);
    await act(async () => {
      for (let i = 6; i <= 105; i++) emit(i);
      emit(106, 'progress');
    });
    view.rerender(panel());
    expect(result.current?.events).toHaveLength(100);
    expect(result.current?.events[0]?.sequence).toBe(7);
    expect(timeline.getByText(/从序号 0 开始观察/)).toBeVisible();
    expect(timeline.queryByText(/未观察到序号/)).toBeNull();
    const join = within(screen.getByRole('article', { name: 'Join · join' }));
    expect(join.getByText(/两次采样间存在事件断档/)).toBeVisible();
    await act(async () => { emit(107, 'progress'); });
    view.rerender(panel());
    expect(join.queryByText(/两次采样间存在事件断档/)).toBeNull();
    expect(within(screen.getByRole('article', { name: 'ASOF · asof' })).queryByText(/事件断档/)).toBeNull();
    expect(FakeEventSource.instances).toHaveLength(1);
  });

  it('counts received events with invalid Join metrics on both sides of a real gap', async () => {
    vi.stubGlobal('EventSource', FakeEventSource);
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(job('running'))));
    const onEvent = vi.fn();
    const { result } = renderHook(() => useJobEvents('job-1', vi.fn(), onEvent, vi.fn()));
    const source = at(FakeEventSource.instances);
    const { progress } = joinFixture();
    const emit = (data: unknown) => source.emit('progress', JSON.stringify(data));
    const first = { ...progress, sequence: 10, stream_joins: 'invalid' };
    const afterGap = { ...progress, sequence: 13, stream_asof_joins: [{}] };
    const valid = { ...progress, sequence: 14 };
    await act(async () => {
      emit(first);
      emit(afterGap);
      emit(afterGap);
      emit({ ...first, sequence: 90, timestamp: 'invalid' });
      emit(valid);
    });
    expect(result.current?.firstSequence).toBe(10);
    expect(result.current?.events.map((event) => event.sequence)).toEqual([10, 13, 14]);
    expect(result.current?.events.flatMap(({ gap }) => gap ?? [])).toEqual([{ from: 11, to: 12 }]);
    expect(onEvent).toHaveBeenCalledExactlyOnceWith(valid);
    expect(result.current?.joins.get('Join:join')?.previous).toBeUndefined();
    expect(result.current?.joins.get('ASOF:asof')?.previous).toBeUndefined();
  });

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
    const { progress } = joinFixture();
    act(() => {
      source.emit('progress', JSON.stringify(progress));
    });

    await waitFor(() => expect(onUpdate).toHaveBeenCalledWith(job('running')));
    expect(onEvent).toHaveBeenCalledWith(progress);
    expect(onError).not.toHaveBeenCalled();
    expect(source.url).toBe('/api/v3/jobs/job-1/events');
  });

  it('compares ordered Join samples exactly and marks polling stale until a job switch', async () => {
    vi.stubGlobal('EventSource', FakeEventSource);
    vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(JSON.stringify(
      url.endsWith('/outputs') ? { outputs: {} } : job('running'),
    ))));
    const { progress, join, asof } = joinFixture();
    const onUpdate = vi.fn();
    const onEvent = vi.fn();
    const onError = vi.fn();
    const { result, rerender } = renderHook(({ id, active }) =>
      useJobEvents(id, onUpdate, onEvent, onError, active),
    { initialProps: { id: 'job-1', active: true } });
    const source = at(FakeEventSource.instances);
    const emit = (data: unknown) => source.emit('progress', JSON.stringify(data));
    const first = { ...progress, stream_asof_joins: [{ ...asof, node_id: join.node_id }] };
    await act(async () => { emit(first); });
    const panel = () => (
      <ResultsPanel job={job('running')} validation={null} progress={null} history={result.current}
        busy={false} onCheckpoint={vi.fn()} onShutdown={vi.fn()} onCancel={vi.fn()} />
    );
    const view = render(panel());
    expect(screen.getAllByText('暂无对比').length).toBeGreaterThan(0);
    const second = {
      ...first, sequence: 5, timestamp: '2026-01-01T00:00:05Z',
      stream_joins: [{ ...join, left: {
        ...join.left, retained_rows: Number.MAX_SAFE_INTEGER + 1, watermark_micros: '9223372036854775807',
      } }],
      stream_asof_joins: [{ ...asof, node_id: join.node_id, pending_left_rows: '18446744073709551615' }],
    };
    await act(async () => {
      emit(second);
      emit({ ...first, sequence: 5 });
      emit({ ...first, sequence: 3 });
      emit({ ...first, sequence: 6, stream_asof_joins: [{ ...asof, pending_left_rows: '18446744073709551616' }] });
      emit({ ...first, sequence: 7, stream_joins: [{ ...join, left: { ...join.left, idle: 'false' } }] });
    });
    view.rerender(panel());
    expect(onEvent).toHaveBeenCalledTimes(2);
    const regular = within(screen.getByRole('article', { name: 'Join · join' }));
    const temporal = within(screen.getByRole('article', { name: 'ASOF · join' }));
    expect(regular.getByText('+18446744073709551615')).toBeVisible();
    expect(regular.getByText('超出安全整数范围')).toBeVisible();
    expect(regular.queryByText('+9007199254740992')).toBeNull();
    expect(temporal.getByText('+18446744073709551615')).toBeVisible();
    expect(temporal.getByText(/两次采样间存在事件断档/)).toBeVisible();
    await act(async () => {
      emit({ ...first, sequence: 8, timestamp: '2026-01-01T00:00:08Z', stream_joins: [] });
      source.readyState = FakeEventSource.CLOSED;
      source.emit('error');
    });
    view.rerender(panel());
    expect(temporal.getByText('-18446744073709551615')).toBeVisible();
    const timeline = within(screen.getByRole('region', { name: '事件时间线' }));
    expect(timeline.getAllByText(/未观察到序号/).map((item) => item.textContent)).toEqual(['未观察到序号 3–4']);
    expect(temporal.queryByText(/两次采样间存在事件断档/)).toBeNull();
    expect(regular.getByText(/两次采样间存在事件断档/)).toBeVisible();
    expect(temporal.queryByText(first.timestamp)).toBeNull();
    expect(temporal.getByText(second.timestamp)).toBeVisible();
    expect(regular.getByText('+18446744073709551615')).toBeVisible();
    expect(screen.getByText(/样本已过期/)).toBeVisible();
    expect(source.close).toHaveBeenCalledOnce();
    rerender({ id: 'job-1', active: false });
    view.rerender(panel());
    expect(screen.getByRole('article', { name: 'ASOF · join' })).toBeInTheDocument();
    rerender({ id: 'job-2', active: true });
    expect(result.current).toBeNull();
    rerender({ id: 'job-1', active: true });
    expect(result.current).toBeNull();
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
    const initial = {
      type: 'progress', sequence: 0, timestamp: '2026-01-01T00:00:00Z', message: 'running', throughput_rows: 0,
    };
    await act(async () => {
      source.emit('progress', JSON.stringify(initial));
    });
    expect(onUpdate).not.toHaveBeenCalled();
    expect(source.close).not.toHaveBeenCalled();

    const finalProgress = { ...initial, sequence: 1, throughput_rows: 8 };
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
