import { EditorView } from '@codemirror/view';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { api } from './api/client';
import App, { ARROW_TYPES, connectProject, flowNodeData } from './App';
import { at, blankProject, type JobResponse, type ProjectDocument } from './types';

const response = (body: unknown, status = 200) =>
  Promise.resolve(
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    }),
  );

const withSession = (requestMock: ReturnType<typeof vi.fn>) => {
  const request = requestMock as typeof fetch;
  return vi.fn((input: RequestInfo | URL, init?: RequestInit) =>
    String(input) === '/api/v3/session'
      ? response({ token: 'launch-token' })
      : request(input, init));
};

class FakeEventSource extends EventTarget {
  static readonly instances: FakeEventSource[] = [];

  readonly close = vi.fn();

  constructor(readonly url: string) {
    super();
    FakeEventSource.instances.push(this);
  }

  emit(type: string) {
    this.dispatchEvent(new Event(type));
  }
}

const catalog = [
  {
    provider: 'server',
    kind: 'data_fusion_scalar',
    name: 'double_value',
    version: '1',
    signature: { input_types: ['int64'], return_type: 'int64' },
    volatility: 'immutable',
  },
];

const capabilities = {
  schemaVersion: 3,
  runtime: {
    scope: { kind: 'runtimeSession', sessionId: 'session', revision: 0 },
    packageVersion: '4.0.0',
    projectFormatVersions: [3],
    batchKinds: ['table', 'array'],
    portableArrowTypes: ['int64'],
    operators: [],
    udfs: [],
    providers: [],
    connectors: [
      {
        provider: 'builtin',
        name: 'file',
        version: '1',
        kind: 'both',
        capabilities: {
          delivery: 'exactly_once',
          replay: 'replayable_exact',
          watermark: 'generated_only',
          transaction: 'pre_commit_commit',
          snapshot: true,
          polling: true,
          cdc: false,
          lookup: false,
        },
        formats: ['json'],
        optionsSchema: {},
      },
    ],
  },
  preview: {
    inputBatchKinds: ['table'],
    requestInputFormats: ['arrow_ipc', 'columns', 'records'],
    projectInputFormats: ['arrow_ipc', 'csv', 'inline_json', 'json'],
    workerRegistrations: [],
    limits: {
      maxInputBytes: { default: 10, minimum: 1, maximum: 10 },
      maxRows: { default: 10, minimum: 1, maximum: 10 },
      timeoutSeconds: { default: 30, minimum: 1, maximum: 300 },
      memoryLimitMb: { default: 512, minimum: 64, maximum: 4096 },
      outputRows: { default: 1000, minimum: 1, maximum: 10_000 },
    },
  },
};

const delayedTextFile = (name: string) => {
  let resolve!: (value: string) => void;
  const file = {
    name,
    text: vi.fn(() => new Promise<string>((complete) => {
      resolve = complete;
    })),
  } as unknown as File;
  return { file, resolve: (value: string) => resolve(value) };
};

const openManagement = () => fireEvent.click(screen.getByRole('button', { name: /^管理指标 / }));
const openSettings = () => fireEvent.click(screen.getByRole('button', { name: '运行配置' }));
const closeSettings = () => fireEvent.click(screen.getByRole('button', { name: '完成' }));
const monitor = () => fireEvent.click(screen.getByRole('button', { name: '任务监控' }));
const waitForStudio = async () => waitFor(() => expect(screen.getByRole('button', {name:'保存'})).toBeEnabled());

const commitDataSourceText = (sourceLabel: string, dataText: string) => {
  fireEvent.click(
    screen.getByRole('button', { name: `编辑数据源 ${sourceLabel}` }),
  );
  fireEvent.change(
    screen.getByRole('textbox', {
      name: `数据源内容 ${sourceLabel}`,
    }),
    { target: { value: dataText } },
  );
  fireEvent.click(screen.getByRole('button', { name: '确认' }));
};

const stubProjectSaving = (
  projects: ProjectDocument[],
  build: (project: ProjectDocument, source: string) => Promise<Response>,
  jobs: JobResponse[] = [],
) => {
  const summaries = projects.map((project) => ({
    id: project.id, name: project.name, description: project.description,
    node_count: project.graph.nodes.length,
  }));
  const compile = vi.fn(build);
  const save = vi.fn((project: ProjectDocument) => response(project));
  vi.stubGlobal('fetch', withSession(vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (path === '/api/v3/catalog') return response(catalog);
    if (path === '/api/v3/capabilities') return response(capabilities);
    if (path === '/api/v3/projects') return response(summaries);
    if (path === '/api/v3/jobs') return response(jobs);
    if (path.endsWith('/outputs')) return response({ outputs: {} });
    if (path === '/api/v3/python/compile') {
      const { project, source } = JSON.parse(String(init?.body));
      return compile(project, source);
    }
    const project = projects.find(({ id }) => path === `/api/v3/projects/${id}`);
    if (!project) throw new Error(`Unexpected request ${path}`);
    if (init?.method === 'PUT') return save(JSON.parse(String(init.body)));
    return response(project);
  })));
  return { compile, save };
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
  FakeEventSource.instances.length = 0;
});

