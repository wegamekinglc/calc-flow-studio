import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { api } from '../api/client';
import { blankProject } from '../types';
import { Chart } from './Chart';
import { ResultsLab } from './ResultsLab';
import type { Table } from './model';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('isolates null and literal ∅ groups in the selected series and its statistics', () => {
  const table: Table = {
    kind: 'table', metadata: {}, total_rows: 2, truncated: false,
    schema: [
      { name: 'time', type: 'timestamp[us]', nullable: false },
      { name: 'group', type: 'string', nullable: true },
      { name: 'value', type: 'int64', nullable: false },
    ],
    rows: [
      { time: '2026-01-01', group: null, value: 12 },
      { time: '2026-01-01', group: '∅', value: 24 },
    ],
  };
  const run = {
    id: 'batch', project_id: 'test', name: 'test', mode: 'batch' as const, status: 'completed',
    created_at: '2026-01-01', outputs: ['out'], readings: [], input_signature: null,
  };
  render(<Chart table={table} run={run} output="out" history={[]} value="value"
    selected={table.rows[1]} onView={vi.fn()} onValue={vi.fn()} onPin={vi.fn()} />);
  const group = screen.getByLabelText('组值') as HTMLSelectElement;
  expect(group.options).toHaveLength(2);
  expect(group.options[0]!.text).not.toBe(group.options[1]!.text);
  expect(group.selectedIndex).toBe(1);
  expect(screen.getByText('平均值').parentElement).toHaveTextContent('平均值24');
  fireEvent.change(group, { target: { value: group.options[0]!.value } });
  expect(screen.getByText('平均值').parentElement).toHaveTextContent('平均值12');
  expect(screen.getByText(/1 个点/)).toBeVisible();
});

it('compares overlapping integer points on a paused snapshot and resets across groups and resume', async () => {
  vi.useFakeTimers();
  const project = blankProject();
  const job = {
    id: 'stream', project_id: project.id, status: 'running' as const,
    created_at: '2026-01-01T00:00:00Z', started_at: '2026-01-01T00:00:01Z',
  };
  vi.spyOn(api, 'resultRuns').mockResolvedValue([{
    ...job, name: project.name, mode: 'stream', outputs: ['out'], readings: [], input_signature: null,
  }]);
  vi.spyOn(api, 'sources').mockResolvedValue([]);
  vi.spyOn(api, 'resultPlan').mockResolvedValue({ name: project.name, graph: project.graph, inputs: [] });
  vi.spyOn(api, 'job').mockResolvedValue(job);
  const outputs = vi.spyOn(api, 'jobOutputs').mockResolvedValue({ outputs: { out: {
    kind: 'table', metadata: {}, total_rows: 3, truncated: false,
    schema: [
      { name: 'time', type: 'timestamp[us]', nullable: false },
      { name: 'group', type: 'string', nullable: false },
      { name: 'value', type: 'int64', nullable: false },
    ],
    rows: ['9007199254740992', '9007199254740993', 9007199254740992].map((value, i) => ({
      time: '2026-01-01T09:00:01Z', group: i === 2 ? 'B' : 'A', value,
    })),
  } } });
  await act(async () => {
    render(<ResultsLab initial={job.id} initialOutput="out" currentProject={project.id}
      onLocate={vi.fn()} onSource={vi.fn()} />);
  });
  const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
  click('时序图');
  const move = (key: string) => fireEvent.keyDown(screen.getByRole('img', { name: '时序图' }), { key });
  move('ArrowLeft');
  click('设为起点');
  move('ArrowRight');
  click('设为终点');
  const comparison = () => screen.getByRole('group', { name: '两点差额' });
  expect(comparison()).toHaveTextContent('9007199254740992');
  expect(comparison()).toHaveTextContent('9007199254740993');
  expect(comparison()).toHaveTextContent('差额 +1');
  click('设为起点');
  move('ArrowLeft');
  click('设为终点');
  expect(comparison()).toHaveTextContent('差额 -1');
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(outputs).toHaveBeenCalledTimes(1);
  const selectGroup = (name: string) => {
    const option = screen.getByRole('option', { name }) as HTMLOptionElement;
    fireEvent.change(screen.getByLabelText('组值'), { target: { value: option.value } });
  };
  selectGroup('B');
  expect(screen.queryByRole('button', { name: '取消固定' })).toBeNull();
  move('ArrowRight');
  expect(comparison()).toHaveTextContent('无法比较');
  expect(screen.getByRole('button', { name: '设为起点' })).toBeDisabled();
  selectGroup('A');
  move('ArrowRight');
  click('设为终点');
  expect(comparison()).not.toHaveTextContent('差额 -1');
  expect(comparison()).not.toHaveTextContent('9007199254740992');
  await act(async () => { click('恢复跟随'); });
  expect(outputs).toHaveBeenCalledTimes(2);
  move('ArrowLeft');
  expect(comparison()).not.toHaveTextContent('9007199254740993');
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

it('only compares completed batches from this project and refuses an expired baseline', async () => {
  const current = {
    id: 'current', project_id: 'market_value_one', name: 'Strategy market value · one',
    mode: 'batch' as const, status: 'completed', outputs: ['out'],
    created_at: '2026-01-02', readings: [], input_signature: null,
  };
  vi.spyOn(api, 'resultRuns').mockResolvedValue([
    current, { ...current, id: 'baseline' }, { ...current, id: 'trial', project_id: 'market_value_two' },
    { ...current, id: 'other', outputs: ['different'] }, { ...current, id: 'stream', mode: 'stream' },
    { ...current, id: 'running', status: 'running' },
  ]);
  vi.spyOn(api, 'sources').mockResolvedValue([]);
  vi.spyOn(api, 'resultPlan').mockResolvedValue({ name: 'one', graph: blankProject().graph, inputs: [] });
  vi.spyOn(api, 'preview').mockImplementation(async (id) => {
    if (id === 'baseline') throw new Error('记录已过期');
    return {
      id, project_id: current.project_id, status: 'completed', created_at: 'start',
      started_at: 'start', finished_at: 'end', error: null,
      result: { outputs: { out: {
        kind: 'table', total_rows: 1, truncated: false, metadata: {}, rows: [{ id: 'A', amount: 1 }],
        schema: [{ name: 'id', type: 'string', nullable: false }, { name: 'amount', type: 'int64', nullable: false }],
      } }, metadata: {}, node_timings: {}, datafusion_metrics: [] },
    };
  });
  await act(async () => {
    render(<ResultsLab initial={current.id} initialOutput="out" currentProject={current.project_id}
      onLocate={vi.fn()} onSource={vi.fn()} />);
  });
  fireEvent.click(screen.getByRole('button', { name: '按键对账' }));
  const selector = screen.getByLabelText('基准批次') as HTMLSelectElement;
  expect(Array.from(selector.options, (option) => option.value)).toEqual(['', 'baseline']);
  fireEvent.change(selector, { target: { value: 'baseline' } });
  expect(await screen.findByRole('alert')).toHaveTextContent('记录已过期');
  expect(screen.queryByText(/结果一致/)).toBeNull();
});
