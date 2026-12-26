import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { api, ApiError } from '../api/client';
import { blankField, fromSource, newDraft, type Source } from './model';
import { consumers, trialProject } from './trialModel';
import { SourceTrial } from './SourceTrial';
import type { RunResponse } from '../types';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function fixture() {
  const fields = [{ ...blankField(), name: 'price', data_type: 'int64' }];
  const definition = { ...newDraft(), key: 'ticks', name: '行情', content: 'price\n10', fields };
  const parent: Source = {
    definition, version: 1, published: '2026-01-01T00:00:00Z',
    sample: { fields, rows: [{ price: 10 }], total: 1, ipc: 'original' },
  };
  const draft = { ...definition, parent: 1, content: 'price\n11', fields: [{ ...fields[0]!, name: 'px' }] };
  const sample = { fields: draft.fields, total: 60, rows: [{ px: 11 }], ipc: 'all sixty rows' };
  const project = fromSource(parent);
  const node = project.graph.nodes[0]!;
  project.graph.nodes = [{ ...node, id: 'left' }, { ...node, id: 'right' }];
  project.data_sources = [
    { ...project.data_sources[0]!, input: 'left.input' },
    { ...project.data_sources[0]!, id: 'ticks__v1_2', input: 'right.input' },
  ];
  const catalog = [{
    key: definition.key, name: definition.name, kind: definition.kind, version: 1,
    signature: 'signature', published: parent.published,
  }];
  const inputs = project.data_sources.map((s) => ({
    label: s.id, port: s.input, fields: [], signature: 'signature',
  }));
  const refs = [{ id: project.id, name: project.name, inputs }];
  const downstream = consumers(refs, catalog, draft.key, draft.parent);
  return { project, parent, draft, sample, downstream, catalog, refs };
}

it('replaces only the chosen qualified port with full IPC and a draft label, preserving the saved graph', () => {
  const data = fixture();
  const { project, parent, draft, sample, downstream, catalog } = data;
  const original = structuredClone(project);
  const trial = trialProject(project, parent, catalog, downstream[1]!, draft, sample);
  expect(project).toEqual(original);
  expect(trial.id).not.toBe(project.id);
  expect(trial.name).toContain('试算');
  expect(trial.data_sources[0]).toEqual(project.data_sources[0]);
  expect(trial.data_sources[1]).toMatchObject({
    id: expect.stringMatching(/^draft_/), input: 'right.input', data: sample.ipc, format: 'arrow_ipc',
  });
  expect(trial.graph.nodes[0]).toEqual(project.graph.nodes[0]);
  expect(trial.graph.nodes[1]?.input_ports[0]?.schema[0]?.name).toBe('px');
});

it('rejects ambiguous, stale, disconnected or lossy targets', () => {
  const { project, parent, draft, sample, downstream, catalog, refs } = fixture();
  const first = downstream[0]!;
  const prepare = () => trialProject(project, parent, catalog, first, draft, sample);
  expect(consumers(refs, [...catalog, ...catalog], draft.key, 1)).toEqual([]);
  catalog.push({ ...catalog[0]!, version: 2 });
  expect(prepare).toThrow();
  catalog.pop();
  catalog[0]!.signature = 'changed';
  expect(prepare).toThrow();
  catalog[0]!.signature = 'signature';
  project.data_sources[0]!.data = 'changed';
  expect(prepare).toThrow();
  project.data_sources[0]!.data = parent.sample.ipc;
  project.data_sources.push({ ...project.data_sources[0]! });
  expect(prepare).toThrow();
  project.data_sources.pop();
  project.data_sources[1] = {
    id: 'other', input: 'right.input', format: 'inline_json', data: [{ id: 9007199254740992 }],
  };
  expect(prepare).toThrow(/无损/);
  project.data_sources[1]!.data = [{ id: '9007199254740992' }];
  expect(prepare).not.toThrow();
  project.graph.edges = [{
    source_node: 'right', source_port: 'output', target_node: 'left', target_port: 'input',
  }];
  expect(prepare).toThrow();
});

function selectTrial({ draft, sample, downstream, catalog }: ReturnType<typeof fixture>) {
  const props = { downstream, draft, sample, catalog };
  const view = render(<SourceTrial {...props} />);
  const select = screen.getByLabelText('试算指标与端口');
  fireEvent.change(select, { target: { value: (select as HTMLSelectElement).options[1]!.value } });
  return { button: screen.getByRole('button', { name: '确认试算' }), props, view };
}

