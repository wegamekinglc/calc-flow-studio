import { act, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { api } from '../api/client';
import { blankProject } from '../types';
import { ResultsLab } from './ResultsLab';
import type { Table } from './model';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it.each([true, false])('keeps the selected stream output while only another has data (arrives=%s)', async (arrives) => {
  vi.useFakeTimers();
  const project = blankProject();
  const job = {
    id: 'stream', project_id: project.id, status: 'running' as const,
    created_at: '2026-01-01T00:00:00Z', started_at: '2026-01-01T00:00:01Z',
  };
  vi.spyOn(api, 'resultRuns').mockResolvedValue([{
    ...job, name: project.name, mode: 'stream', outputs: ['first', 'second'],
    readings: [], input_signature: null,
  }]);
  vi.spyOn(api, 'sources').mockResolvedValue([]);
  vi.spyOn(api, 'resultPlan').mockResolvedValue({ name: project.name, graph: project.graph, inputs: [] });
  vi.spyOn(api, 'job').mockResolvedValueOnce(job).mockResolvedValue({
    ...job, status: 'completed', finished_at: '2026-01-01T00:00:02Z',
  });
  const table = (label: string): Table => ({
    kind: 'table', schema: [{ name: 'label', type: 'string', nullable: false }],
    rows: [{ label }], metadata: {}, total_rows: 1, truncated: false,
  });
  const first = table('first row');
  vi.spyOn(api, 'jobOutputs').mockResolvedValueOnce({ outputs: { first } }).mockResolvedValue({
    outputs: arrives ? { first, second: table('second row') } : { first },
  });
  await act(async () => {
    render(<ResultsLab initial={job.id} initialOutput="second" currentProject={project.id}
      onLocate={vi.fn()} onSource={vi.fn()} />);
  });
  expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('second');
  expect(screen.getByText('等待可用输出…')).toBeVisible();
  expect(screen.queryByRole('button', { name: '导出 CSV' })).toBeNull();
  expect(screen.queryByText('first row')).toBeNull();

  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('second');
  expect(screen.getByRole('button', { name: 'second' })).toHaveAttribute('aria-current', 'true');
  expect(screen.queryByText('first row')).toBeNull();
  expect(screen.getByText(arrives ? 'second row' : '当前运行没有可预览的输出。')).toBeVisible();
});
