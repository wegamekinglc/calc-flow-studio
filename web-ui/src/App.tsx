import {
  ReactFlow,
  applyEdgeChanges,
  applyNodeChanges,
  type Connection,
  type Edge,
  type EdgeChange,
  type NodeChange,
  type NodeTypes,
  type ReactFlowInstance,
} from '@xyflow/react';
import { useCallback, useEffect, useMemo, useReducer, useRef, useState, type CSSProperties } from 'react';

import {
  ChartNoAxesCombined,
  ChevronDown,
  CheckCheck,
  CircleCheck,
  Save,
  Settings2,
  Play,
  Square,
  FileSearch,
  PanelRightOpen,
  LayoutGrid,
  Maximize,
  Plus,
  Minus,
  Scan,
  Map as MapIcon,
  X,
  Network,
} from 'lucide-react';
import { MetricSide, OutputDock, type DockTab } from './labs/MetricPanels';
import { projectName, statusName } from './labs/labels';
import { metricInputs, displayFlow } from './labs/metricGraph';
import { StudioNav, Modal } from './labs/Common';
import { DataLab } from './labs/DataLab';
import { ResultsLab } from './labs/ResultsLab';
import { bindSource, fromSource, newDraft, problem, sourceVersion, type Draft, type Header, type Lab } from './labs/model';
import { api, ApiContractError, ApiError } from './api/client';
import { AuthoringTabs, type AuthoringLanguage } from './components/AuthoringTabs';
import { CodeEditor } from './components/CodeEditor';
import { CalculationNode, type CalculationFlowNode, type FlowNodeData } from './components/CalculationNode';
import { BenchmarkComparison } from './components/BenchmarkComparison';
import { DataSourceEditor } from './components/DataSourceEditor';
import { FlowMiniMap } from './components/FlowMiniMap';
import { NodeInspector } from './components/NodeInspector';
import { inspectLoweredNode } from './components/projectInspectionModel';
import { PanelResizeHandle } from './components/PanelResizeHandle';
import { ProjectActions } from './components/ProjectActions';
import { ResultsPanel } from './components/ResultsPanel';
import { BatchResultsPanel } from './components/BatchResultsPanel';
import { StreamConfigEditor, RuntimeMode } from './components/StreamConfigEditor';
import {
  createDataSourceDrafts,
  materializeDataSources,
  nextDataSource,
  type DataSourceDraft,
  type DataSourceFormat,
} from './components/dataSourceEditorModel';
import { editSqlInputAliases } from './components/inputAliasEditorModel';
import { derivedInputNames, derivedOutputNames, lateOutputInUse, withProjectGraph } from './portNamesModel';
import { firstOf } from './types';
import { isJobActive } from './jobStatusModel';
import {
  PANEL_LIMITS,
  PANEL_RESIZE_HANDLE_WIDTH,
  clampWorkspaceLayout,
  useElementWidth,
  usePanelLayout,
} from './components/panelLayout';
import { useBusyAction } from './hooks/useBusyAction';
import { useJobEvents } from './hooks/useJobEvents';
import { useBatchPreview } from './hooks/useBatchPreview';
import { usePythonDraft } from './hooks/usePythonDraft';
import {
  blankProject,
  type CatalogResponse,
  type CapabilitiesResponse,
  type EditableProject,
  type JobEvent,
  type JobResponse,
  type NodeConfig,
  type ProjectDocument,
  type ProjectSummary,
  type RunResponse,
  type ValidationReport,
} from './types';

type FlowNode = CalculationFlowNode;
type NodeMeasurement = NonNullable<FlowNode['measured']>;
interface BatchRun {
  preview: RunResponse;
  draft: boolean;
  revision: number;
}

interface StreamExampleRun {
  project: ProjectDocument;
  jobId: string;
  authoring: AuthoringLanguage;
}

const nodeTypes: NodeTypes = { calculation: CalculationNode };
const PYTHON_COMPLETIONS = ['calculate', 'inputs', 'output', 'format'] as const;
const MARKET_VALUE_EXAMPLE_ID = /^market_value_[0-9a-f]{32}$/;
const STREAM_EXAMPLE_RUN = 'calc-flow-studio:stream-example-run:v1';

function readStreamExampleRun(): StreamExampleRun | null {
  try {
    const run: unknown = JSON.parse(sessionStorage.getItem(STREAM_EXAMPLE_RUN) ?? 'null');
    if (!run || typeof run !== 'object' || !('project' in run) || !('jobId' in run) || !('authoring' in run))
      return null;
    const { project: storedProject, jobId, authoring } = run;
    if (
      typeof jobId !== 'string' ||
      (authoring !== 'sql' && authoring !== 'python') ||
      !storedProject ||
      typeof storedProject !== 'object'
    )
      return null;
    const project = storedProject as Partial<ProjectDocument>;
    return project.format_version === 3 &&
      project.runtime?.mode === 'stream' &&
      typeof project.id === 'string' &&
      MARKET_VALUE_EXAMPLE_ID.test(project.id) &&
      Array.isArray(project.graph?.nodes) &&
      Array.isArray(project.graph.edges) &&
      Array.isArray(project.data_sources) &&
      Array.isArray(project.sources) &&
      Array.isArray(project.sinks)
      ? { project: project as ProjectDocument, jobId, authoring }
      : null;
  } catch {
    return null;
  }
}

function rememberStreamExampleRun(run: StreamExampleRun | null): void {
  try {
    if (run) sessionStorage.setItem(STREAM_EXAMPLE_RUN, JSON.stringify(run));
    else sessionStorage.removeItem(STREAM_EXAMPLE_RUN);
  } catch {
    // The current tab can still observe its job if browser storage is unavailable.
  }
}

export const ARROW_TYPES = [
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
] as const;
type EditableNodeKind = Extract<
  NodeConfig['operator']['kind'],
  'expression' | 'sql' | 'snapshot_sql' | 'stream_join'
>;
type ProjectUpdate = EditableProject | ((current: EditableProject) => EditableProject);
type SourceDraftUpdate = DataSourceDraft[] | ((current: DataSourceDraft[]) => DataSourceDraft[]);

const nextId = (kind: EditableNodeKind, nodes: readonly NodeConfig[], index = nodes.length + 1): string => {
  const candidate = `${kind}_${index}`;
  return nodes.some((node) => node.id === candidate) ? nextId(kind, nodes, index + 1) : candidate;
};

