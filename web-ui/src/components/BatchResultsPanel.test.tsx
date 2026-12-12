import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { decodeRunResponse } from '../api/decoders';
import { BatchResultsPanel } from './BatchResultsPanel';

it('ranks full port counts and separates DataFusion queries by exact node ID', () => {
  const query = { planning_ns: 12, execution_ns: 34, spill_bytes: 56, diagnostics_collected: true };
  const timing = { duration_ns: 50, input_rows: { input: 2 }, output_rows: { result: 2 } };
  const preview = decodeRunResponse({
    id: 'p', project_id: 'demo', status: 'completed', created_at: 'start', started_at: 'start',
    finished_at: 'end', error: null,
    result: {
      metadata: {},
      outputs: { out: {
        kind: 'table', total_rows: 2, truncated: true, metadata: {},
        schema: [{ name: 'value', type: 'int64', nullable: false }], rows: [{ value: 1 }],
      } },
      node_timings: { fast: timing, slow: { ...timing, duration_ns: 500 } },
      datafusion_metrics: [
        { ...query, query_id: 1, node_id: 'slow' },
        { ...query, query_id: 2, node_id: null },
        { ...query, query_id: 3, node_id: 'slow', diagnostics_collected: false },
        { query_id: 4, node_id: 'untimed' },
      ],
    },
  });
  render(<BatchResultsPanel preview={preview} validation={null} busy={false} onCancel={vi.fn()} />);
  const nodes = within(screen.getByRole('region', { name: 'Node timings' }));
  expect(nodes.getAllByRole('button', { name: /^Locate/ }).map((button) => button.getAttribute('aria-label')))
    .toEqual(['Locate slow', 'Locate fast']);
  const slow = within(nodes.getByRole('article', { name: 'slow' }));
  expect(slow.getByText('input · 2')).toBeVisible();
  expect(slow.getByText('result · 2')).toBeVisible();
  fireEvent.click(slow.getByText(/DataFusion queries/));
  expect(slow.getByText('Query 1')).toBeVisible();
  expect(slow.getByText('Query 3')).toBeVisible();
  expect(slow.getAllByText('12 ns')).toHaveLength(2);
  expect(slow.getAllByText('34 ns')).toHaveLength(2);
  expect(slow.getByText('56 B')).toBeVisible();
  expect(slow.getByText('Unavailable')).toBeVisible();
  expect(within(nodes.getByRole('article', { name: 'Unassigned queries' })).getByText('Query 2')).toBeInTheDocument();
  expect(within(nodes.getByRole('article', { name: 'untimed' })).getByText('Query 4')).toBeInTheDocument();
  expect(within(nodes.getByRole('article', { name: 'fast' })).getByText(/queries unavailable/i)).toBeVisible();
});
