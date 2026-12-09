import { useEffect } from 'react';

import { api, ApiContractError, ApiError } from '../api/client';
import type { RunResponse } from '../types';

export function useBatchPreview(
  previewId: string | null,
  onUpdate: (preview: RunResponse) => void,
  onError: (error: Error) => void,
): void {
  useEffect(() => {
    if (!previewId) return;
    const controller = new AbortController();
    const isLive = () => !controller.signal.aborted;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let consecutiveFailures = 0;
    const poll = async () => {
      let delay = 250;
      try {
        const preview = await api.preview(previewId, controller.signal);
        if (!isLive()) return;
        consecutiveFailures = 0;
        onUpdate(preview);
        if (preview.status !== 'pending' && preview.status !== 'running') return;
      } catch (error) {
        if (!isLive()) return;
        const temporary = !(error instanceof ApiContractError)
          && (!(error instanceof ApiError)
            || error.status === 408 || error.status === 429 || error.status >= 500);
        consecutiveFailures += 1;
        if (!temporary || consecutiveFailures >= 3) {
          onError(error as Error);
          return;
        }
        delay *= 2 ** (consecutiveFailures - 1);
      }
      if (isLive()) timer = setTimeout(() => void poll(), delay);
    };
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [previewId, onUpdate, onError]);
}