const makeNode = (kind: EditableNodeKind, nodes: readonly NodeConfig[]): NodeConfig => {
  const id = nextId(kind, nodes);
  const shared = {
    id,
    input_ports: [],
    output_ports: [],
    position: { x: 120 + nodes.length * 32, y: 100 + nodes.length * 36 },
  };
  if (kind === 'sql' || kind === 'snapshot_sql') {
    return {
      ...shared,
      operator: {
        kind,
        query: 'SELECT * FROM input',
        aliases: ['input'],
        udfs: [],
      },
    };
  }
  if (kind === 'stream_join') {
    return {
      ...shared,
      input_ports: [
        { name: 'left', kind: 'table', required: true, schema: [] },
        { name: 'right', kind: 'table', required: true, schema: [] },
      ],
      operator: {
        kind: 'stream_join',
        spec: {
          join_type: 'inner',
          left_keys: [],
          right_keys: [],
          left_event_time: '',
          right_event_time: '',
          bounds: { before_micros: 0, after_micros: 0 },
          limits: {
            max_state_rows_per_side: 100_000,
            max_state_bytes_per_side: 134_217_728,
            max_matches_per_input_batch: 1_000_000,
          },
          left_prefix: 'left',
          right_prefix: 'right',
        },
      },
    };
  }
  return {
    ...shared,
    operator: {
      kind: 'expression',
      expression: 'result = value + 1',
      select: [],
      filter: null,
      udfs: [],
    },
  };
};

export const flowNodeData = (node: NodeConfig): FlowNodeData => ({
  label: node.id,
  kind: node.operator.kind,
  inputPorts: derivedInputNames(node),
  outputPorts: derivedOutputNames(node),
});

export const connectProject = (project: EditableProject, connection: Connection): EditableProject => {
  if (!connection.source || !connection.target) return project;
  const edge = {
    source_node: connection.source,
    target_node: connection.target,
    source_port: connection.sourceHandle ?? 'output',
    target_port: connection.targetHandle ?? 'input',
  };
  const duplicate = project.graph.edges.some(
    (current) =>
      current.source_node === edge.source_node &&
      current.target_node === edge.target_node &&
      current.source_port === edge.source_port &&
      current.target_port === edge.target_port,
  );
  if (duplicate) return project;
  return withProjectGraph(project, {
    ...project.graph,
    edges: [...project.graph.edges, edge],
  });
};

const fileToBase64 = async (file: File): Promise<string> => {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(binary);
};