it.each([true, false])('keeps floating point tokens on the other input or blocks a lossy POST (raw JSON enabled: %s)', async (enabled) => {
  const data = fixture();
  const { project, parent, catalog } = data;
  project.graph.nodes[1]!.input_ports = [];
  project.data_sources[1] = { id: 'other', input: 'right.input', format: 'inline_json', data: 'replace-me' };
  const original = '[{"x":1.0,"other":[-0.0,1e0,1,1.25,"1.0"]}]';
  const document = JSON.stringify(project).replace('"replace-me"', original);
  const posts: string[] = [];
  if (!enabled) vi.stubGlobal('JSON', { parse: JSON.parse, stringify: JSON.stringify });
  vi.spyOn(api, 'sources').mockResolvedValue(catalog);
  vi.spyOn(api, 'source').mockResolvedValue(parent);
  vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
    if (path === '/api/v3/projects/' + project.id) return new Response(document);
    if (path === '/api/v3/session') return Response.json({ token: 'token' });
    if (path === '/api/v3/previews' && init?.method === 'POST') posts.push(String(init.body));
    return Response.json({ detail: 'preview quota' }, { status: 429 });
  }));
  const { button } = selectTrial(data);
  if (typeof (JSON as { rawJSON?: unknown }).rawJSON === 'function') {
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toContain('"data":' + original);
  } else {
    expect(await screen.findByRole('alert')).toHaveTextContent('无损');
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(posts).toEqual([]);
  }
});

function setup(data = fixture()) {
  const { project, parent, catalog } = data;
  vi.spyOn(api, 'sources').mockResolvedValue(catalog);
  vi.spyOn(api, 'projectText').mockImplementation(async () => JSON.stringify(project));
  vi.spyOn(api, 'source').mockResolvedValue(parent);
  const start = vi.spyOn(api, 'startPreview');
  return { ...selectTrial(data), start, project };
}

async function prepareRunningTrial() {
  const { button, start, view } = setup();
  start.mockImplementation(async (project_id) => ({
    id: 'run', project_id, created_at: 'now', started_at: 'now', status: 'running',
  }));
  const query = vi.spyOn(api, 'preview').mockImplementation(() => new Promise(() => {}));
  const cancel = vi.spyOn(api, 'cancelPreview');
  await waitFor(() => expect(button).toBeEnabled());
  return { button, start, query, cancel, view };
}

it.each(['poll', 'cancel'])('releases an expired preview after a %s 404 and allows resubmission', async (action) => {
  const { button, start, query, cancel, view } = await prepareRunningTrial();
  const missing = new ApiError('batch preview not found', 404);
  if (action === 'poll') query.mockRejectedValueOnce(missing);
  else cancel.mockRejectedValueOnce(missing);
  fireEvent.click(button);
  if (action === 'cancel') fireEvent.click(await screen.findByRole('button', { name: '取消试算' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('试算记录已失效');
  expect(screen.queryByText('运行中')).toBeNull();
  expect(screen.queryByRole('button', { name: '取消试算' })).toBeNull();
  expect(query).toHaveBeenCalledTimes(1);
  start.mockImplementationOnce(async (project_id) => ({
    id: 'next', project_id, created_at: 'now', finished_at: 'now', status: 'cancelled',
  }));
  fireEvent.click(screen.getByRole('button', { name: '确认试算' }));
  expect(await screen.findByText('已取消')).toBeVisible();
  expect(start).toHaveBeenCalledTimes(2);
  expect(start.mock.calls[1]![0]).not.toBe(start.mock.calls[0]![0]);
  expect(screen.queryByRole('alert')).toBeNull();
  view.unmount();
  expect(cancel).toHaveBeenCalledTimes(action === 'cancel' ? 1 : 0);
});

it.each(['poll', 'cancel'])('requeries the same preview after temporary %s failure without resubmitting', async (action) => {
  const { button, start, query, cancel } = await prepareRunningTrial();
  vi.useFakeTimers();
  const unavailable = new ApiError('temporarily offline', 503);
  if (action === 'poll') query.mockRejectedValue(unavailable);
  else cancel.mockRejectedValueOnce(unavailable);
  await act(async () => { fireEvent.click(button); });
  if (action === 'poll') {
    await act(async () => { await vi.advanceTimersByTimeAsync(750); });
    expect(query).toHaveBeenCalledTimes(3);
  } else {
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '取消试算' })); });
  }
  expect(screen.getByRole('alert')).toHaveTextContent('temporarily offline');
  expect(screen.getByRole('status')).toHaveTextContent('状态未知');
  expect(screen.queryByRole('button', { name: '确认试算' })).toBeNull();
  query.mockResolvedValueOnce({
    id: 'run', project_id: start.mock.calls[0]![0], created_at: 'now', started_at: 'now',
    finished_at: 'now', status: 'completed',
    result: { outputs: {}, metadata: {}, node_timings: {}, datafusion_metrics: [] },
  });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '重新查询' })); });
  expect(query).toHaveBeenLastCalledWith('run', expect.any(AbortSignal));
  expect(start).toHaveBeenCalledOnce();
  expect(screen.getByRole('status')).toHaveTextContent('已完成');
  expect(screen.queryByRole('alert')).toBeNull();
});