describe('Calc Flow Studio', () => {
  it.each([false, true])('previews confirmed edits without writing a project (saved=%s)', async (saved) => {
    const project = { ...blankProject(), id: 'existing', name: 'Original' };
    const request = vi.fn((url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url).endsWith('/catalog')) return response(catalog);
      if (String(url).endsWith('/capabilities')) return response(capabilities);
      if (String(url).endsWith('/projects')) return response(saved ? [{
        id: project.id, name: project.name, description: '', node_count: 1,
      }] : []);
      if (String(url).endsWith('/projects/existing')) {
        return response(init?.method === 'PUT' ? JSON.parse(String(init.body)) : project);
      }
      if (String(url).endsWith('/previews')) return response({
        id: 'draft', project_id: JSON.parse(String(init?.body)).project_id, status: 'completed',
        created_at: 'start', started_at: 'start', finished_at: 'end', error: null,
        result: {
          outputs: {}, metadata: {}, datafusion_metrics: [],
          node_timings: { calculate: { duration_ns: 50, input_rows: { input: 1 }, output_rows: {} } },
        },
      });
      throw new Error(`Unexpected request ${url}`);
    });
    vi.stubGlobal('fetch', withSession(request));
    render(<App />);
    await waitFor(() => expect(screen.getByRole('tab', { name: '计算图 · SQL' })).toBeEnabled());
    openSettings();
    commitDataSourceText('sample', '[{"a":4,"b":5}]');
    closeSettings();
    fireEvent.change(screen.getByLabelText('计算表达式'), { target: { value: 'total = a * b' } });
    fireEvent.click(screen.getByRole('button', { name: '预览草稿' }));
    const locate = await screen.findByRole('button', { name: '定位 calculate' });
    expect(locate).toBeEnabled();
    const writes = request.mock.calls.filter(([, init]) => init?.method && init.method !== 'GET');
    expect(writes).toHaveLength(1);
    const [path, init] = at(writes);
    expect(path).toBe('/api/v3/previews');
    expect(init?.method).toBe('POST');
    const payload = JSON.parse(String(init?.body));
    expect(payload.project_id).toEqual(saved ? project.id : expect.stringMatching(/^project_/));
    expect(payload.project.id).toBe(payload.project_id);
    expect(payload.project.graph.nodes[0].operator.expression).toBe('total = a * b');
    expect(payload.project.data_sources[0].data).toEqual([{ a: 4, b: 5 }]);
    if (saved) {
      fireEvent.click(screen.getByRole('button', { name: '保存' }));
      await screen.findByText('指标已保存');
      expect(locate).toBeEnabled();
    }
    openSettings();
    commitDataSourceText('sample', '[{"a":7,"b":8}]');
    closeSettings();
    expect(screen.getByText('来自先前草稿')).toBeInTheDocument();
    expect(locate).toBeDisabled();
  });

  it('builds the edited Python draft before preview and stops on a build error', async () => {
    const project = { ...blankProject(), name: '已保存' };
    const { compile, save } = stubProjectSaving([project], () => response({ detail: 'Bad build' }, 422));
    const start = vi.spyOn(api, 'startPreview');
    render(<App />);
    openManagement();
    await waitFor(() => expect(screen.getByLabelText('指标名称')).toHaveValue('已保存'));
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Python' }));
    const editor = EditorView.findFromDOM(await screen.findByLabelText('Python 指标代码'));
    if (!editor) throw new Error('Python project editor missing');
    act(() => editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: 'broken' } }));
    fireEvent.click(screen.getByRole('button', { name: '预览草稿' }));
    await screen.findByText('Bad build');
    expect(compile).toHaveBeenCalledWith(expect.objectContaining({ id: project.id }), 'broken');
    expect(save).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();

    const built = { ...project, graph: { ...project.graph, name: 'compiled' } };
    compile.mockImplementationOnce(() => response(built));
    start.mockResolvedValue({
      id: 'python', project_id: project.id, status: 'completed', created_at: 'start',
      started_at: 'start', finished_at: 'end', error: null,
      result: { metadata: {}, outputs: {}, node_timings: {}, datafusion_metrics: [] },
    });
    act(() => editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: 'fixed' } }));
    fireEvent.click(screen.getByRole('button', { name: '预览草稿' }));
    await screen.findByText('已完成');
    expect(compile).toHaveBeenLastCalledWith(expect.objectContaining({ id: project.id }), 'fixed');
    expect(start).toHaveBeenCalledWith(project.id, built);
    expect(save).not.toHaveBeenCalled();
    openManagement();
    expect(screen.getByLabelText('选择指标')).toHaveValue(project.id);
    act(() => editor.dispatch({ changes: { from: 0, insert: '#' } }));
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    expect(screen.getByText('来自先前草稿')).toBeVisible();
  });

  it.each(['cancel', 'switch'])('isolates a late draft poll after %s from the next result', async (action) => {
    stubProjectSaving([], () => response({}));
    const base = {
      created_at: 'start', started_at: 'start', error: null, result: null, finished_at: null,
    };
    const start = vi.spyOn(api, 'startPreview')
      .mockImplementationOnce(async (id) => ({ ...base, id: 'first', project_id: id, status: 'running' }))
      .mockImplementationOnce(async (id) => ({
        ...base, id: 'second', project_id: id, status: 'completed', finished_at: 'end',
        result: { metadata: {}, outputs: {}, node_timings: {}, datafusion_metrics: [] },
      }));
    let resolveLate!: (value: Awaited<ReturnType<typeof api.preview>>) => void;
    const poll = vi.spyOn(api, 'preview').mockImplementation(() => new Promise((resolve) => { resolveLate = resolve; }));
    const cancel = vi.spyOn(api, 'cancelPreview');
    render(<App />);
    const preview = screen.getByRole('button', { name: '预览草稿' });
    await waitFor(() => expect(preview).toBeEnabled());
    fireEvent.click(preview);
    await waitFor(() => expect(poll).toHaveBeenCalledWith('first', expect.any(AbortSignal)));
    const first = { ...base, id: 'first', project_id: at(start.mock.calls)[0], finished_at: 'end' };
    if (action === 'cancel') {
      cancel.mockResolvedValue({ ...first, status: 'cancelled' });
      fireEvent.click(screen.getByRole('button', { name: '取消批处理' }));
      await screen.findByText('已取消');
      expect(cancel).toHaveBeenCalledWith('first');
    } else {
      openManagement();
      fireEvent.click(screen.getByRole('button', { name: '新建指标' }));
    }
    expect(at(poll.mock.calls)[1]?.aborted).toBe(true);
    fireEvent.click(preview);
    await screen.findByText('已完成');
    await act(async () => resolveLate({ ...first, status: 'failed', error: 'late failure' }));
    expect(screen.getByText('已完成')).toBeInTheDocument();
    expect(screen.queryByText('late failure')).toBeNull();
  });

  it('runs confirmed batch input and displays results without starting a stream job', async () => {
    let savedProject = blankProject();
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path.endsWith('/catalog')) return response(catalog);
      if (path.endsWith('/capabilities')) return response(capabilities);
      if (path.endsWith('/projects') && !init?.method) return response([]);
      if (path.endsWith('/projects') && init?.method === 'POST') {
        savedProject = JSON.parse(String(init.body));
        return response(savedProject, 201);
      }
      const preview = {
        id: 'preview-1', project_id: savedProject.id, status: 'running',
        created_at: '2026-01-01T00:00:00Z', started_at: '2026-01-01T00:00:00Z',
        finished_at: null, error: null, result: null,
      };
      if (path.endsWith('/previews') && init?.method === 'POST') return response(preview, 202);
      if (path.endsWith('/previews/preview-1')) return response({
        ...preview, status: 'completed', finished_at: '2026-01-01T00:00:01Z',
        result: {
          outputs: { output: {
            kind: 'table', total_rows: 1, truncated: false, metadata: {},
            schema: [{ name: 'total', type: 'int64', nullable: true }], rows: [{ total: 13 }],
          } },
          node_timings: {}, datafusion_metrics: [], metadata: {},
        },
      });
      throw new Error(`Unexpected request ${path}`);
    });
    vi.stubGlobal('fetch', withSession(fetchMock));
    render(<App />);
    await waitForStudio();
    openSettings();
    commitDataSourceText('sample', '[{"a":10,"b":3}]');
    closeSettings();
    const run = screen.getByRole('button', { name: '运行批处理' });
    expect(run).toBeEnabled();
    fireEvent.click(run);
    await screen.findByText("已完成");
    monitor();
    expect(await screen.findByRole('cell', { name: '13' })).toBeInTheDocument();
    expect(savedProject.data_sources[0]?.data).toEqual([{ a: 10, b: 3 }]);
    expect(run).toBeEnabled();
    expect(fetchMock.mock.calls.some(([path]) => String(path).endsWith('/jobs'))).toBe(false);
  });
  it('aborts pending initialization requests when the app unmounts', async () => {
    const fetchMock = vi.fn<typeof fetch>(
      () => new Promise<Response>(() => undefined),
    );
    vi.stubGlobal('fetch', fetchMock);

    const { unmount } = render(<App />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    const signals = fetchMock.mock.calls.map(([, init]) =>
      (init as RequestInit | undefined)?.signal,
    );
    expect(signals.every((signal) => signal instanceof AbortSignal)).toBe(true);

    unmount();
    expect(signals.every((signal) => signal?.aborted)).toBe(true);
  });

  it('switches market-value engines while preserving the editable Python draft', async () => {
    const savedProject = { ...blankProject(), id: 'saved', name: 'Saved flow' };
    const sqlExample = {
      ...blankProject(),
      id: `market_value_${'a'.repeat(32)}`,
      name: 'Strategy market value (SQL)',
      data_sources: [{ id: 'market_quotes', input: 'input', format: 'arrow_ipc', data: 'YXJyb3c=' }],
    };
    const streamExample: ProjectDocument = {
      ...sqlExample,
      id: `market_value_${'b'.repeat(32)}`,
      name: 'Strategy market value (Streaming)',
      runtime: {
        mode: 'stream',
        options: { checkpoint_interval_ms: 30_000, max_batch_rows: 10_000, max_batch_bytes: 64 * 1024 * 1024 },
      },
      data_sources: [],
    };
    const starterCode = 'def calculate(inputs):\n    return {"output": output(inputs["input"])}\n';
    const editedCode = `# Keep this change across engines\n${starterCode}`;
    let finishStreaming!: (result: Response) => void;
    const streamingResponse = new Promise<Response>((resolve) => { finishStreaming = resolve; });
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path === '/api/v3/catalog') return response(catalog);
      if (path === '/api/v3/capabilities') return response(capabilities);
      if (path === '/api/v3/projects' && !init?.method) return response([{
        id: savedProject.id,
        name: savedProject.name,
        description: savedProject.description,
        node_count: savedProject.graph.nodes.length,
      }]);
      if (path === '/api/v3/projects/saved') return response(savedProject);
      if (path === '/api/v3/examples/strategy-market-value?mode=batch') return response(sqlExample);
      if (path === '/api/v3/examples/strategy-market-value?mode=stream') return streamingResponse;
      if (path === '/api/v3/examples/strategy-market-value/python') return response({ source: starterCode });
      if (path === '/api/v3/python/check') return response({ diagnostics: [] });
      if (path === '/api/v3/python/compile') {
        const { source, project } = JSON.parse(String(init?.body));
        if (source === 'invalid') return response({ detail: 'Invalid Python draft' }, 422);
        return response({
          ...project,
          graph: { ...project.graph, name: source.includes('updated = ') ? 'updated_graph' : 'initial_graph' },
        });
      }
      if (path === '/api/v3/jobs') return response([]);
      if (path === '/api/v3/projects' && init?.method === 'POST') {
        return response(JSON.parse(String(init.body)), 201);
      }
      if (path === `/api/v3/projects/${streamExample.id}` && init?.method === 'PUT') {
        return response(JSON.parse(String(init.body)));
      }
      if (path === `/api/v3/projects/${streamExample.id}/validate`) {
        return response({ kind: 'valid', valid: true, issues: [], fingerprint: 'example' });
      }
      throw new Error(`Unexpected request ${path}`);
    });
    vi.stubGlobal('fetch', withSession(fetchMock));
    render(<App />);

    openManagement();
    const picker = screen.getByRole('button', { name: '加载示例' });
    const name = screen.getByLabelText('指标名称');
    const batchMode = screen.getByRole('button', { name: '批处理' });
    const streamMode = screen.getByRole('button', { name: '流处理' });
    const exampleRequests = () => fetchMock.mock.calls.filter(([path]) => String(path).includes('?mode='));
    await waitFor(() => expect(picker).toBeEnabled());
    expect(name).toHaveValue('Saved flow');

    fireEvent.click(picker);
    fireEvent.click(screen.getByRole('button', { name: '策略市值 · 批处理' }));
    openManagement();
    await waitFor(() => expect(screen.getByLabelText('指标名称')).toHaveValue(sqlExample.name));
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    openSettings();
    expect(screen.getByLabelText('数据源标识 1')).toHaveValue('market_quotes');
    expect(screen.getByRole('button', { name: '运行批处理' })).toBeEnabled();
    expect(screen.getByText('切换模式时会重新加载示例。')).toBeInTheDocument();
    closeSettings();

    fireEvent.keyDown(screen.getByRole('tab', { name: '计算图 · SQL' }), { key: 'ArrowRight' });
    const editor = await screen.findByLabelText('Python 指标代码');
    const editorView = EditorView.findFromDOM(editor);
    if (!editorView) throw new Error('Python project editor missing');
    expect(editorView.state.doc.toString()).toBe(starterCode);
    act(() => editorView.dispatch({
      changes: { from: 0, to: editorView.state.doc.length, insert: editedCode },
    }));
    expect(screen.getByRole('button', { name: '构建并运行批处理' })).toBeEnabled();

    fireEvent.click(batchMode);
    expect(exampleRequests()).toHaveLength(1);
    fireEvent.click(streamMode);
    expect(streamMode).toBeDisabled();
    fireEvent.click(streamMode);
    expect(exampleRequests()).toHaveLength(2);
    await act(async () => finishStreaming(await response(streamExample)));
    openManagement();
    await waitFor(() => expect(screen.getByLabelText('指标名称')).toHaveValue(streamExample.name));
    expect(streamMode).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('tab', { name: 'Python' })).toHaveAttribute('aria-selected', 'true');
    expect(EditorView.findFromDOM(screen.getByLabelText('Python 指标代码'))?.state.doc.toString()).toBe(editedCode);
    expect(screen.getByRole('button', { name: '构建并启动任务' })).toBeEnabled();
    expect(screen.queryByLabelText('数据源标识 1')).not.toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Saved flow' })).toBeInTheDocument();

    const builds = () => fetchMock.mock.calls.filter(([path]) => path === '/api/v3/python/compile');
    expect(builds()).toHaveLength(0);
    const saves = () => fetchMock.mock.calls.filter(([path, init]) => path === '/api/v3/projects' && init?.method === 'POST');
    const validations = () => fetchMock.mock.calls.filter(([path]) => path === `/api/v3/projects/${streamExample.id}/validate`);
    fireEvent.change(screen.getByLabelText('指标名称'), { target: { value: 'Edited strategy valuation' } });
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    fireEvent.click(screen.getByRole('button', { name: '构建并校验' }));
    await screen.findByText('计算图编译通过');
    expect(saves()).toHaveLength(0);
    expect(JSON.parse(String(validations()[0]?.[1]?.body))).toMatchObject({
      project: { id: streamExample.id, name: 'Edited strategy valuation' },
    });
    expect(builds()).toHaveLength(1);
    expect(JSON.parse(String(builds()[0]?.[1]?.body))).toMatchObject({
      source: editedCode,
      project: { id: streamExample.id, runtime: { mode: 'stream' } },
    });

    const streamEditor = EditorView.findFromDOM(screen.getByLabelText('Python 指标代码'));
    if (!streamEditor) throw new Error('Streaming Python project editor missing');
    act(() => streamEditor.dispatch({
      changes: { from: 0, to: streamEditor.state.doc.length, insert: 'invalid' },
    }));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await screen.findByText('Invalid Python draft');
    expect(saves()).toHaveLength(0);

    const latestCode = `${editedCode}\nupdated = True`;
    act(() => streamEditor.dispatch({
      changes: { from: 0, to: streamEditor.state.doc.length, insert: latestCode },
    }));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await screen.findByText('指标已保存');
    expect(builds()).toHaveLength(3);
    expect(JSON.parse(String(builds()[2]?.[1]?.body)).source).toBe(latestCode);
    expect(saves()).toHaveLength(1);
    expect(JSON.parse(String(saves()[0]?.[1]?.body))).toMatchObject({
      id: streamExample.id,
      name: 'Edited strategy valuation',
      runtime: { mode: 'stream' },
      graph: { name: 'updated_graph' },
    });

    fireEvent.click(screen.getByRole('button', { name: '构建并校验' }));
    await screen.findByText('计算图编译通过');
    expect(builds()).toHaveLength(4);
    expect(validations()[1]?.[1]?.body).toBeUndefined();
  });

  it('preserves the SQL graph when saving a rename after switching from another Python project', async () => {
    const first = { ...blankProject(), id: 'first', name: 'Python workspace' };
    const second = { ...blankProject(), id: 'second', name: 'Existing SQL workspace' };
    const { compile, save } = stubProjectSaving([first, second], (project) => response({
      ...project, graph: { ...project.graph, name: 'starter_build' },
    }));
    render(<App />);
    openManagement();
    const name = screen.getByLabelText('指标名称');
    await waitFor(() => expect(name).toHaveValue(first.name));
    fireEvent.click(screen.getByRole('tab', { name: 'Python' }));
    await screen.findByLabelText('Python 指标代码');
    fireEvent.change(screen.getByLabelText('选择指标'), { target: { value: second.id } });
    openManagement();
    await waitFor(() => expect(screen.getByLabelText('指标名称')).toHaveValue(second.name));
openManagement();

    const renamed = 'Renamed SQL workspace';
    fireEvent.change(screen.getByLabelText('指标名称'), { target: { value: renamed } });
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await screen.findByText('指标已保存');

    expect(save).toHaveBeenCalledExactlyOnceWith({ ...second, name: renamed });
    expect(compile).not.toHaveBeenCalled();
  });

  it('locks project edits through Python compile and save while keeping the active job observable', async () => {
    const project: ProjectDocument = {
      ...blankProject(),
      id: 'stream_project',
      name: 'Active stream',
      runtime: {
        mode: 'stream',
        options: { checkpoint_interval_ms: 30_000, max_batch_rows: 10, max_batch_bytes: 1024 },
      },
      data_sources: [],
    };
    const job: JobResponse = {
      id: 'job_active', project_id: project.id, status: 'running',
      created_at: '2026-01-01T00:00:00Z', started_at: '2026-01-01T00:00:01Z',
      finished_at: null, error_code: null, reason_code: null, error: null,
    };
    let finishCompile!: (result: Response) => void;
    const compiling = new Promise<Response>((resolve) => { finishCompile = resolve; });
    let finishSave!: (result: Response) => void;
    const saving = new Promise<Response>((resolve) => { finishSave = resolve; });
    const { compile, save } = stubProjectSaving([project], () => compiling, [job]);
    save.mockReturnValueOnce(saving);
    vi.stubGlobal('EventSource', FakeEventSource);
    render(<App />);
    const cancel = await screen.findByRole('button', { name: '取消任务' });
    openManagement();
    const name = () => { openManagement(); return screen.getByLabelText('指标名称'); };
    const graphName = () => { openSettings(); return screen.getByLabelText('计算图名称'); };
    fireEvent.click(screen.getByRole('tab', { name: 'Python' }));
    await screen.findByLabelText('Python 指标代码');
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(compile).toHaveBeenCalledOnce());

    expect(name()).toBeDisabled();
    expect(graphName()).toBeDisabled();
    expect(cancel).toBeEnabled();
    await act(async () => finishCompile(await response(project)));
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(name()).toBeDisabled();
    expect(graphName()).toBeDisabled();

    await act(async () => finishSave(await response(project)));
    await screen.findByText('指标已保存');
    expect(name()).toBeEnabled();
    expect(graphName()).toBeEnabled();
    expect(cancel).toBeEnabled();
    expect(at(FakeEventSource.instances).close).not.toHaveBeenCalled();
  });

  it('saves the current Python draft and keeps rebuilt batch inputs on the next plain save', async () => {
    const project = { ...blankProject(), id: 'batch_project', name: 'Batch workspace' };
    const { compile, save } = stubProjectSaving([project], (prepared) => response({
      ...prepared,
      data_sources: prepared.data_sources.map((source) => ({
        ...source, data: [{ a: 1, b: 42 }],
      })),
    }));
    render(<App />);
    openManagement();
    await waitFor(() => expect(screen.getByLabelText('指标名称')).toHaveValue(project.name));
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Python' }));
    const editor = EditorView.findFromDOM(await screen.findByLabelText('Python 指标代码'));
    if (!editor) throw new Error('Python project editor missing');
    const source = `${editor.state.doc.toString()}\n# Preserve my updated draft`;
    act(() => editor.dispatch({
      changes: { from: 0, to: editor.state.doc.length, insert: source },
    }));

    const saveButton = screen.getByRole('button', { name: '保存' });
    fireEvent.click(saveButton);
    await screen.findByText('指标已保存');
    expect(compile).toHaveBeenCalledWith(expect.objectContaining({ id: project.id }), source);
    const [firstSave] = at(save.mock.calls);
    expect(firstSave.data_sources[0]?.data).toEqual([{ a: 1, b: 42 }]);

    fireEvent.click(screen.getByRole('tab', { name: '计算图 · SQL' }));
    fireEvent.click(saveButton);
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    const [secondSave] = at(save.mock.calls, 1);
    expect(secondSave.data_sources[0]?.data).toEqual([{ a: 1, b: 42 }]);
    expect(compile).toHaveBeenCalledOnce();
  });

  it('offers exactly the Arrow types accepted by the Rust runtime', () => {
    expect(ARROW_TYPES).toEqual([
      'bool',
      'date32',
      'date64',
      'float32',
      'float64',
      'int8',
      'int16',
      'int32',
      'int64',
      'large_string',
      'string',
      'time32[s]',
      'time64[us]',
      'timestamp[ms]',
      'timestamp[us]',
      'timestamp[us, UTC]',
      'uint8',
      'uint16',
      'uint32',
      'uint64',
    ]);
  });

  it('restores, adjusts, and persists workspace panel widths', async () => {
    localStorage.setItem('calc-flow-studio:panel-layout:v1', JSON.stringify({
      version: 1,
      toolbox: 300,
      inspector: 410,
      metrics: 360,
    }));
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const path = String(input);
        if (path.endsWith('/catalog')) return response(catalog);
      if (path.endsWith('/capabilities')) return response(capabilities);
        if (path.endsWith('/projects')) return response([]);
        throw new Error(`Unexpected request ${path}`);
      }),
    );
    const { container } = render(<App />);

    await waitForStudio();
    const shell = container.querySelector<HTMLElement>('.metric-workspace');
    expect(shell?.style.getPropertyValue('--toolbox-width')).toBe('300px');
    expect(shell?.style.getPropertyValue('--inspector-width')).toBe('410px');

    fireEvent.keyDown(screen.getByRole('separator', { name: '调整输入区宽度' }), {
      key: 'ArrowRight',
    });
    expect(shell?.style.getPropertyValue('--toolbox-width')).toBe('316px');
    await waitFor(() => expect(JSON.parse(
      localStorage.getItem('calc-flow-studio:panel-layout:v1') ?? '{}',
    )).toMatchObject({ version: 1, toolbox: 316, inspector: 410 }));
  });

  it('uses default workspace widths when saved layout JSON is corrupt', async () => {
    localStorage.setItem('calc-flow-studio:panel-layout:v1', '{bad json');
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const path = String(input);
        if (path.endsWith('/catalog')) return response(catalog);
      if (path.endsWith('/capabilities')) return response(capabilities);
        if (path.endsWith('/projects')) return response([]);
        throw new Error(`Unexpected request ${path}`);
      }),
    );
    const { container } = render(<App />);

    await waitForStudio();
    const shell = container.querySelector<HTMLElement>('.metric-workspace');
    expect(shell?.style.getPropertyValue('--toolbox-width')).toBe('232px');
    expect(shell?.style.getPropertyValue('--inspector-width')).toBe('330px');
  });

  it('maps external graph handles from configured ports without defaults', () => {
    const base = at(blankProject().graph.nodes);
    const source = {
      ...base,
      input_ports: [],
      output_ports: [{ name: 'rows', kind: 'table' as const, required: true, schema: [] }],
      operator: {
        kind: 'external' as const,
        provider: 'trusted',
        name: 'source',
        version: '1',
        options: {},
      },
    };
    const sink = {
      ...source,
      id: 'sink',
      input_ports: [{ name: 'rows', kind: 'table' as const, required: true, schema: [] }],
      output_ports: [],
      operator: { ...source.operator, name: 'sink' },
    };

    expect(flowNodeData(source)).toMatchObject({
      inputPorts: [],
      outputPorts: ['rows'],
    });
    expect(flowNodeData(sink)).toMatchObject({
      inputPorts: ['rows'],
      outputPorts: [],
    });
  });

  it('suppresses duplicate graph connections without mutating the project', () => {
    const project = blankProject();
    const connection = {
      source: 'source',
      target: 'calculate',
      sourceHandle: 'output',
      targetHandle: 'input',
    };

    const connected = connectProject(project, connection);
    const reconnected = connectProject(connected, connection);

    expect(project.graph.edges).toEqual([]);
    expect(reconnected.graph.edges).toEqual([
      {
        source_node: 'source',
        target_node: 'calculate',
        source_port: 'output',
        target_port: 'input',
      },
    ]);
  });

  it('loads the catalog and adds a DataFusion SQL node', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const path = String(input);
        if (path.endsWith('/catalog')) return response(catalog);
      if (path.endsWith('/capabilities')) return response(capabilities);
        if (path.endsWith('/projects')) return response([]);
        throw new Error(`Unexpected request ${path}`);
      }),
    );

    render(<App />);

    await waitForStudio();
    expect(screen.getByText('算子库')).toBeInTheDocument();
    expect(screen.queryByText(/pandas/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Array expression/i })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /DataFusion SQL/i }));

    expect(screen.getByLabelText('节点名称')).toHaveValue('DataFusion SQL 2');
    expect(screen.getByLabelText('DataFusion SQL')).toHaveTextContent('SELECT * FROM input');
  });

  it('offers the bounded Join factory only in stream mode with explicit limits', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const path = String(input);
        if (path.endsWith('/catalog')) return response(catalog);
        if (path.endsWith('/capabilities')) return response(capabilities);
        if (path.endsWith('/projects')) return response([]);
        throw new Error(`Unexpected request ${path}`);
      }),
    );

    render(<App />);

    await waitForStudio();
    expect(screen.queryByRole('button', { name: /时序关联/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /快照 SQL/i })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '流处理' }));
    fireEvent.click(screen.getByRole('button', { name: /快照 SQL/i }));
    expect(screen.getByLabelText('DataFusion SQL')).toHaveTextContent('SELECT * FROM input');
    expect(screen.getByLabelText('输入别名 1')).toHaveValue('input');
    fireEvent.click(screen.getByRole('button', { name: /时序关联/i }));

    expect(screen.getByLabelText('向前范围（微秒）')).toHaveValue(0);
    expect(screen.getByLabelText('每侧状态行数上限')).toHaveValue(100_000);
    expect(screen.getByLabelText('每侧状态字节上限')).toHaveValue(134_217_728);
    expect(screen.getByLabelText('每批输入匹配数上限')).toHaveValue(1_000_000);
  });

  it('persists a SQL alias rename across its schema port and incoming edge', async () => {
    const base = blankProject();
    const expression = at(base.graph.nodes);
    const loadedProject = {
      ...base,
      id: 'alias_project',
      name: 'Alias project',
      graph: {
        ...base.graph,
        nodes: [
          {
            id: 'join',
            operator: {
              kind: 'sql' as const,
              query: 'SELECT * FROM left JOIN right USING (id)',
              aliases: ['left', 'right'],
              udfs: [],
            },
            input_ports: [
              { name: 'left', kind: 'table' as const, required: true, schema: [] },
              {
                name: 'right',
                kind: 'table' as const,
                required: true,
                schema: [{ name: 'id', data_type: 'int64', nullable: false }],
              },
            ],
            output_ports: [],
            position: { x: 400, y: 100 },
          },
          { ...expression, id: 'left_branch', position: { x: 80, y: 40 } },
          { ...expression, id: 'right_branch', position: { x: 80, y: 220 } },
        ],
        edges: [
          {
            source_node: 'left_branch',
            source_port: 'output',
            target_node: 'join',
            target_port: 'left',
          },
          {
            source_node: 'right_branch',
            source_port: 'output',
            target_node: 'join',
            target_port: 'right',
          },
        ],
      },
    };
    const summaries = [{
      id: loadedProject.id,
      name: loadedProject.name,
      description: loadedProject.description,
      node_count: loadedProject.graph.nodes.length,
    }];
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path.endsWith('/catalog')) return response(catalog);
      if (path.endsWith('/capabilities')) return response(capabilities);
      if (path.endsWith('/projects') && !init?.method) return response(summaries);
      if (path.endsWith('/projects/alias_project') && !init?.method) {
        return response(loadedProject);
      }
      if (path.endsWith('/projects/alias_project') && init?.method === 'PUT') {
        return response(JSON.parse(String(init.body)));
      }
      throw new Error(`Unexpected request ${path}`);
    });
    vi.stubGlobal('fetch', withSession(fetchMock));
    render(<App />);

    const right = await screen.findByLabelText('输入别名 2');
    fireEvent.change(right, { target: { value: 'rhs' } });
    await waitFor(() => {
      expect(screen.getByLabelText('输入别名 2')).toHaveValue('rhs');
    });
    fireEvent.keyDown(screen.getByLabelText('输入别名 2'), { key: 'Enter' });
    expect(await screen.findByText('输入 · rhs')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => expect(
      fetchMock.mock.calls.some(([, init]) => init?.method === 'PUT'),
    ).toBe(true));
    const saveCall = fetchMock.mock.calls.find(([, init]) => init?.method === 'PUT');
    const saved = JSON.parse(String(saveCall?.[1]?.body));
    expect(saved.graph.nodes[0].operator.aliases).toEqual(['left', 'rhs']);
    expect(saved.graph.nodes[0].input_ports[1]).toEqual({
      name: 'rhs',
      kind: 'table',
      required: true,
      schema: [{ name: 'id', data_type: 'int64', nullable: false }],
    });
    expect(saved.graph.edges[1].target_port).toBe('rhs');
    expect(at(loadedProject.graph.nodes).operator).toMatchObject({
      aliases: ['left', 'right'],
    });
    expect(at(loadedProject.graph.edges, 1).target_port).toBe('right');
  });

  it('locates draft issues by submitted node order and disables old targets after an edit', async () => {
    const project = blankProject();
    const node = at(project.graph.nodes);
    project.graph.nodes = [{ ...node, id: 'z_last' }, { ...node, id: 'a_first' }];
    const { save } = stubProjectSaving([project], () => response({}));
    const validate = vi.spyOn(api, 'validateProject').mockResolvedValue({
      kind: 'invalid', valid: false, fingerprint: null,
      issues: [
        { code: 'bad', path: 'project.graph.nodes[1].operator.spec', message: 'bad node' },
        { code: 'bad', path: 'graph.nodes[5]', message: 'missing node' },
        { code: 'bad', path: 'graph.nodes[0]suffix', message: 'unknown path' },
      ],
    });
    render(<App />);
    await waitForStudio();
    fireEvent.click(screen.getByRole('button', { name: '流处理' }));
    fireEvent.click(screen.getByRole('button', { name: '仅校验草稿' }));
    const locate = await screen.findByRole('button', { name: '定位 a_first' });
    const [id, draft] = at(validate.mock.calls);
    expect(id).toBe(project.id);
    expect(draft).toMatchObject({ id, runtime: { mode: 'stream' }, data_sources: [] });
    expect(save).not.toHaveBeenCalled();
    expect(screen.getByText('graph.nodes[5] · missing node')).toBeVisible();
    expect(screen.getByText('graph.nodes[0]suffix · unknown path')).toBeVisible();
    expect(screen.queryByRole('button', { name: '定位 z_last' })).toBeNull();
    // A normalized save may reorder the canvas without a user edit.
    save.mockReturnValueOnce(response({
      ...draft, graph: { ...project.graph, nodes: [...project.graph.nodes].reverse() },
    }));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await screen.findByText('指标已保存');
    expect(locate).toBeEnabled();
    fireEvent.click(locate);
    expect(screen.getByLabelText('节点名称')).toHaveValue('a_first');
    fireEvent.click(screen.getByRole('button', { name: '删除节点' }));
    expect(screen.getByRole('button', { name: '定位 a_first' })).toBeDisabled();
  });

  it('ignores late validation of confirmed inputs after an editor change', async () => {
    stubProjectSaving([], () => response({}));
    let resolve!: (value: Awaited<ReturnType<typeof api.validateProject>>) => void;
    const validate = vi.spyOn(api, 'validateProject').mockImplementation(() =>
      new Promise((done) => { resolve = done; }));
    render(<App />);
    await waitForStudio();
    openSettings();
    commitDataSourceText('sample', '[{"a":4,"b":5}]');
    closeSettings();
    fireEvent.click(screen.getByRole('button', { name: '仅校验草稿' }));
    const [id, draft, signal] = at(validate.mock.calls);
    expect(draft?.id).toBe(id);
    expect(draft?.data_sources[0]?.data).toEqual([{ a: 4, b: 5 }]);
    fireEvent.change(screen.getByLabelText('计算表达式'), { target: { value: 'total = a * b' } });
    expect(signal?.aborted).toBe(true);
    await act(async () => resolve({ kind: 'invalid', valid: false, fingerprint: null,
      issues: [{ path: 'graph.nodes[0]', code: 'bad', message: 'late issue' }] }));
    fireEvent.click(screen.getByRole('button', { name: '校验信息' }));
    expect(screen.queryByText(/late issue/)).toBeNull();
    expect(screen.queryByText('校验失败')).toBeNull();
  });

  it('creates an unsaved draft before validating it', async () => {
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path.endsWith('/catalog')) return response(catalog);
      if (path.endsWith('/capabilities')) return response(capabilities);
      if (path.endsWith('/projects') && !init?.method) return response([]);
      if (path.endsWith('/projects') && init?.method === 'POST') {
        return response(
          JSON.parse(String(init.body)),
          201,
        );
      }
      if (path.includes('/projects/project_') && path.endsWith('/validate')) {
        return response({
          kind: 'valid',
          valid: true,
          issues: [],
          fingerprint: 'abc',
        });
      }
      throw new Error(`Unexpected request ${path}`);
    });
    vi.stubGlobal('fetch', withSession(fetchMock));
    render(<App />);
    await waitForStudio();

    fireEvent.click(screen.getByRole('button', { name: '校验' }));

    expect(await screen.findByText('计算图编译通过')).toBeInTheDocument();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(6));
    const createCall = fetchMock.mock.calls.find(
      ([path, init]) => String(path).endsWith('/projects') && init?.method === 'POST',
    );
    const created = JSON.parse(String(createCall?.[1]?.body));
    expect(created.format_version).toBe(3);
    expect(created.id).toMatch(/^project_[0-9a-f]{32}$/);
    expect(created.graph.nodes[0].operator.kind).toBe('expression');
  });

  it('persists every loaded batch source with the saved-source contract', async () => {
    const loadedProject = {
      ...blankProject(),
      id: 'two_source',
      name: 'Two source flow',
      data_sources: [
        {
          id: 'left',
          input: 'left_source',
          format: 'inline_json' as const,
          data: [{ id: 1, value: 2 }],
        },
        {
          id: 'right',
          input: 'right_source',
          format: 'csv' as const,
          data: 'id,adjustment\n1,10\n',
        },
      ],
    };
    const summaries = [
      {
        id: loadedProject.id,
        name: loadedProject.name,
        description: loadedProject.description,
        node_count: loadedProject.graph.nodes.length,
      },
    ];
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path.endsWith('/catalog')) return response(catalog);
      if (path.endsWith('/capabilities')) return response(capabilities);
      if (path.endsWith('/projects') && !init?.method) return response(summaries);
      if (path.endsWith('/projects/two_source') && !init?.method) {
        return response(loadedProject);
      }
      if (path.endsWith('/projects/two_source') && init?.method === 'PUT') {
        return response(JSON.parse(String(init.body)));
      }
      throw new Error(`Unexpected request ${path}`);
    });
    vi.stubGlobal('fetch', withSession(fetchMock));
    render(<App />);

    openSettings();
    await waitFor(() =>
      expect(screen.getByLabelText('数据源标识 1')).toHaveValue('left'),
    );
    expect(screen.getByLabelText('数据源标识 2')).toHaveValue('right');
    commitDataSourceText('left', '[{"id":1,"value":4}]');
    closeSettings();

    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(
          ([path, init]) =>
            String(path).endsWith('/projects/two_source') && init?.method === 'PUT',
        ),
      ).toBe(true),
    );
    const saveCall = fetchMock.mock.calls.find(
      ([path, init]) =>
        String(path).endsWith('/projects/two_source') && init?.method === 'PUT',
    );
    expect(JSON.parse(String(saveCall?.[1]?.body)).data_sources).toEqual([
      {
        id: 'left',
        input: 'left_source',
        format: 'inline_json',
        data: [{ id: 1, value: 4 }],
      },
      {
        id: 'right',
        input: 'right_source',
        format: 'csv',
        data: 'id,adjustment\n1,10\n',
      },
    ]);
  });

  it('starts a continuous job and rejects stale contract state', async () => {
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path.endsWith('/catalog')) return response(catalog);
      if (path.endsWith('/capabilities')) return response(capabilities);
      if (path.endsWith('/projects') && !init?.method) return response([]);
      if (path.endsWith('/projects') && init?.method === 'POST') {
        return response(JSON.parse(String(init.body)), 201);
      }
      if (path.endsWith('/jobs') && init?.method === 'POST') {
        const projectId = JSON.parse(String(init.body)).project_id;
        return response(
          {
            id: 'job_contract_error',
            project_id: projectId,
            status: 'pending',
            created_at: '2026-01-01T00:00:00Z',
            started_at: null,
            finished_at: null,
            error_code: null,
            reason_code: null,
            error: null,
          },
          202,
        );
      }
      if (path.endsWith('/jobs')) return response([]);
      if (path.endsWith('/outputs')) return response({ outputs: {} });
      if (path.endsWith('/jobs/job_contract_error')) {
        return response({
          id: 'job_contract_error',
          project_id: 'project_invalid',
          status: 'timed_out',
          created_at: '2026-01-01T00:00:00Z',
          started_at: null,
          finished_at: null,
          error_code: null,
          reason_code: null,
          error: null,
        });
      }
      throw new Error(`Unexpected request ${path}`);
    });
    vi.stubGlobal('fetch', withSession(fetchMock));
    vi.stubGlobal('EventSource', FakeEventSource);
    const { container } = render(<App />);

    await waitForStudio();
    fireEvent.click(screen.getByRole('button', { name: '流处理' }));
    fireEvent.click(screen.getByRole('button', { name: '启动任务' }));
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
    monitor();
    expect(container.querySelector('.status-pill')).toHaveTextContent('等待中');

    act(() => {
      at(FakeEventSource.instances).emit('state');
    });

    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(
      "job.status: expected 'pending' or 'running' or 'completed' or 'failed' or 'cancelled'",
    ));
    expect(container.querySelector('.status-pill')).not.toBeInTheDocument();
    expect(at(FakeEventSource.instances).close).toHaveBeenCalledOnce();
  });

  it.each(['retry', 'reload', 'missing'])('handles unsaved stream job recovery after a 503 (%s)', async (recovery) => {
    const project: ProjectDocument = {
      ...blankProject(),
      id: `market_value_${'a'.repeat(32)}`,
      name: 'Unsaved streaming example',
      runtime: { mode: 'stream', options: { checkpoint_interval_ms: 30_000, max_batch_bytes: 1024, max_batch_rows: 10 } },
      data_sources: [],
    };
    const job: JobResponse = {
      id: 'job_unsaved',
      project_id: project.id,
      status: 'running',
      created_at: '2026-01-01T00:00:00Z',
      started_at: '2026-01-01T00:00:01Z',
      finished_at: null,
      error_code: null,
      reason_code: null,
      error: null,
    };
    const key = 'calc-flow-studio:stream-example-run:v1';
    const remembered = JSON.stringify({ project, jobId: job.id, authoring: 'sql' });
    sessionStorage.setItem(key, remembered);
    const getJob = vi.fn()
      .mockImplementationOnce(() => response({ detail: 'Studio temporarily unavailable' }, 503))
      .mockImplementation(() => recovery === 'missing'
        ? response({ detail: 'Job not found' }, 404)
        : response(job));
    vi.stubGlobal('fetch', withSession(vi.fn((input: RequestInfo | URL) => {
      switch (String(input)) {
        case '/api/v3/catalog': return response(catalog);
        case '/api/v3/capabilities': return response(capabilities);
        case '/api/v3/projects': return response([]);
        case '/api/v3/jobs/job_unsaved': return getJob();
        case '/api/v3/jobs/job_unsaved/outputs': return response({ outputs: {} });
        default: throw new Error(`Unexpected request ${input}`);
      }
    })));
    vi.stubGlobal('EventSource', FakeEventSource);

    const { unmount } = render(<App />);
    await screen.findByText(/Studio temporarily unavailable/);
    expect(sessionStorage.getItem(key)).toBe(remembered);
    if (recovery === 'reload') {
      unmount();
      render(<App />);
    } else {
      fireEvent.click(screen.getByRole('button', { name: '重试恢复任务' }));
    }

    if (recovery === 'missing') {
      await waitFor(() => expect(sessionStorage.getItem(key)).toBeNull());
      expect(screen.queryByRole('button', { name: '重试恢复任务' })).toBeNull();
      expect(screen.queryByRole('button', { name: '取消任务' })).toBeNull();
      return;
    }
    expect(await screen.findByRole('button', { name: '取消任务' })).toBeEnabled();
    openManagement();
    expect(screen.getByLabelText('指标名称')).toHaveValue(project.name);
    expect(getJob).toHaveBeenCalledTimes(2);
  });

  it('restores an active job and keeps cancellation available during a graceful stop request', async () => {
    const project: ProjectDocument = {
      ...blankProject(), id: 'active_stream', name: 'Active stream',
      runtime: {
        mode: 'stream',
        options: { checkpoint_interval_ms: 30_000, max_batch_bytes: 64 * 1024 * 1024, max_batch_rows: 10_000 },
      },
      data_sources: [],
    };
    const running: JobResponse = {
      id: 'job_active', project_id: project.id, status: 'running',
      created_at: '2026-01-01T00:00:00Z', started_at: '2026-01-01T00:00:01Z',
      finished_at: null, error_code: null, reason_code: null, error: null,
    };
    let current: JobResponse = running;
    let finishShutdown!: (value: Response) => void;
    const shutdown = new Promise<Response>((resolve) => { finishShutdown = resolve; });
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const path = String(input);
      if (path.endsWith('/catalog')) return response(catalog);
      if (path.endsWith('/capabilities')) return response(capabilities);
      if (path.endsWith('/projects')) return response([
        { id: project.id, name: project.name, description: '', node_count: 1 },
      ]);
      if (path.endsWith(`/projects/${project.id}`)) return response(project);
      if (path.endsWith('/jobs')) return response([running]);
      if (path.endsWith('/job_active')) return response(current);
      if (path.endsWith('/shutdown')) return shutdown;
      if (path.endsWith('/cancel')) return response(running);
      if (path.endsWith('/outputs')) return response({ outputs: {} });
      throw new Error(`Unexpected request ${path}`);
    });
    vi.stubGlobal('fetch', withSession(fetchMock));
    vi.stubGlobal('EventSource', FakeEventSource);
    render(<App />);

    const cancel = await screen.findByRole('button', { name: '取消任务' });
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
    monitor();
    fireEvent.click(screen.getByRole('button', { name: '平稳停止' }));
    expect(screen.getByRole('button', { name: '平稳停止' })).toBeDisabled();
    expect(screen.getByRole('button', { name: /^取消$/ })).toBeEnabled();
    expect(cancel).toBeEnabled();
    fireEvent.click(cancel);
    expect(await screen.findByText('已请求取消')).toBeInTheDocument();
    const cancelling = screen.getAllByRole('button', { name: '取消中…' });
    expect(cancelling).toHaveLength(2);
    cancelling.forEach((button) => expect(button).toBeDisabled());

    current = { ...running, status: 'cancelled', finished_at: '2026-01-01T00:00:02Z' };
    act(() => { at(FakeEventSource.instances).emit('terminal'); });
    await waitFor(() => expect(screen.getAllByText('已取消', { exact: true })).toHaveLength(2));
    await act(async () => { finishShutdown(await response(running)); });
    expect(screen.getAllByText('已取消', { exact: true })).toHaveLength(2);
    expect(screen.getByRole('button', { name: '启动任务' })).toBeEnabled();
  });

  it('edits the default batch input after opening a saved stream project', async () => {
    const project: ProjectDocument = {
      ...blankProject(), id: 'saved_stream', data_sources: [],
      runtime: {
        mode: 'stream',
        options: { checkpoint_interval_ms: 30_000, max_batch_rows: 10, max_batch_bytes: 1024 },
      },
    };
    const { save } = stubProjectSaving([project], (draft) => response(draft));
    render(<App />);
    await screen.findByRole('button', { name: '启动任务' });
    fireEvent.click(screen.getByRole('button', { name: '批处理' }));
    openSettings();
    expect(screen.getByRole('button', { name: '编辑数据源 sample' })).toBeEnabled();
    expect(screen.getByLabelText('数据 1 预览')).toHaveTextContent('"a": 1');
    fireEvent.click(screen.getByRole('button', { name: '添加数据源' }));
    commitDataSourceText('sample', '[{"a":11,"b":22}]');
    commitDataSourceText('source_1', '[{"id":7}]');
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0]?.[0].data_sources).toMatchObject([
      { id: 'sample', data: [{ a: 11, b: 22 }] },
      { id: 'source_1', data: [{ id: 7 }] },
    ]);
  });

  it('discards pending file reads on mode change without clearing the new batch read', async () => {
    stubProjectSaving([blankProject()], (draft) => response(draft));
    render(<App />);
    await waitForStudio();
    const load = (file: File) => {
      openSettings();
      fireEvent.change(screen.getByLabelText('加载文件 1'), { target: { files: [file] } });
      closeSettings();
    };
    const save = screen.getByRole('button', { name: '保存' });
    const old = delayedTextFile('old.json');
    load(old.file);
    expect(save).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '流处理' }));
    fireEvent.click(screen.getByRole('button', { name: '批处理' }));
    expect(save).toBeEnabled();
    const current = delayedTextFile('new.json');
    load(current.file);
    await act(async () => old.resolve('[{"a":99}]'));
    expect(save).toBeDisabled();
    openSettings();
    expect(screen.getByLabelText('数据 1 预览')).not.toHaveTextContent('99');
    await act(async () => current.resolve('[{"a":3}]'));
    expect(save).toBeEnabled();
    expect(screen.getByLabelText('数据 1 预览')).toHaveTextContent('[{"a":3}]');
  });

  it('requires replacement data before saving an unsafe stored input in another format', async () => {
    const base = blankProject();
    const dataText = '[{"a":9007199254740993,"b":2}]';
    const project = { ...base, data_sources: [{ ...at(base.data_sources), data: JSON.parse(dataText) }] };
    const { save } = stubProjectSaving([project], (draft) => response(draft));
    render(<App />);
    await waitForStudio();
    openSettings();
    expect(screen.getByText(/安全整数/)).toBeVisible();
    fireEvent.change(screen.getByLabelText('格式 1'), { target: { value: 'json' } });
    const button = screen.getByRole('button', { name: '保存' });
    await act(async () => { fireEvent.click(button); });
    expect(save).not.toHaveBeenCalled();
    commitDataSourceText('sample', dataText);
    fireEvent.click(button);
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0]?.[0].data_sources[0]).toMatchObject({ format: 'json', data: dataText });
  });

  it('blocks every persistence action when a source draft is invalid', async () => {
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path.endsWith('/catalog')) return response(catalog);
      if (path.endsWith('/capabilities')) return response(capabilities);
      if (path.endsWith('/projects') && !init?.method) return response([]);
      throw new Error(`Unexpected request ${path}`);
    });
    vi.stubGlobal('fetch', withSession(fetchMock));
    render(<App />);

    openSettings();
    const edit = await screen.findByRole('button', {
      name: '编辑数据源 sample',
    });
    const invalidFile = {
      name: 'invalid.json',
      text: vi.fn().mockResolvedValue('[{'),
    } as unknown as File;
    fireEvent.change(screen.getByLabelText('加载文件 1'), {
      target: { files: [invalidFile] },
    });
    await waitFor(() =>
      expect(screen.getByLabelText('数据 1 预览')).toHaveTextContent('[{'),
    );

    const actions = [
      screen.getByRole('button', { name: '保存' }),
      screen.getByRole('button', { name: '校验' }),
    ];
    for (const action of actions) {
      fireEvent.click(action);
      expect(await screen.findByText('数据源 sample 的内嵌 JSON 格式无效'))
        .toBeInTheDocument();
      await waitFor(() => expect(action).toBeEnabled());
    }

    expect(edit).toHaveAttribute('aria-invalid', 'true');
    expect(
      fetchMock.mock.calls.filter(([path, init]) =>
        Boolean(init?.method)
        || /\/validate$|\/jobs$/.test(String(path)),
      ),
    ).toEqual([]);

    fireEvent.change(screen.getByLabelText('格式 1'), {
      target: { value: 'csv' },
    });
    expect(edit).toHaveAttribute('aria-invalid', 'false');
  });

  it('replaces committed source drafts when switching projects', async () => {
    const first = {
      ...blankProject(),
      id: 'first',
      name: 'First flow',
      data_sources: [
        {
          id: 'left',
          input: 'left_source',
          format: 'inline_json' as const,
          data: [{ value: 1 }],
        },
      ],
    };
    const second = {
      ...blankProject(),
      id: 'second',
      name: 'Second flow',
      data_sources: [
        {
          id: 'right',
          input: 'right_source',
          format: 'csv' as const,
          data: 'value\n2\n',
        },
      ],
    };
    const summaries = [first, second].map((item) => ({
      id: item.id,
      name: item.name,
      description: item.description,
      node_count: item.graph.nodes.length,
    }));
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const path = String(input);
        if (path.endsWith('/catalog')) return response(catalog);
      if (path.endsWith('/capabilities')) return response(capabilities);
        if (path.endsWith('/projects') && !init?.method) return response(summaries);
        if (path.endsWith('/projects/first')) return response(first);
        if (path.endsWith('/projects/second')) return response(second);
        throw new Error(`Unexpected request ${path}`);
      }),
    );
    render(<App />);

    openSettings();
    await waitFor(() =>
      expect(screen.getByLabelText('数据源标识 1')).toHaveValue('left'),
    );
    fireEvent.change(screen.getByLabelText('数据源标识 1'), {
      target: { value: 'edited-left' },
    });
    commitDataSourceText('edited-left', '[{"value":99}]');
    expect(screen.getByLabelText('数据 1 预览'))
      .toHaveTextContent('[{"value":99}]');

    closeSettings();
    openManagement();
    fireEvent.change(screen.getByLabelText('选择指标'), {
      target: { value: 'second' },
    });

    openSettings();
    await waitFor(() => {
      expect(screen.getByLabelText('数据源标识 1')).toHaveValue('right');
      expect(screen.getByLabelText('数据 1 预览')).toHaveTextContent('value 2');
    });
  });

  it('isolates a delayed file read from persistence and project replacement', async () => {
    const first = {
      ...blankProject(),
      id: 'first',
      name: 'First flow',
      data_sources: [
        {
          id: 'left',
          input: 'left_source',
          format: 'inline_json' as const,
          data: [{ value: 1 }],
        },
      ],
    };
    const second = {
      ...blankProject(),
      id: 'second',
      name: 'Second flow',
      data_sources: [
        {
          id: 'right',
          input: 'right_source',
          format: 'csv' as const,
          data: 'value\n2\n',
        },
      ],
    };
    const summaries = [first, second].map((item) => ({
      id: item.id,
      name: item.name,
      description: item.description,
      node_count: item.graph.nodes.length,
    }));
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path.endsWith('/catalog')) return response(catalog);
      if (path.endsWith('/capabilities')) return response(capabilities);
      if (path.endsWith('/projects') && !init?.method) return response(summaries);
      if (path.endsWith('/projects/first') && !init?.method) return response(first);
      if (path.endsWith('/projects/second') && !init?.method) return response(second);
      if (path.endsWith('/projects/first') && init?.method === 'PUT') {
        return response(JSON.parse(String(init.body)));
      }
      if (path.endsWith('/projects/second') && init?.method === 'PUT') {
        return response(JSON.parse(String(init.body)));
      }
      throw new Error(`Unexpected request ${path}`);
    });
    vi.stubGlobal('fetch', withSession(fetchMock));
    render(<App />);

    openSettings();
    await waitFor(() =>
      expect(screen.getByLabelText('数据源标识 1')).toHaveValue('left'),
    );
    const delayed = delayedTextFile('left.json');
    const fileInput = screen.getByLabelText('加载文件 1');
    const save = screen.getByRole('button', { name: '保存' });
    Object.defineProperty(fileInput, 'files', {
      configurable: true,
      value: [delayed.file],
    });
    fireEvent.change(fileInput);
    expect(save).toBeDisabled();
    expect(screen.getByRole('button', { name: '预览草稿' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '仅校验草稿' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '编辑数据源 left' }))
      .toBeDisabled();
    fireEvent.click(save);

    expect(
      fetchMock.mock.calls.some(([, init]) => init?.method === 'PUT'),
    ).toBe(false);

    closeSettings();
    openManagement();
    fireEvent.change(screen.getByLabelText('选择指标'), {
      target: { value: 'second' },
    });
    openSettings();
    await waitFor(() => {
      expect(screen.getByLabelText('数据源标识 1')).toHaveValue('right');
      expect(screen.getByLabelText('数据 1 预览')).toHaveTextContent('value 2');
      expect(screen.getByRole('button', { name: '编辑数据源 right' }))
        .toBeEnabled();
    });

    await act(async () => {
      delayed.resolve('[{"value":99}]');
      await Promise.resolve();
    });
    await waitFor(() => expect(save).toBeEnabled());
    expect(screen.getByLabelText('数据 1 预览')).toHaveTextContent('value 2');

    fireEvent.click(save);
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT'),
      ).toHaveLength(1),
    );
    const saveCall = fetchMock.mock.calls.find(
      ([path, init]) =>
        String(path).endsWith('/projects/second') && init?.method === 'PUT',
    );
    expect(JSON.parse(String(saveCall?.[1]?.body)).data_sources).toEqual(
      second.data_sources,
    );
  });

  it('keeps the newest same-source file when reads resolve in reverse', async () => {
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path.endsWith('/catalog')) return response(catalog);
      if (path.endsWith('/capabilities')) return response(capabilities);
      if (path.endsWith('/projects') && !init?.method) return response([]);
      if (path.endsWith('/projects') && init?.method === 'POST') {
        return response(JSON.parse(String(init.body)), 201);
      }
      throw new Error(`Unexpected request ${path}`);
    });
    vi.stubGlobal('fetch', withSession(fetchMock));
    render(<App />);

    openSettings();
    const edit = await screen.findByRole('button', {
      name: '编辑数据源 sample',
    });
    const first = delayedTextFile('first.json');
    const second = delayedTextFile('second.json');
    const fileInput = screen.getByLabelText('加载文件 1');
    const save = screen.getByRole('button', { name: '保存' });

    fireEvent.change(fileInput, { target: { files: [first.file] } });
    fireEvent.change(fileInput, { target: { files: [second.file] } });
    expect(save).toBeDisabled();

    await act(async () => {
      second.resolve('[{"value":2}]');
      await Promise.resolve();
    });
    expect(save).toBeDisabled();
    expect(edit).toBeDisabled();
    expect(screen.getByLabelText('数据 1 预览'))
      .toHaveTextContent('[{"value":2}]');

    await act(async () => {
      first.resolve('[{"value":1}]');
      await Promise.resolve();
    });
    await waitFor(() => expect(save).toBeEnabled());
    expect(edit).toBeEnabled();
    expect(screen.getByLabelText('数据 1 预览'))
      .toHaveTextContent('[{"value":2}]');

    fireEvent.click(save);
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST'),
      ).toHaveLength(1),
    );
    const createCall = fetchMock.mock.calls.find(
      ([path, init]) =>
        String(path).endsWith('/projects') && init?.method === 'POST',
    );
    expect(JSON.parse(String(createCall?.[1]?.body)).data_sources[0].data)
      .toEqual([{ value: 2 }]);
  });

  it('rejects a pending file result after its source format changes', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const path = String(input);
        if (path.endsWith('/catalog')) return response(catalog);
      if (path.endsWith('/capabilities')) return response(capabilities);
        if (path.endsWith('/projects')) return response([]);
        throw new Error(`Unexpected request ${path}`);
      }),
    );
    render(<App />);

    openSettings();
    const edit = await screen.findByRole('button', {
      name: '编辑数据源 sample',
    });
    const preview = screen.getByLabelText('数据 1 预览');
    const committedBefore = preview.textContent;
    const delayed = delayedTextFile('older.json');

    fireEvent.change(screen.getByLabelText('加载文件 1'), {
      target: { files: [delayed.file] },
    });
    expect(edit).toBeDisabled();

    fireEvent.change(screen.getByLabelText('格式 1'), {
      target: { value: 'csv' },
    });
    expect(screen.getByLabelText('格式 1')).toHaveValue('csv');
    fireEvent.change(screen.getByLabelText('格式 1'), {
      target: { value: 'inline_json' },
    });
    expect(screen.getByLabelText('格式 1')).toHaveValue('inline_json');

    await act(async () => {
      delayed.resolve('value\n99\n');
      await Promise.resolve();
    });

    await waitFor(() => expect(edit).toBeEnabled());
    expect(preview.textContent).toBe(committedBefore);
  });

  it('excludes a pending file read before a later confirmed manual edit', async () => {
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path.endsWith('/catalog')) return response(catalog);
      if (path.endsWith('/capabilities')) return response(capabilities);
      if (path.endsWith('/projects') && !init?.method) return response([]);
      if (path.endsWith('/projects') && init?.method === 'POST') {
        return response(JSON.parse(String(init.body)), 201);
      }
      throw new Error(`Unexpected request ${path}`);
    });
    vi.stubGlobal('fetch', withSession(fetchMock));
    render(<App />);

    openSettings();
    const edit = await screen.findByRole('button', {
      name: '编辑数据源 sample',
    });
    const delayed = delayedTextFile('older.json');
    const fileInput = screen.getByLabelText('加载文件 1');
    const save = screen.getByRole('button', { name: '保存' });

    fireEvent.change(fileInput, { target: { files: [delayed.file] } });
    expect(save).toBeDisabled();
    expect(edit).toBeDisabled();

    await act(async () => {
      delayed.resolve('[{"value":1}]');
      await Promise.resolve();
    });
    await waitFor(() => expect(save).toBeEnabled());
    expect(edit).toBeEnabled();
    expect(screen.getByLabelText('数据 1 预览'))
      .toHaveTextContent('[{"value":1}]');

    commitDataSourceText('sample', '[{"value":7}]');
    expect(screen.getByLabelText('数据 1 预览'))
      .toHaveTextContent('[{"value":7}]');

    fireEvent.click(save);
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST'),
      ).toHaveLength(1),
    );
    const createCall = fetchMock.mock.calls.find(
      ([path, init]) =>
        String(path).endsWith('/projects') && init?.method === 'POST',
    );
    expect(JSON.parse(String(createCall?.[1]?.body)).data_sources[0].data)
      .toEqual([{ value: 7 }]);
  });
});