export default function App() {
  const [panel, setPanel] = useState<'project' | 'settings' | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [wide, setWide] = useState(false);
  const [map, setMap] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [dockTab, setDockTab] = useState<DockTab>('output');
  const [dirty, setDirty] = useState(false);
  const [message, setMessage] = useState('');
  useEffect(() => {
    if (!message) return;
    const timer = setTimeout(() => setMessage(''), 5500);
    return () => clearTimeout(timer);
  }, [message]);
  const [lab, setLab] = useState<Lab>('metric');
  const [focusSource, setFocusSource] = useState<Header | 'samples'>();
  const [sourceEdit, setSourceEdit] = useState<Draft>();
  const [initialOutput, setInitialOutput] = useState('');
  const navigate = (next: Lab, focus?: Header | 'samples', output = '') => {
    setMessage('');
    setPanel(null);
    setInitialOutput(output);
    setFocusSource(focus);
    setLab(next);
    if (window.scrollY) window.scrollTo(0, 0);
  };
  const { layout, setPanelWidth, resetPanelWidth } = usePanelLayout();
  const { ref: workspaceRef, width: workspaceWidth } = useElementWidth<HTMLElement>();
  const [catalog, setCatalog] = useState<CatalogResponse | null>(null);
  const [capabilities, setCapabilities] = useState<CapabilitiesResponse | null>(null);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [initializing, setInitializing] = useState(true);
  const [jobRecoveryFailed, setJobRecoveryFailed] = useState(false);
  const [jobRecoveryAttempt, setJobRecoveryAttempt] = useState(0);
  const [project, setProject] = useState<EditableProject>(() => blankProject());
  const [authoring, setAuthoring] = useState<AuthoringLanguage>('sql');
  const isMarketValueExample = MARKET_VALUE_EXAMPLE_ID.test(project.id);
  const pythonDraft = usePythonDraft(project.id, isMarketValueExample, authoring === 'python');
  const projectRef = useRef(project);
  const [sourceDrafts, setSourceDrafts] = useState<DataSourceDraft[]>(() =>
    createDataSourceDrafts(project.data_sources),
  );
  const sourceDraftsRef = useRef(sourceDrafts);
  const [persisted, setPersisted] = useState(false);
  const [selectedNodeId, setSelectedNodeId] = useState<string>('calculate');
  const [nodeMeasurements, setNodeMeasurements] = useState<ReadonlyMap<string, NodeMeasurement>>(
    () => new Map(),
  );
  const [checked, setValidation] = useState<{
    report: ValidationReport;
    draft?: { nodeIds: string[]; revision: number };
  } | null>(null);
  const draftRequest = useRef<AbortController | null>(null);
  useEffect(() => () => draftRequest.current?.abort(), []);
  const [job, setJob] = useState<JobResponse | null>(null);
  const [cancellingJobId, setCancellingJobId] = useState<string | null>(null);
  const [batchRun, setBatchRun] = useState<BatchRun | null>(null);
  const preview = batchRun?.preview ?? null;
  // Saving or validating unchanged inputs creates new objects without an editor change.
  const [revision, incrementRevision] = useReducer((value: number) => value + 1, 0);
  const outdated = checked?.draft !== undefined && checked.draft.revision !== revision;
  const validation = outdated ? null : checked?.report ?? null;
  const noteEdit = useCallback(() => {
    draftRequest.current?.abort();
    setValidation((previous) => previous?.draft && !previous.report.valid ? previous : null);
    incrementRevision();
    setDirty(true);
  }, []);
  const snapshotCurrent = batchRun?.revision === revision;
  const canvas = useRef<ReactFlowInstance<FlowNode, Edge> | null>(null);
  const [progress, setProgress] = useState<JobEvent | null>(null);
  const { busy, run } = useBusyAction(setMessage);

  const [pendingFileReadKeys, setPendingFileReadKeys] = useState<ReadonlySet<string>>(() => new Set());
  const pendingFileReadKeyCountsRef = useRef(new Map<string, number>());
  const fileReadTokensRef = useRef(new Map<string, symbol>());

  const updateSourceDrafts = useCallback((update: SourceDraftUpdate) => {
    const next = typeof update === 'function' ? update(sourceDraftsRef.current) : update;
    sourceDraftsRef.current = next;
    setSourceDrafts(next);
  }, []);

  const resetSourceDrafts = useCallback(
    (sources: EditableProject['data_sources']) => {
      fileReadTokensRef.current.clear();
      pendingFileReadKeyCountsRef.current.clear();
      setPendingFileReadKeys(new Set());
      updateSourceDrafts(createDataSourceDrafts(sources));
    },
    [updateSourceDrafts],
  );

  const refreshProjects = useCallback(async () => {
    const items = await api.projects();
    setProjects(items);
    return items;
  }, []);

  const replaceEditableProject = useCallback(
    (next: EditableProject, isPersisted: boolean, language: AuthoringLanguage = 'sql') => {
      draftRequest.current?.abort();
      if (projectRef.current.id !== next.id) {
        setNodeMeasurements(new Map());
        setJobRecoveryFailed(false);
        if (readStreamExampleRun()?.project.id !== next.id) rememberStreamExampleRun(null);
      }
      projectRef.current = next;
      setProject(next);
      setAuthoring(language);
      resetSourceDrafts(next.data_sources);
      setPersisted(isPersisted);
      setSelectedNodeId(
        next.graph.nodes.find((n) => n.id === 'mark_to_market')?.id ?? next.graph.nodes[0]?.id ?? '',
      );
      setDirty(false);
      setExpanded(false);
      setDockTab('output');
      setValidation(null);
      setJob(null);
      setCancellingJobId(null);
      setBatchRun(null);
      setProgress(null);
    },
    [resetSourceDrafts],
  );

  useEffect(() => {
    const controller = new AbortController();
    const initialProject = projectRef.current;
    const interrupted = () => controller.signal.aborted || projectRef.current !== initialProject;
    const initialize = async () => {
      let recoveringJob = false;
      try {
        const [loadedCatalog, loadedCapabilities, loadedProjects] = await Promise.all([
          api.catalog(controller.signal),
          api.capabilities(controller.signal),
          api.projects(controller.signal),
        ]);
        if (controller.signal.aborted) return;
        setCatalog(loadedCatalog);
        setCapabilities(loadedCapabilities);
        setProjects(loadedProjects);
        if (interrupted()) return;
        const remembered = readStreamExampleRun();
        if (remembered) {
          recoveringJob = true;
          const job = await api.job(remembered.jobId, controller.signal).catch((error: unknown) => {
            if (error instanceof ApiError && error.status === 404) return null;
            throw error;
          });
          if (interrupted()) return;
          if (job?.id === remembered.jobId && job.project_id === remembered.project.id) {
            const saved = loadedProjects.some((item) => item.id === remembered.project.id);
            const loaded = saved
              ? await api.project(remembered.project.id, controller.signal)
              : remembered.project;
            if (interrupted()) return;
            replaceEditableProject(loaded, saved, remembered.authoring);
            setJob(job);
            setJobRecoveryFailed(false);
            return;
          }
          rememberStreamExampleRun(null);
          setJobRecoveryFailed(false);
          recoveringJob = false;
        }
        const firstProject = firstOf(loadedProjects);
        if (firstProject !== undefined) {
          const loaded = await api.project(firstProject.id, controller.signal);
          if (interrupted()) return;
          replaceEditableProject(loaded, true);
        }
      } catch (error) {
        if (!interrupted()) {
          const detail = (error as Error).message;
          if (recoveringJob) setJobRecoveryFailed(true);
          setMessage(recoveringJob ? `无法恢复流式任务。 ${detail}` : detail);
        }
      } finally {
        if (!controller.signal.aborted) setInitializing(false);
      }
    };
    void initialize();
    return () => controller.abort();
  }, [jobRecoveryAttempt, replaceEditableProject]);

  const streamProjectId = persisted && project.runtime.mode === 'stream' ? project.id : null;
  useEffect(() => {
    if (!streamProjectId) return;
    const controller = new AbortController();
    void api
      .jobs(controller.signal)
      .then((jobs) => {
        if (controller.signal.aborted || projectRef.current.id !== streamProjectId) return;
        const latest = jobs
          .filter((item) => item.project_id === streamProjectId && isJobActive(item.status))
          .sort((left, right) => Date.parse(right.created_at) - Date.parse(left.created_at))[0];
        if (latest) setJob((current) => current ?? latest);
      })
      .catch((error: Error) => {
        if (!controller.signal.aborted && projectRef.current.id === streamProjectId) {
          setMessage((current) => current || error.message);
        }
      });
    return () => controller.abort();
  }, [streamProjectId]);

  const updateProject = useCallback(
    (update: ProjectUpdate) => {
      const next = typeof update === 'function' ? update(projectRef.current) : update;
      if (next !== projectRef.current) noteEdit();
      if (next.runtime.mode !== projectRef.current.runtime.mode) resetSourceDrafts(next.data_sources);
      projectRef.current = next;
      setProject(next);
    },
    [noteEdit, resetSourceDrafts],
  );

  const handleJobUpdate = useCallback((next: JobResponse) => {
    setJob((current) => (current?.id === next.id && isJobActive(current.status) ? next : current));
  }, []);

  const handleJobEvent = useCallback((event: JobEvent) => {
    // Missing aggregate time on a new progress sample supersedes the old reading.
    setProgress((current) => ({
      ...current,
      ...event,
      ...(event.type === 'progress' && { watermark: event.watermark }),
    }));
  }, []);

  const handleJobError = useCallback((error: Error) => {
    setJob(null);
    setProgress(null);
    setMessage(error.message);
  }, []);

  const activeJob = job !== null && isJobActive(job.status);
  const jobHistory = useJobEvents(job?.id ?? null, handleJobUpdate, handleJobEvent, handleJobError, activeJob);

  const observedPreviewId =
    preview?.status === 'pending' || preview?.status === 'running' ? preview.id : null;
  const handlePreviewUpdate = useCallback((next: RunResponse) => {
    setBatchRun((current) =>
      current?.preview.id === next.id &&
      current.preview.project_id === next.project_id &&
      (current.preview.status === 'pending' || current.preview.status === 'running')
        ? { ...current, preview: next }
        : current,
    );
  }, []);
  const handlePreviewError = useCallback((error: Error) => {
    setBatchRun(null);
    setMessage(error.message);
  }, []);
  useBatchPreview(observedPreviewId, handlePreviewUpdate, handlePreviewError);

  const flowNodes = useMemo<FlowNode[]>(
    () =>
      project.graph.nodes.map((node) => ({
        id: node.id,
        type: 'calculation',
        position: node.position ?? { x: 0, y: 0 },
        data: flowNodeData(node),
        className: `flow-node ${node.operator.kind}`,
        selected: selectedNodeId === node.id,
        measured: nodeMeasurements.get(node.id),
      })),
    [project.graph.nodes, selectedNodeId, nodeMeasurements],
  );

  const canvasIds = useMemo(() => new Set(project.graph.nodes.map((node) => node.id)), [project.graph.nodes]);

  const flowEdges = useMemo<Edge[]>(
    () =>
      project.graph.edges.map((edge, index) => ({
        id: `${edge.source_node}:${edge.source_port}-${edge.target_node}:${edge.target_port}-${index}`,
        source: edge.source_node,
        target: edge.target_node,
        sourceHandle: edge.source_port,
        targetHandle: edge.target_port,
        data: { sourcePort: edge.source_port, targetPort: edge.target_port },
        animated: true,
      })),
    [project.graph.edges],
  );

  const onNodesChange = useCallback(
    (changes: NodeChange<FlowNode>[]) => {
      if (projectRef.current.id !== project.id) return;
      const measurements = changes.flatMap((change) =>
        change.type === 'dimensions' && change.dimensions ? [[change.id, change.dimensions] as const] : [],
      );
      if (measurements.length) {
        setNodeMeasurements((current) => new Map([...current, ...measurements]));
      }
      const positionChanges = changes.filter((change) => change.type === 'position');
      if (!positionChanges.length) return;
      const changed = applyNodeChanges(positionChanges, flowNodes);
      const positions = new Map(changed.map((node) => [node.id, node.position]));
      updateProject((current) => ({
        ...current,
        graph: {
          ...current.graph,
          nodes: current.graph.nodes.map((node) => ({
            ...node,
            position: positions.get(node.id) ?? node.position,
          })),
        },
      }));
    },
    [flowNodes, project.id, updateProject],
  );

  const onEdgesChange = useCallback(
    (changes: EdgeChange<Edge>[]) => {
      const structuralChanges = changes.filter((change) => change.type === 'remove');
      if (!structuralChanges.length) return;
      if (!structuralChanges.some((c) => flowEdges.some((e) => e.id === c.id))) return;
      const changed = applyEdgeChanges(structuralChanges, flowEdges);
      updateProject((current) =>
        withProjectGraph(current, {
          ...current.graph,
          edges: changed.map((edge) => ({
            source_node: edge.source,
            target_node: edge.target,
            source_port: String(edge.data?.sourcePort ?? edge.sourceHandle ?? 'output'),
            target_port: String(edge.data?.targetPort ?? edge.targetHandle ?? 'input'),
          })),
        }),
      );
    },
    [flowEdges, updateProject],
  );

  const onConnect = useCallback(
    (connection: Connection) => {
      updateProject((current) => connectProject(current, connection));
    },
    [updateProject],
  );

  const selectedNode = project.graph.nodes.find((node) => node.id === selectedNodeId) ?? null;

  const persistProject = async (
    nextProject: EditableProject,
    action: 'save' | 'execute',
  ): Promise<ProjectDocument> => {
    const saved = persisted ? await api.saveProject(nextProject) : await api.createProject(nextProject);
    if (authoring === 'python' && action === 'execute') {
      replaceEditableProject(saved, true, authoring);
    } else {
      if (authoring === 'python') {
        // A Python build can replace the entire SQL canvas and its bindings.
        noteEdit();
        resetSourceDrafts(saved.data_sources);
        setValidation(null);
      }
      projectRef.current = saved;
      setProject(saved);
      setPersisted(true);
    }
    setDirty(false);
    await refreshProjects();
    return saved;
  };

  const buildProject = async (prepared: EditableProject): Promise<EditableProject> => {
    if (authoring !== 'python') return prepared;
    if (pythonDraft.source === null) throw new Error('无法获取 Python 示例源码');
    const executable = await api.compilePython(pythonDraft.source, prepared);
    if (executable.id !== prepared.id || executable.runtime.mode !== prepared.runtime.mode) {
      throw new ApiContractError('Python 构建返回的指标或运行模式与请求不一致');
    }
    return executable;
  };

  const prepareForExecution = async (
    prepared: EditableProject,
    previewDraft = false,
  ): Promise<{ id: string; draft?: ProjectDocument }> => {
    const inline = previewDraft || (isMarketValueExample && !persisted);
    const executable = await buildProject(prepared);
    if (inline) {
      if (authoring === 'python') replaceEditableProject(executable, persisted, authoring);
      return { id: executable.id, draft: executable };
    }
    return { id: (await persistProject(executable, 'execute')).id };
  };

  const confirmedProject = (): EditableProject | null => {
    if (projectRef.current.runtime.mode === 'stream') {
      return { ...projectRef.current, data_sources: [] };
    }
    if (pendingFileReadKeyCountsRef.current.size > 0) {
      setMessage('数据源文件仍在加载');
      return null;
    }
    const materialized = materializeDataSources(projectRef.current.data_sources, sourceDraftsRef.current);
    updateSourceDrafts(materialized.drafts);
    if (!materialized.ok) {
      setMessage(materialized.message);
      return null;
    }
    return { ...projectRef.current, data_sources: materialized.sources };
  };

  const prepareProject = (): EditableProject | null => {
    const prepared = confirmedProject();
    if (!prepared) return null;
    projectRef.current = prepared;
    setProject(prepared);
    return prepared;
  };

  const save = () =>
    run(async () => {
      const prepared = prepareProject();
      if (!prepared) return;
      const executable = await buildProject(prepared);
      await persistProject(executable, 'save');
      setMessage('指标已保存');
    });

  const validate = (draftOnly = false) =>
    run(async () => {
      const prepared = draftOnly ? confirmedProject() : prepareProject();
      if (!prepared) return;
      const controller = draftOnly ? new AbortController() : null;
      draftRequest.current = controller;
      const snapshot = draftOnly ? { nodeIds: prepared.graph.nodes.map((node) => node.id), revision } : undefined;
      setValidation(null);
      try {
        // The client serializes the confirmed inputs before awaiting the launch token.
        const { id, draft } = draftOnly
          ? { id: prepared.id, draft: prepared }
          : await prepareForExecution(prepared);
        const report = await api.validateProject(id, draft, controller?.signal);
        if (controller?.signal.aborted) return;
        setValidation({ report, draft: snapshot });
        setDockTab('validation');
        setMessage(report.valid ? '计算图编译通过' : '校验失败');
      } catch (error) {
        if (!controller?.signal.aborted) throw error;
      } finally {
        if (draftRequest.current === controller) draftRequest.current = null;
      }
    });

  const runBatch = (previewDraft = false) =>
    run(async () => {
      const prepared = prepareProject();
      if (prepared?.runtime.mode !== 'batch') return;
      const { id, draft } = await prepareForExecution(prepared, previewDraft);
      const submitted = await api.startPreview(id, draft);
      if (submitted.project_id !== id) throw new ApiContractError('预览返回的指标与请求不一致');
      setDockTab(previewDraft ? 'monitor' : 'output');
      setBatchRun({ preview: submitted, draft: !!draft, revision });
      setMessage('批处理已启动');
    });

  const cancelBatch = () =>
    run(async () => {
      if (preview) handlePreviewUpdate(await api.cancelPreview(preview.id));
    });

  const startJob = () => {
    setMessage('');
    void run(async () => {
      const prepared = prepareProject();
      if (!prepared) return;
      if (prepared.runtime.mode !== 'stream') {
        setMessage('请先切换到流处理模式');
        return;
      }
      const { id, draft } = await prepareForExecution(prepared);
      const submitted = await api.startJob(id, draft);
      if (draft) rememberStreamExampleRun({ project: draft, jobId: submitted.id, authoring });
      setProgress(null);
      setDockTab('output');
      setJob(submitted);
      setMessage('流式任务已启动');
    });
  };

  const checkpointJob = () => {
    if (!job) return;
    void run(async () => {
      handleJobUpdate(await api.checkpointJob(job.id));
      setMessage('已请求检查点');
    });
  };

  const shutdownJob = () => {
    if (!job) return;
    void run(async () => {
      handleJobUpdate(await api.shutdownJob(job.id));
      setMessage('已请求平稳停止');
    });
  };

  const addDataSource = () => {
    const source = nextDataSource(project.data_sources);
    updateProject((current) => ({
      ...current,
      data_sources: [...current.data_sources, source],
    }));
    updateSourceDrafts((current) => [...current, ...createDataSourceDrafts([source])]);
  };

  const removeDataSource = (index: number) => {
    const draftKey = sourceDraftsRef.current[index]?.key;
    if (draftKey) fileReadTokensRef.current.delete(draftKey);
    updateProject((current) => ({
      ...current,
      data_sources: current.data_sources.filter((_, currentIndex) => currentIndex !== index),
    }));
    updateSourceDrafts((current) => current.filter((_, currentIndex) => currentIndex !== index));
  };

  const updateDataSourceField = (index: number, field: 'id' | 'input' | 'format', value: string) => {
    const draftKey = sourceDraftsRef.current[index]?.key;
    updateProject((current) => ({
      ...current,
      data_sources: current.data_sources.map((source, currentIndex) =>
        currentIndex === index
          ? {
              ...source,
              [field]: field === 'format' ? (value as DataSourceFormat) : value,
            }
          : source,
      ),
    }));
    if (field === 'format') {
      if (draftKey) fileReadTokensRef.current.delete(draftKey);
      updateSourceDrafts((current) =>
        current.map((draft, currentIndex) =>
          currentIndex === index && draft.dataText !== null ? { ...draft, error: null } : draft,
        ),
      );
    }
  };

  const updateDataSourceData = (index: number, dataText: string, invalidateFileRead = true) => {
    const draftKey = sourceDraftsRef.current[index]?.key;
    noteEdit();
    if (invalidateFileRead && draftKey) {
      fileReadTokensRef.current.delete(draftKey);
    }
    updateSourceDrafts((current) =>
      current.map((draft, currentIndex) =>
        currentIndex === index ? { ...draft, dataText, error: null } : draft,
      ),
    );
  };

  const importParquetSource = (key: string, input: string, data: string) => {
    const index = sourceDraftsRef.current.findIndex((draft) => draft.key === key);
    if (index < 0 || projectRef.current.runtime.mode !== 'batch') return;
    updateProject((current) => ({
      ...current,
      data_sources: current.data_sources.map((source, currentIndex) =>
        currentIndex === index ? { ...source, input, format: 'arrow_ipc', data } : source,
      ),
    }));
    updateDataSourceData(index, data);
  };

  const loadDataSourceFile = async (index: number, file: File) => {
    const draftKey = sourceDraftsRef.current[index]?.key;
    const format = projectRef.current.data_sources[index]?.format;
    if (!draftKey || !format) return;
    const fileReadToken = Symbol(draftKey);
    fileReadTokensRef.current.set(draftKey, fileReadToken);

    const currentTargetIndex = (): number => {
      const currentIndex = sourceDraftsRef.current.findIndex((draft) => draft.key === draftKey);
      return currentIndex >= 0 &&
        projectRef.current.data_sources[currentIndex]?.format === format &&
        fileReadTokensRef.current.get(draftKey) === fileReadToken
        ? currentIndex
        : -1;
    };

    const keyCounts = pendingFileReadKeyCountsRef.current;
    keyCounts.set(draftKey, (keyCounts.get(draftKey) ?? 0) + 1);
    setPendingFileReadKeys(new Set(keyCounts.keys()));
    try {
      const dataText = format === 'arrow_ipc' ? await fileToBase64(file) : await file.text();
      const currentIndex = currentTargetIndex();
      if (currentIndex >= 0) {
        updateDataSourceData(currentIndex, dataText, false);
      }
    } catch (error) {
      if (currentTargetIndex() >= 0) setMessage((error as Error).message);
    } finally {
      if (fileReadTokensRef.current.get(draftKey) === fileReadToken) {
        fileReadTokensRef.current.delete(draftKey);
      }
      const count = keyCounts.get(draftKey);
      if (count !== undefined) {
        if (count > 1) keyCounts.set(draftKey, count - 1);
        else keyCounts.delete(draftKey);
        setPendingFileReadKeys(new Set(keyCounts.keys()));
      }
    }
  };

  const cancelJob = async () => {
    if (!job || !isJobActive(job.status) || cancellingJobId === job.id) return;
    const id = job.id;
    setCancellingJobId(id);
    try {
      const next = await api.cancelJob(id);
      handleJobUpdate(next);
      if (projectRef.current.id !== job.project_id) return;
      setMessage(isJobActive(next.status) ? '已请求取消' : `任务${statusName(next.status)}`);
    } catch (error) {
      setCancellingJobId((current) => (current === id ? null : current));
      if (projectRef.current.id === job.project_id) setMessage((error as Error).message);
    }
  };

  const newProject = () => {
    const fresh = blankProject();
    replaceEditableProject(fresh, false);
    setMessage('');
  };

  const loadMarketValueExample = (mode: ProjectDocument['runtime']['mode'], preservePythonDraft = false) =>
    run(async () => {
      const draft = await api.marketValueExample(mode);
      if (preservePythonDraft) pythonDraft.copyEditedDraft(draft.id);
      replaceEditableProject(draft, false, preservePythonDraft ? authoring : 'sql');
      if (lab === 'data') navigate('metric');
      setMessage('示例已加载');
    });

  const importProject = async (file: File) => {
    const extension = file.name.toLowerCase().split('.').pop();
    const format =
      extension === 'yaml' || extension === 'yml' ? 'yaml' : extension === 'json' ? 'json' : null;
    if (!format) {
      setMessage('请选择 .json、.yaml 或 .yml 指标文件');
      return;
    }
    void run(async () => {
      const document = await file.text();
      let imported: ProjectDocument;
      try {
        imported = await api.importProject(document, format);
      } catch (error) {
        if (
          !(error instanceof Error) ||
          !('status' in error) ||
          error.status !== 409 ||
          !window.confirm('确定用导入内容覆盖现有指标吗？')
        ) {
          throw error;
        }
        imported = await api.importProject(document, format, true);
      }
      replaceEditableProject(imported, true);
      await refreshProjects();
      setMessage('指标已导入');
    });
  };

  const exportProject = (format: 'json' | 'yaml') => {
    if (!persisted) return;
    void run(async () => {
      const exported = await api.exportProject(project.id, format);
      const url = URL.createObjectURL(
        new Blob([exported.document], {
          type: format === 'json' ? 'application/json' : 'application/yaml',
        }),
      );
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = exported.filename ?? `${project.id}.${format}`;
      anchor.click();
      URL.revokeObjectURL(url);
      setMessage(`指标已导出为 ${format.toUpperCase()}`);
    });
  };

  const deleteProject = () => {
    if (!persisted || !window.confirm(`确定删除指标「${projectName(project.name)}」吗？`)) return;
    void run(async () => {
      await api.deleteProject(project.id);
      pythonDraft.discard();
      const remaining = await refreshProjects();
      const nextProject = firstOf(remaining);
      if (nextProject !== undefined) await loadProject(nextProject.id);
      else newProject();
      setMessage('指标已删除');
    });
  };

  const addNode = (kind: EditableNodeKind) => {
    const node = makeNode(kind, project.graph.nodes);
    updateProject((current) =>
      withProjectGraph(current, {
        ...current.graph,
        nodes: [...current.graph.nodes, node],
      }),
    );
    setCollapsed(false);
    setExpanded(true);
    setSelectedNodeId(node.id);
  };

  const updateNode = (node: NodeConfig) => {
    updateProject((current) =>
      withProjectGraph(current, {
        ...current.graph,
        nodes: current.graph.nodes.map((item) => (item.id === node.id ? node : item)),
      }),
    );
  };

  const deleteSelectedNode = () => {
    if (!selectedNode) return;
    setNodeMeasurements((current) => new Map([...current].filter(([id]) => id !== selectedNode.id)));
    const nodes = project.graph.nodes.filter((node) => node.id !== selectedNode.id);
    updateProject((current) =>
      withProjectGraph(current, {
        ...current.graph,
        nodes: current.graph.nodes.filter((node) => node.id !== selectedNode.id),
        edges: current.graph.edges.filter(
          (edge) => edge.source_node !== selectedNode.id && edge.target_node !== selectedNode.id,
        ),
      }),
    );
    setSelectedNodeId(nodes[0]?.id ?? '');
  };

  const loadProject = async (id: string) => {
    if (!id) {
      newProject();
      return;
    }
    const loaded = await api.project(id);
    replaceEditableProject(loaded, true);
  };

  const persistenceBusy = busy || pendingFileReadKeys.size > 0;
  const cancellingJob = activeJob && job.id === cancellingJobId;
  const buildBlocked =
    initializing || persistenceBusy || (authoring === 'python' && pythonDraft.source === null);
  const workspaceLayout = useMemo(
    () => (workspaceWidth > 0 ? clampWorkspaceLayout(layout, workspaceWidth) : layout),
    [layout, workspaceWidth],
  );
  useEffect(() => {
    if (workspaceWidth <= 0) return;
    if (workspaceLayout.toolbox !== layout.toolbox) {
      setPanelWidth('toolbox', workspaceLayout.toolbox);
    }
    if (workspaceLayout.inspector !== layout.inspector) {
      setPanelWidth('inspector', workspaceLayout.inspector);
    }
  }, [layout, setPanelWidth, workspaceLayout, workspaceWidth]);
  const toolboxMaximum =
    workspaceWidth > 0
      ? Math.min(
          PANEL_LIMITS.toolbox.max,
          Math.max(
            PANEL_LIMITS.toolbox.min,
            workspaceWidth -
              PANEL_LIMITS.canvasMin -
              2 * PANEL_RESIZE_HANDLE_WIDTH -
              workspaceLayout.inspector,
          ),
        )
      : PANEL_LIMITS.toolbox.max;
  const inspectorMaximum =
    workspaceWidth > 0
      ? Math.min(
          PANEL_LIMITS.inspector.max,
          Math.max(
            PANEL_LIMITS.inspector.min,
            workspaceWidth - PANEL_LIMITS.canvasMin - 2 * PANEL_RESIZE_HANDLE_WIDTH - workspaceLayout.toolbox,
          ),
        )
      : PANEL_LIMITS.inspector.max;
  const studioStyle = {
    '--toolbox-width': `${workspaceLayout.toolbox}px`,
    '--inspector-width': `${workspaceLayout.inspector}px`,
  } as CSSProperties;

  const executionId = project.runtime.mode === 'stream' ? job?.id : preview?.id;

  const inputs = useMemo(() => metricInputs(project), [project]);
  const { picture, wires, summary, compact } = useMemo(
    () => displayFlow(project, flowNodes, flowEdges, inputs, expanded, selectedNodeId, nodeMeasurements),
    [project, flowNodes, flowEdges, inputs, expanded, selectedNodeId, nodeMeasurements],
  );
  const focusNode = (id: string) => {
    setWide(false);
    setCollapsed(false);
    if (!picture.some((n) => n.id === id)) setExpanded(true);
    setAuthoring('sql');
    setSelectedNodeId(id);
    requestAnimationFrame(
      () => void canvas.current?.fitView({ nodes: [{ id }], maxZoom: 1.15, duration: 220 }),
    );
  };
  const fit = () =>
    requestAnimationFrame(
      () => void canvas.current?.fitView({ padding: 0.12, maxZoom: 1.15, duration: 200 }),
    );
  const hideDock = wide || collapsed;
  const modeProps = {
    project,
    connectors: capabilities?.runtime.connectors ?? [],
    onChange: updateProject,
    runtimeBusy: busy || activeJob,
    editingDisabled: busy,
    exampleModeSwitch: isMarketValueExample
      ? {
          disabled: persistenceBusy || activeJob || observedPreviewId !== null,
          onChange: (mode: ProjectDocument['runtime']['mode']) => void loadMarketValueExample(mode, true),
        }
      : undefined,
  };
  return (
    <>
      <StudioNav lab={lab} onSelect={navigate} />
      {message && (
        <div id="toast" className="show" role="status" onClick={() => setMessage('')}>
          {message}
        </div>
      )}
      {(lab === 'data' || sourceEdit) && (
        <div hidden={lab !== 'data'}>
          <DataLab
            editing={sourceEdit}
            setEditing={setSourceEdit}
            project={project}
            types={ARROW_TYPES}
            focus={focusSource}
            onExample={(mode) => void loadMarketValueExample(mode)}
            disabled={initializing || persistenceBusy || activeJob || observedPreviewId !== null}
            onOpen={(id) =>
              void run(async () => {
                await loadProject(id);
                navigate('metric');
              })
            }
            onCopy={(i) => {
              const source = prepareProject()?.data_sources[i];
              if (!source) return null;
              const format =
                source.format === 'arrow_ipc' || source.format === 'csv' ? source.format : 'json';
              return {
                ...newDraft(),
                key: source.id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40),
                name: source.id,
                kind: format === 'arrow_ipc' ? 'file' : 'table',
                format,
                origin: format === 'arrow_ipc' ? source.id : '',
                content: typeof source.data === 'string' ? source.data : JSON.stringify(source.data),
              };
            }}
            onUse={(source, port) => {
              try {
                if (port) {
                  const current = prepareProject();
                  if (!current) return;
                  const next = bindSource(current, source, port);
                  updateProject(next);
                  resetSourceDrafts(next.data_sources);
                } else {
                  replaceEditableProject(fromSource(source), false);
                }
                navigate('metric');
                setMessage(source.definition.name + ' · ' + sourceVersion(source.version) + ' 已绑定');
              } catch (error) {
                setMessage(problem(error));
              }
            }}
          />
        </div>
      )}
      {lab === 'results' && (
        <ResultsLab
          initial={executionId}
          initialOutput={initialOutput}
          currentProject={project.id}
          onSource={(source) => navigate('data', source)}
          onLocate={(id) => {
            navigate('metric');
            if (!id) return;
            if (!canvasIds.has(id)) {
              setMessage('当前草稿中已没有这个节点');
              return;
            }
            focusNode(id);
          }}
        />
      )}

      <div className="metric-root" hidden={lab !== 'metric'}>
        <main className="metric-workspace" style={studioStyle}>
          <header className="bar spread">
            <div className="flex">
              <button
                className="titlebtn"
                aria-label={'管理指标 ' + projectName(project.name)}
                aria-haspopup="dialog"
                onClick={() => setPanel('project')}
              >
                <ChartNoAxesCombined />
                <span className="truncate">{projectName(project.name)}</span>
                <ChevronDown />
              </button>
              <span className="rule" />
              <RuntimeMode {...modeProps} />
              <span className="row muted sm">
                {persisted && !dirty ? (
                  <>
                    <CheckCheck />
                    已保存
                  </>
                ) : dirty ? (
                  '未保存'
                ) : (
                  '草稿'
                )}
              </span>
            </div>
            <div className="actions">
              {jobRecoveryFailed && (
                <button
                  className="ghost-button topbar-control"
                  type="button"
                  disabled={initializing || busy}
                  onClick={() => {
                    setInitializing(true);
                    setMessage('');
                    setJobRecoveryAttempt((attempt) => attempt + 1);
                  }}
                >
                  重试恢复任务
                </button>
              )}

              <button className="bare" disabled={buildBlocked} onClick={() => void save()}>
                <Save />
                保存
              </button>
              <button
                className="bare"
                disabled={
                  buildBlocked || (authoring === 'python' && (activeJob || observedPreviewId !== null))
                }
                onClick={() => void validate()}
              >
                <CircleCheck />
                {authoring === 'python' ? '构建并校验' : '校验'}
              </button>
              {authoring === 'sql' && (
                <button className="bare" disabled={buildBlocked} onClick={() => void validate(true)}>
                  仅校验草稿
                </button>
              )}
              {project.runtime.mode === 'batch' && (!isMarketValueExample || persisted) && (
                <button
                  className="bare"
                  title="预览草稿"
                  aria-label="预览草稿"
                  disabled={buildBlocked || observedPreviewId !== null}
                  onClick={() => void runBatch(true)}
                >
                  <FileSearch />
                </button>
              )}
              <span className="rule" />
              <button className="btn" onClick={() => setPanel('settings')}>
                <Settings2 />
                运行配置
              </button>
              {activeJob ? (
                <button className="btn error" disabled={cancellingJob} onClick={() => void cancelJob()}>
                  <Square />
                  {cancellingJob ? '取消中…' : '取消任务'}
                </button>
              ) : observedPreviewId ? (
                <button className="btn error" disabled={busy} onClick={() => void cancelBatch()}>
                  <Square />
                  取消批处理
                </button>
              ) : (
                <button
                  className="btn primary"
                  disabled={buildBlocked}
                  onClick={() => (project.runtime.mode === 'batch' ? void runBatch() : startJob())}
                >
                  <Play />
                  {authoring === 'python' ? '构建并' : ''}
                  {project.runtime.mode === 'batch' ? '运行批处理' : '启动任务'}
                </button>
              )}
            </div>
          </header>
          {panel === 'project' && (
            <Modal title="指标管理" className="project-dialog" onClose={() => setPanel(null)}>
              <div className="project-switcher">
                <label>
                  选择指标
                  <select
                    aria-label="选择指标"
                    disabled={busy}
                    value={persisted && projects.some((item) => item.id === project.id) ? project.id : ''}
                    onChange={(event) => {
                      const id = event.target.value;
                      setPanel(null);
                      void run(() => loadProject(id));
                    }}
                  >
                    <option value="">未保存的指标</option>
                    {projects.map((item) => (
                      <option value={item.id} key={item.id}>
                        {projectName(item.name)}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  指标名称
                  <input
                    aria-label="指标名称"
                    value={project.name}
                    disabled={busy}
                    onChange={(event) => {
                      const name = event.target.value;
                      updateProject((current) => ({ ...current, name }));
                    }}
                  />
                </label>
              </div>
              <div className="project-options">
                <ProjectActions
                  persisted={persisted}
                  compareProjectId={persisted ? project.id : undefined}
                  busy={busy}
                  examplesReady={!initializing}
                  onNew={() => {
                    setPanel(null);
                    newProject();
                  }}
                  onLoadExample={(mode) => {
                    setPanel(null);
                    void loadMarketValueExample(mode);
                  }}
                  onImport={(file) => {
                    setPanel(null);
                    void importProject(file);
                  }}
                  onExport={(format) => void exportProject(format)}
                  onDelete={() => {
                    setPanel(null);
                    void deleteProject();
                  }}
                />
              </div>
            </Modal>
          )}
          {panel === 'settings' && (
            <Modal
              title="运行配置"
              className="run-config"
              onClose={() => setPanel(null)}
              actions={
                <button className="btn primary" onClick={() => setPanel(null)}>
                  完成
                </button>
              }
            >
              <StreamConfigEditor {...modeProps} />
              {project.runtime.mode === 'batch' && (
                <DataSourceEditor
                  sources={project.data_sources}
                  drafts={sourceDrafts}
                  busy={busy}
                  pendingSourceKeys={pendingFileReadKeys}
                  onAdd={addDataSource}
                  onRemove={removeDataSource}
                  onFieldChange={updateDataSourceField}
                  onDataChange={updateDataSourceData}
                  onImportParquet={importParquetSource}
                  onLoadFile={(index, file) => void loadDataSourceFile(index, file)}
                />
              )}
            </Modal>
          )}
          <section className={'labgrid' + (wide ? ' wide' : hideDock ? ' nodock' : '')} ref={workspaceRef}>
            {!wide && (
              <>
                <MetricSide
                  key={project.id}
                  inputs={inputs}
                  stream={project.runtime.mode === 'stream'}
                  python={authoring === 'python'}
                  locate={focusNode}
                  add={addNode}
                  manage={() => navigate('data')}
                  samples={() => navigate('data', 'samples')}
                  settings={() => setPanel('settings')}
                />
                <PanelResizeHandle
                  label="调整输入区宽度"
                  value={workspaceLayout.toolbox}
                  min={PANEL_LIMITS.toolbox.min}
                  max={toolboxMaximum}
                  grow="start"
                  onChange={(width) => setPanelWidth('toolbox', width)}
                  onReset={() => resetPanelWidth('toolbox')}
                />
              </>
            )}
            <section className="center">
              <section className="canvas">
                <div className="canvasbar">
                  <AuthoringTabs
                    language={authoring}
                    disabled={busy || initializing}
                    onChange={setAuthoring}
                  />
                  <div className="floattools">
                    {authoring === 'sql' && (
                      <>
                        {summary && (
                          <button
                            className="icon"
                            aria-label={compact ? '展开底层算子' : '合并展示'}
                            title={compact ? '展开底层算子' : '合并展示'}
                            onClick={() => {
                              setExpanded(!expanded);
                              fit();
                            }}
                          >
                            <Network />
                          </button>
                        )}
                        <button
                          className="icon"
                          aria-label="缩略图"
                          title="缩略图"
                          aria-pressed={map}
                          onClick={() => setMap(!map)}
                        >
                          <MapIcon />
                        </button>
                        <button className="icon" aria-label="适应画布" title="适应画布" onClick={fit}>
                          <LayoutGrid />
                        </button>
                      </>
                    )}
                    {collapsed && !wide && (
                      <button className="icon" aria-label="展开节点配置" onClick={() => setCollapsed(false)}>
                        <PanelRightOpen />
                      </button>
                    )}
                    <button
                      className="icon"
                      aria-label={wide ? '退出全屏' : '全屏画布'}
                      title={wide ? '退出全屏' : '全屏画布'}
                      onClick={() => {
                        setWide(!wide);
                        fit();
                      }}
                    >
                      {wide ? <X /> : <Maximize />}
                    </button>
                  </div>
                </div>
                <div
                  className="canvas-authoring-panel"
                  id="studio-authoring-panel-sql"
                  role="tabpanel"
                  aria-labelledby="studio-authoring-sql"
                  hidden={authoring !== 'sql'}
                >
                  {authoring === 'sql' && (
                    <>
                      <ReactFlow<FlowNode, Edge>
                        key={project.id + String(compact)}
                        nodes={picture}
                        edges={wires}
                        onInit={(instance) => {
                          canvas.current = instance;
                        }}
                        onNodesChange={onNodesChange}
                        onEdgesChange={compact ? undefined : onEdgesChange}
                        onConnect={onConnect}
                        onNodeClick={(_, node) => {
                          if (node.data.role === 'result' && node.id.startsWith('output:') && executionId) {
                            navigate('results', undefined, node.id.slice(7));
                            return;
                          }
                          const id = node.data.target ?? node.id;
                          if (!picture.some((n) => n.id === id)) setExpanded(true);
                          setCollapsed(false);
                          setSelectedNodeId(id);
                        }}
                        onMove={(_, v) => setZoom(v.zoom)}
                        nodeTypes={nodeTypes}
                        fitView
                        fitViewOptions={{ padding: 0.1, maxZoom: 1.12 }}
                        minZoom={0.15}
                        maxZoom={1.8}
                        nodesConnectable={!compact}
                        nodesDraggable={!compact}
                        ariaLabelConfig={{
                          'controls.ariaLabel': '画布控制',
                          'node.a11yDescription.default': '按回车选择节点，按方向键移动节点。',
                        }}
                      >
                        {map && <FlowMiniMap />}
                      </ReactFlow>
                      <div className="canvasfoot">
                        <div className="floattools">
                          <button
                            aria-label="缩小"
                            className="icon"
                            onClick={() => void canvas.current?.zoomOut()}
                          >
                            <Minus />
                          </button>
                          <span className="pct">{Math.round(zoom * 100)}%</span>
                          <button
                            aria-label="放大"
                            className="icon"
                            onClick={() => void canvas.current?.zoomIn()}
                          >
                            <Plus />
                          </button>
                          <span className="rule" />
                          <button className="icon" aria-label="居中显示" onClick={fit}>
                            <Scan />
                          </button>
                        </div>
                        <span className="muted">
                          {picture.length} 个节点 · {wires.length} 条连线
                        </span>
                      </div>
                    </>
                  )}
                </div>
                <div
                  className="canvas-authoring-panel"
                  id="studio-authoring-panel-python"
                  role="tabpanel"
                  aria-labelledby="studio-authoring-python"
                  hidden={authoring !== 'python'}
                >
                  {authoring === 'python' && (
                    <div className="python-project-editor">
                      <p>
                        实现 <code>calculate(inputs)</code>，以 <code>output(table, format=...)</code>{' '}
                        定义输出。Python 使用本地服务权限执行，请仅运行可信代码。
                      </p>
                      {pythonDraft.source !== null ? (
                        <CodeEditor
                          key={project.id}
                          language="python"
                          label="Python 指标代码"
                          value={pythonDraft.source}
                          disabled={busy}
                          onChange={(source) => {
                            noteEdit();
                            pythonDraft.onChange(source);
                            setValidation(null);
                          }}
                          completions={PYTHON_COMPLETIONS}
                        />
                      ) : pythonDraft.loadError ? (
                        <div>
                          <p role="alert">{pythonDraft.loadError}</p>
                          <button className="ghost-button" type="button" onClick={pythonDraft.retry}>
                            重试
                          </button>
                        </div>
                      ) : (
                        <p role="status">正在加载 Python 示例…</p>
                      )}
                    </div>
                  )}
                </div>
              </section>
              <OutputDock
                tab={dockTab}
                select={setDockTab}
                report={checked?.report ?? null}
                nodeIds={checked?.draft?.nodeIds}
                outdated={outdated}
                locate={authoring === 'sql' ? focusNode : undefined}
                project={project}
                run={project.runtime.mode === 'batch' ? preview : job}
                open={(name) => navigate('results', undefined, name)}
              >
                {lab === 'metric' &&
                  (project.runtime.mode === 'batch' ? (
                    <BatchResultsPanel
                      preview={preview}
                      validation={validation}
                      busy={busy}
                      draft={batchRun?.draft}
                      outdated={!snapshotCurrent}
                      onCancel={() => void cancelBatch()}
                      canLocate={(id) => snapshotCurrent && authoring === 'sql' && canvasIds.has(id)}
                      onLocate={(id) => {
                        setSelectedNodeId(id);
                        void canvas.current?.fitView({ nodes: [{ id }], maxZoom: 1.2 });
                        document
                          .getElementById('studio-authoring-panel-sql')
                          ?.scrollIntoView({ block: 'center' });
                      }}
                    />
                  ) : (
                    <ResultsPanel
                      validation={validation}
                      job={job}
                      progress={progress}
                      history={jobHistory}
                      busy={busy}
                      cancelling={cancellingJob}
                      onCheckpoint={() => void checkpointJob()}
                      onShutdown={() => void shutdownJob()}
                      onCancel={() => void cancelJob()}
                    />
                  ))}
                <BenchmarkComparison />
              </OutputDock>
            </section>
            {!hideDock && (
              <>
                <PanelResizeHandle
                  label="调整节点面板宽度"
                  value={workspaceLayout.inspector}
                  min={PANEL_LIMITS.inspector.min}
                  max={inspectorMaximum}
                  grow="end"
                  onChange={(width) => setPanelWidth('inspector', width)}
                  onReset={() => resetPanelWidth('inspector')}
                />
                {selectedNode ? (
                  <NodeInspector
                    key={selectedNode.id}
                    onCollapse={() => setCollapsed(true)}
                    graph={project.graph}
                    validated={validation?.valid}
                    node={selectedNode}
                    streamMode={project.runtime.mode === 'stream'}
                    lateOutputInUse={lateOutputInUse(project, selectedNode)}
                    lateOutputSupported={
                      capabilities?.runtime.lateOutput?.operators.some(
                        (kind) => kind === selectedNode.operator.kind,
                      ) ?? false
                    }
                    inspection={inspectLoweredNode(project, selectedNode)}
                    arrowTypes={ARROW_TYPES}
                    udfs={catalog ?? []}
                    onChange={updateNode}
                    onSqlAliasEdit={(edit) => {
                      const nodeId = selectedNode.id;
                      // React Flow caches handle IDs with the node's measurements.
                      setNodeMeasurements((current) => new Map([...current].filter(([id]) => id !== nodeId)));
                      updateProject((current) => editSqlInputAliases(current, nodeId, edit));
                    }}
                    onDelete={deleteSelectedNode}
                  />
                ) : (
                  <aside className="inspector panel">
                    <div className="empty-state">
                      <p>选择节点后可编辑计算逻辑。</p>
                    </div>
                  </aside>
                )}
              </>
            )}
          </section>
        </main>
      </div>
    </>
  );
}
