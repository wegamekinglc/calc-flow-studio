import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { api, ApiError } from '../api/client';
import type { RunResponse } from '../types';
import { useBatchPreview } from './useBatchPreview';

const completed: RunResponse = {
  id: 'preview-1', project_id: 'project-1', status: 'completed',
  created_at: '2026-01-01T00:00:00Z', started_at: '2026-01-01T00:00:00Z',
  finished_at: '2026-01-01T00:00:01Z', error: null,
  result: { outputs: {}, metadata: {}, node_timings: {}, datafusion_metrics: [] },
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('useBatchPreview', () => {
  it('delivers completed results and stops polling', async () => {
    const fetchPreview = vi.spyOn(api, 'preview').mockResolvedValue(completed);
    const onUpdate = vi.fn();
    const onError = vi.fn();
    renderHook(() => useBatchPreview('preview-1', onUpdate, onError));
    await waitFor(() => expect(onUpdate).toHaveBeenCalledWith(completed));
    expect(fetchPreview).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
  });

  it('retries a temporary status failure without emitting a request error', async () => {
    vi.useFakeTimers();
    const fetchPreview = vi.spyOn(api, 'preview')
      .mockRejectedValueOnce(new ApiError('Studio temporarily unavailable', 503))
      .mockResolvedValue(completed);
    const onUpdate = vi.fn();
    const onError = vi.fn();
    renderHook(() => useBatchPreview('preview-1', onUpdate, onError));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchPreview).toHaveBeenCalledOnce();
    expect(onUpdate).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(onUpdate).toHaveBeenCalledWith(completed);
    expect(fetchPreview).toHaveBeenCalledTimes(2);
    expect(onError).not.toHaveBeenCalled();
  });

  it('stops after a bounded number of temporary status failures', async () => {
    vi.useFakeTimers();
    const error = new ApiError('Studio temporarily unavailable', 503);
    const fetchPreview = vi.spyOn(api, 'preview').mockRejectedValue(error);
    const onUpdate = vi.fn();
    const onError = vi.fn();
    renderHook(() => useBatchPreview('preview-1', onUpdate, onError));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(onError).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(onError).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });

    expect(fetchPreview).toHaveBeenCalledTimes(3);
    expect(onError).toHaveBeenCalledWith(error);
    expect(onUpdate).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(fetchPreview).toHaveBeenCalledTimes(3);
  });

  it('aborts an in-flight request and ignores its result after switching projects', async () => {
    let finish!: (preview: RunResponse) => void;
    let signal: AbortSignal | undefined;
    vi.spyOn(api, 'preview').mockImplementation((_id, requestSignal) => {
      signal = requestSignal;
      return new Promise((resolve) => { finish = resolve; });
    });
    const onUpdate = vi.fn();
    const onError = vi.fn();
    const { unmount } = renderHook(() => useBatchPreview('preview-1', onUpdate, onError));
    unmount();
    expect(signal?.aborted).toBe(true);
    await act(async () => { finish(completed); });
    expect(onUpdate).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });
});