it('blocks unsafe saved inputs before submission', async () => {
  const data = fixture();
  data.project.data_sources[1] = {
    id: 'other', input: 'right.input', format: 'inline_json', data: [{ amount: 9007199254740992 }],
  };
  const { button, start } = setup(data);
  expect(await screen.findByRole('alert')).toHaveTextContent('无损');
  expect(button).toBeDisabled();
  expect(start).not.toHaveBeenCalled();
});

it('rechecks the parent version when confirming an already selected project', async () => {
  const { button, props, start } = setup();
  await waitFor(() => expect(button).toBeEnabled());
  vi.mocked(api.sources).mockResolvedValue([...props.catalog, { ...props.catalog[0]!, version: 2 }]);
  fireEvent.click(button);
  expect(await screen.findByRole('alert')).toHaveTextContent('版本');
  expect(button).toBeDisabled();
  expect(start).not.toHaveBeenCalled();
});

it('cancels a submission that arrives after switching source drafts', async () => {
  const { button, start, props, view } = setup();
  const cancel = vi.spyOn(api, 'cancelPreview').mockRejectedValue(new Error('already released'));
  let finish!: () => void;
  start.mockImplementation((project_id) => new Promise<RunResponse>((resolve) => {
    finish = () => resolve({ id: 'late', project_id, created_at: 'now', status: 'pending' });
  }));
  await waitFor(() => expect(button).toBeEnabled());
  expect(start).not.toHaveBeenCalled();
  fireEvent.click(button);
  await waitFor(() => expect(start).toHaveBeenCalledTimes(1));
  view.rerender(<SourceTrial {...props} draft={{ ...props.draft, key: 'other' }} downstream={[]} />);
  await act(async () => { finish(); });
  expect(cancel).toHaveBeenCalledWith('late');
  expect(screen.queryByText('已完成')).toBeNull();
});

it.each(['quota', 'timed_out', 'failed', 'cancelled'])('never reports a successful trial for %s', async (outcome) => {
  const { button, start } = setup();
  const run = { id: 'run', created_at: 'now', started_at: 'now', finished_at: 'now' };
  start.mockImplementation(async (project_id) => {
    if (outcome === 'quota') throw new Error('预览额度不足');
    if (outcome === 'cancelled') return { ...run, project_id, status: 'running', finished_at: null };
    return { ...run, project_id, status: outcome === 'failed' ? 'failed' : 'timed_out', error: '试算未完成' };
  });
  vi.spyOn(api, 'preview').mockImplementation(() => new Promise(() => {}));
  const cancel = vi.spyOn(api, 'cancelPreview').mockImplementation(async () => ({
    ...run, project_id: start.mock.calls[0]![0], status: 'cancelled',
  }));
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
  if (outcome === 'cancelled') {
    fireEvent.click(await screen.findByRole('button', { name: '取消试算' }));
    expect(await screen.findByText('已取消')).toBeVisible();
    expect(cancel).toHaveBeenCalledTimes(1);
  } else {
    expect(await screen.findByRole('alert')).toHaveTextContent(outcome === 'quota' ? '预览额度不足' : '试算未完成');
  }
  expect(screen.queryByText('已完成')).toBeNull();
});
