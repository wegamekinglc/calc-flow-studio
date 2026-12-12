import {
  Background,
  BackgroundVariant,
  Controls,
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
import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type CSSProperties,
} from 'react';

import { api, ApiContractError, ApiError } from './api/client';
import { AuthoringTabs, type AuthoringLanguage } from './components/AuthoringTabs';
import { CodeEditor } from './components/CodeEditor';
import {
  CalculationNode,
  type CalculationFlowNode,
  type FlowNodeData,
} from './components/CalculationNode';
import { BenchmarkComparison } from './components/BenchmarkComparison';
import { DataSourceEditor } from './components/DataSourceEditor';
import { FlowMiniMap } from './components/FlowMiniMap';
import { NodeInspector } from './components/NodeInspector';
import { inspectLoweredNode } from './components/projectInspectionModel';
import { PanelResizeHandle } from './components/PanelResizeHandle';
import { ProjectActions } from './components/ProjectActions';
import { ResultsPanel } from './components/ResultsPanel';
import { BatchResultsPanel } from './components/BatchResultsPanel';
import { StreamConfigEditor } from './components/StreamConfigEditor';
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
    if (!run || typeof run !== 'object' || !('project' in run) || !('jobId' in run) || !('authoring' in run)) return null;
    const { project: storedProject, jobId, authoring } = run;
    if (typeof jobId !== 'string' || (authoring !== 'sql' && authoring !== 'python')
      || !storedProject || typeof storedProject !== 'object') return null;
    const project = storedProject as Partial<ProjectDocument>;
    return project.format_version === 3 && project.runtime?.mode === 'stream'
      && typeof project.id === 'string' && MARKET_VALUE_EXAMPLE_ID.test(project.id)
      && Array.isArray(project.graph?.nodes)
      && Array.isArray(project.graph.edges) && Array.isArray(project.data_sources)
      && Array.isArray(project.sources) && Array.isArray(project.sinks)
      ? { project: project as ProjectDocument, jobId, authoring } : null;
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
type SourceDraftUpdate =
  | DataSourceDraft[]
  | ((current: DataSourceDraft[]) => DataSourceDraft[]);

const nextId = (
  kind: EditableNodeKind,
  nodes: readonly NodeConfig[],
  index = nodes.length + 1,
): string => {
  const candidate = `${kind}_${index}`;
  return nodes.some((node) => node.id === candidate)
    ? nextId(kind, nodes, index + 1)
    : candidate;
};

const makeNode = (
  kind: EditableNodeKind,
  nodes: readonly NodeConfig[],
): NodeConfig => {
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

export const connectProject = (
  project: EditableProject,
  connection: Connection,
): EditableProject => {
  if (!connection.source || !connection.target) return project;
  const edge = {
    source_node: connection.source,
    target_node: connection.target,
    source_port: connection.sourceHandle ?? 'output',
    target_port: connection.targetHandle ?? 'input',
  };
  const duplicate = project.graph.edges.some(
    (current) =>
      current.source_node === edge.source_node
      && current.target_node === edge.target_node
      && current.source_port === edge.source_port
      && current.target_port === edge.target_port,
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
  const [nodeMeasurements, setNodeMeasurements] = useState<ReadonlyMap<string, NodeMeasurement>>(() => new Map());
  const [validation, setValidation] = useState<ValidationReport | null>(null);
  const [job, setJob] = useState<JobResponse | null>(null);
  const [cancellingJobId, setCancellingJobId] = useState<string | null>(null);
  const [batchRun, setBatchRun] = useState<BatchRun | null>(null);
  const preview = batchRun?.preview ?? null;
  // Saving or validating unchanged inputs creates new objects without an editor change.
  const [revision, noteEdit] = useReducer((value: number) => value + 1, 0);
  const snapshotCurrent = batchRun?.revision === revision;
  const canvas = useRef<ReactFlowInstance<FlowNode, Edge> | null>(null);
  const [progress, setProgress] = useState<JobEvent | null>(null);
  const [message, setMessage] = useState('');
  const { busy, run } = useBusyAction(setMessage);

  const [pendingFileReads, setPendingFileReads] = useState(0);
  const [pendingFileReadKeys, setPendingFileReadKeys] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const pendingFileReadsRef = useRef(0);
  const pendingFileReadKeyCountsRef = useRef(new Map<string, number>());
  const fileReadTokensRef = useRef(new Map<string, symbol>());

  const updateSourceDrafts = useCallback((update: SourceDraftUpdate) => {
    const next = typeof update === 'function'
      ? update(sourceDraftsRef.current)
      : update;
    sourceDraftsRef.current = next;
    setSourceDrafts(next);
  }, []);

  const resetSourceDrafts = useCallback((sources: EditableProject['data_sources']) => {
    fileReadTokensRef.current.clear();
    updateSourceDrafts(createDataSourceDrafts(sources));
  }, [updateSourceDrafts]);

  const refreshProjects = useCallback(async () => {
    const items = await api.projects();
    setProjects(items);
    return items;
  }, []);

  const replaceEditableProject = useCallback(
    (next: EditableProject, isPersisted: boolean, language: AuthoringLanguage = 'sql') => {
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
      setSelectedNodeId(next.graph.nodes[0]?.id ?? '');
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
    const interrupted = () =>
      controller.signal.aborted || projectRef.current !== initialProject;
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
          const job = await api.job(remembered.jobId, controller.signal)
            .catch((error: unknown) => {
              if (error instanceof ApiError && error.status === 404) return null;
              throw error;
            });
          if (interrupted()) return;
          if (job?.id === remembered.jobId && job.project_id === remembered.project.id) {
            const saved = loadedProjects.some((item) => item.id === remembered.project.id);
            const loaded = saved ? await api.project(remembered.project.id, controller.signal) : remembered.project;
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
          setMessage(recoveringJob ? `Could not recover the stream job. ${detail}` : detail);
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
    void api.jobs(controller.signal).then((jobs) => {
      if (controller.signal.aborted || projectRef.current.id !== streamProjectId) return;
      const latest = jobs.filter((item) => item.project_id === streamProjectId && isJobActive(item.status))
        .sort((left, right) => Date.parse(right.created_at) - Date.parse(left.created_at))[0];
      if (latest) setJob((current) => current ?? latest);
    }).catch((error: Error) => {
      if (!controller.signal.aborted && projectRef.current.id === streamProjectId) {
        setMessage((current) => current || error.message);
      }
    });
    return () => controller.abort();
  }, [streamProjectId]);

  const updateProject = useCallback((update: ProjectUpdate) => {
    const next = typeof update === 'function'
      ? update(projectRef.current)
      : update;
    if (next !== projectRef.current) noteEdit();
    projectRef.current = next;
    setProject(next);
    setValidation(null);
  }, []);

  const handleJobUpdate = useCallback((next: JobResponse) => {
    setJob((current) => current?.id === next.id && isJobActive(current.status)
      ? next : current);
  }, []);

  const handleJobEvent = useCallback((event: JobEvent) => {
    setProgress((current) => ({ ...current, ...event }));
  }, []);

  const handleJobError = useCallback((error: Error) => {
    setJob(null);
    setProgress(null);
    setMessage(error.message);
  }, []);

  const activeJob = job !== null && isJobActive(job.status);
  const joins = useJobEvents(job?.id ?? null, handleJobUpdate, handleJobEvent, handleJobError, activeJob);

  const observedPreviewId = preview?.status === 'pending' || preview?.status === 'running'
    ? preview.id : null;
  const handlePreviewUpdate = useCallback((next: RunResponse) => {
    setBatchRun((current) => current?.preview.id === next.id && current.preview.project_id === next.project_id
      && (current.preview.status === 'pending' || current.preview.status === 'running')
      ? { ...current, preview: next } : current);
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
        change.type === 'dimensions' && change.dimensions ? [[change.id, change.dimensions] as const] : []);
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
      const changed = applyEdgeChanges(structuralChanges, flowEdges);
      updateProject((current) => withProjectGraph(current, {
        ...current.graph,
        edges: changed.map((edge) => ({
          source_node: edge.source,
          target_node: edge.target,
          source_port: String(edge.data?.sourcePort ?? edge.sourceHandle ?? 'output'),
          target_port: String(edge.data?.targetPort ?? edge.targetHandle ?? 'input'),
        })),
      }));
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
    const saved = persisted
      ? await api.saveProject(nextProject)
      : await api.createProject(nextProject);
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
    await refreshProjects();
    return saved;
  };

  const buildProject = async (prepared: EditableProject): Promise<EditableProject> => {
    if (authoring !== 'python') return prepared;
    if (pythonDraft.source === null) throw new Error('Python example source is unavailable');
    const executable = await api.compilePython(pythonDraft.source, prepared);
    if (executable.id !== prepared.id || executable.runtime.mode !== prepared.runtime.mode) {
      throw new ApiContractError('Python build returned a different project or runtime mode');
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

  const prepareProject = (): EditableProject | null => {
    if (projectRef.current.runtime.mode === 'stream') {
      const prepared = { ...projectRef.current, data_sources: [] };
      projectRef.current = prepared;
      setProject(prepared);
      return prepared;
    }
    if (pendingFileReadsRef.current > 0) {
      setMessage('Data source files are still loading');
      return null;
    }
    const materialized = materializeDataSources(
      projectRef.current.data_sources,
      sourceDraftsRef.current,
    );
    updateSourceDrafts(materialized.drafts);
    if (!materialized.ok) {
      setMessage(materialized.message);
      return null;
    }
    const prepared = {
      ...projectRef.current,
      data_sources: materialized.sources,
    };
    projectRef.current = prepared;
    setProject(prepared);
    return prepared;
  };

  const save = () => run(async () => {
    const prepared = prepareProject();
    if (!prepared) return;
    const executable = await buildProject(prepared);
    await persistProject(executable, 'save');
    setMessage('Project saved');
  });

  const validate = () => run(async () => {
    const prepared = prepareProject();
    if (!prepared) return;
    const { id, draft } = await prepareForExecution(prepared);
    const report = await api.validateProject(id, draft);
    setValidation(report);
    setMessage(report.valid ? 'Graph compiled successfully' : 'Validation failed');
  });

  const runBatch = (previewDraft = false) => run(async () => {
    const prepared = prepareProject();
    if (prepared?.runtime.mode !== 'batch') return;
    const { id, draft } = await prepareForExecution(prepared, previewDraft);
    const submitted = await api.startPreview(id, draft);
    if (submitted.project_id !== id) throw new ApiContractError('Preview returned a different project');
    setBatchRun({ preview: submitted, draft: !!draft, revision });
    setMessage('Batch calculation started');
  });

  const cancelBatch = () => run(async () => {
    if (preview) handlePreviewUpdate(await api.cancelPreview(preview.id));
  });

  const startJob = () => {
    setMessage('');
    void run(async () => {
      const prepared = prepareProject();
      if (!prepared) return;
      if (prepared.runtime.mode !== 'stream') {
        setMessage('Switch the project to Stream mode before starting a job');
        return;
      }
      const { id, draft } = await prepareForExecution(prepared);
      const submitted = await api.startJob(id, draft);
      if (draft) rememberStreamExampleRun({ project: draft, jobId: submitted.id, authoring });
      setProgress(null);
      setJob(submitted);
      setMessage('Continuous job started');
    });
  };

  const checkpointJob = () => {
    if (!job) return;
    void run(async () => {
      handleJobUpdate(await api.checkpointJob(job.id));
      setMessage('Checkpoint requested');
    });
  };

  const shutdownJob = () => {
    if (!job) return;
    void run(async () => {
      handleJobUpdate(await api.shutdownJob(job.id));
      setMessage('Graceful shutdown requested');
    });
  };

  const addDataSource = () => {
    const source = nextDataSource(project.data_sources);
    updateProject((current) => ({
      ...current,
      data_sources: [...current.data_sources, source],
    }));
    updateSourceDrafts((current) => [
      ...current,
      ...createDataSourceDrafts([source]),
    ]);
  };

  const removeDataSource = (index: number) => {
    const draftKey = sourceDraftsRef.current[index]?.key;
    if (draftKey) fileReadTokensRef.current.delete(draftKey);
    updateProject((current) => ({
      ...current,
      data_sources: current.data_sources.filter(
        (_, currentIndex) => currentIndex !== index,
      ),
    }));
    updateSourceDrafts((current) =>
      current.filter((_, currentIndex) => currentIndex !== index),
    );
  };

  const updateDataSourceField = (
    index: number,
    field: 'id' | 'input' | 'format',
    value: string,
  ) => {
    const draftKey = sourceDraftsRef.current[index]?.key;
    updateProject((current) => ({
      ...current,
      data_sources: current.data_sources.map((source, currentIndex) =>
        currentIndex === index
          ? {
              ...source,
              [field]: field === 'format' ? value as DataSourceFormat : value,
            }
          : source,
      ),
    }));
    if (field === 'format') {
      if (draftKey) fileReadTokensRef.current.delete(draftKey);
      updateSourceDrafts((current) =>
        current.map((draft, currentIndex) =>
          currentIndex === index ? { ...draft, error: null } : draft,
        ),
      );
    }
  };

  const updateDataSourceData = (
    index: number,
    dataText: string,
    invalidateFileRead = true,
  ) => {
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
    setValidation(null);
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
      const currentIndex = sourceDraftsRef.current.findIndex(
        (draft) => draft.key === draftKey,
      );
      return currentIndex >= 0
        && projectRef.current.data_sources[currentIndex]?.format === format
        && fileReadTokensRef.current.get(draftKey) === fileReadToken
        ? currentIndex
        : -1;
    };

    pendingFileReadsRef.current += 1;
    setPendingFileReads(pendingFileReadsRef.current);
    const keyCounts = pendingFileReadKeyCountsRef.current;
    keyCounts.set(draftKey, (keyCounts.get(draftKey) ?? 0) + 1);
    setPendingFileReadKeys(new Set(keyCounts.keys()));
    try {
      const dataText = format === 'arrow_ipc'
        ? await fileToBase64(file)
        : await file.text();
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
      pendingFileReadsRef.current = Math.max(
        0,
        pendingFileReadsRef.current - 1,
      );
      setPendingFileReads(pendingFileReadsRef.current);
      const remainingForKey = Math.max(
        0,
        (keyCounts.get(draftKey) ?? 0) - 1,
      );
      if (remainingForKey > 0) {
        keyCounts.set(draftKey, remainingForKey);
      } else {
        keyCounts.delete(draftKey);
      }
      setPendingFileReadKeys(new Set(keyCounts.keys()));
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
      setMessage(isJobActive(next.status) ? 'Cancellation requested' : `Job ${next.status}`);
    } catch (error) {
      setCancellingJobId((current) => current === id ? null : current);
      if (projectRef.current.id === job.project_id) setMessage((error as Error).message);
    }
  };

  const newProject = () => {
    const fresh = blankProject();
    replaceEditableProject(fresh, false);
    setMessage('');
  };

  const loadMarketValueExample = (mode: ProjectDocument['runtime']['mode'], preservePythonDraft = false) => run(async () => {
    const draft = await api.marketValueExample(mode);
    if (preservePythonDraft) pythonDraft.copyEditedDraft(draft.id);
    replaceEditableProject(draft, false, preservePythonDraft ? authoring : 'sql');
    setMessage('Example loaded');
  });

  const importProject = async (file: File) => {
    const extension = file.name.toLowerCase().split('.').pop();
    const format = extension === 'yaml' || extension === 'yml'
      ? 'yaml'
      : extension === 'json'
        ? 'json'
        : null;
    if (!format) {
      setMessage('Project import requires a .json, .yaml, or .yml file');
      return;
    }
    void run(async () => {
      const document = await file.text();
      let imported: ProjectDocument;
      try {
        imported = await api.importProject(document, format);
      } catch (error) {
        if (
          !(error instanceof Error)
          || !('status' in error)
          || error.status !== 409
          || !window.confirm('Replace the existing project with this import?')
        ) {
          throw error;
        }
        imported = await api.importProject(document, format, true);
      }
      replaceEditableProject(imported, true);
      await refreshProjects();
      setMessage('Project imported');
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
      setMessage(`Project exported as ${format.toUpperCase()}`);
    });
  };

  const deleteProject = () => {
    if (!persisted || !window.confirm(`Delete ${project.name}?`)) return;
    void run(async () => {
      await api.deleteProject(project.id);
      pythonDraft.discard();
      const remaining = await refreshProjects();
      const nextProject = firstOf(remaining);
      if (nextProject !== undefined) await loadProject(nextProject.id);
      else newProject();
      setMessage('Project deleted');
    });
  };

  const addNode = (kind: EditableNodeKind) => {
    const node = makeNode(kind, project.graph.nodes);
    updateProject((current) => withProjectGraph(current, {
      ...current.graph, nodes: [...current.graph.nodes, node],
    }));
    setSelectedNodeId(node.id);
  };

  const updateNode = (node: NodeConfig) => {
    updateProject((current) => withProjectGraph(current, {
      ...current.graph,
      nodes: current.graph.nodes.map((item) => (item.id === node.id ? node : item)),
    }));
  };

  const deleteSelectedNode = () => {
    if (!selectedNode) return;
    setNodeMeasurements((current) => new Map([...current].filter(([id]) => id !== selectedNode.id)));
    const nodes = project.graph.nodes.filter((node) => node.id !== selectedNode.id);
    updateProject((current) => withProjectGraph(current, {
      ...current.graph,
      nodes: current.graph.nodes.filter((node) => node.id !== selectedNode.id),
      edges: current.graph.edges.filter(
        (edge) => edge.source_node !== selectedNode.id && edge.target_node !== selectedNode.id,
      ),
    }));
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

  const persistenceBusy = busy || pendingFileReads > 0;
  const cancellingJob = activeJob && job.id === cancellingJobId;
  const buildBlocked = persistenceBusy || (authoring === 'python' && pythonDraft.source === null);
  const workspaceLayout = useMemo(
    () => workspaceWidth > 0
      ? clampWorkspaceLayout(layout, workspaceWidth)
      : layout,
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
  const toolboxMaximum = workspaceWidth > 0
    ? Math.min(
        PANEL_LIMITS.toolbox.max,
        Math.max(
          PANEL_LIMITS.toolbox.min,
          workspaceWidth
            - PANEL_LIMITS.canvasMin
            - 2 * PANEL_RESIZE_HANDLE_WIDTH
            - workspaceLayout.inspector,
        ),
      )
    : PANEL_LIMITS.toolbox.max;
  const inspectorMaximum = workspaceWidth > 0
    ? Math.min(
        PANEL_LIMITS.inspector.max,
        Math.max(
          PANEL_LIMITS.inspector.min,
          workspaceWidth
            - PANEL_LIMITS.canvasMin
            - 2 * PANEL_RESIZE_HANDLE_WIDTH
            - workspaceLayout.toolbox,
        ),
      )
    : PANEL_LIMITS.inspector.max;
  const studioStyle = {
    '--toolbox-width': `${workspaceLayout.toolbox}px`,
    '--inspector-width': `${workspaceLayout.inspector}px`,
  } as CSSProperties;

  return (
    <main className="studio-shell" style={studioStyle}>
      <header className="topbar">
        <div className="brand-lockup">
          <div className="brand-mark"><span /><span /><span /></div>
          <div><strong>Calc Flow</strong><small>DataFusion studio</small></div>
        </div>
        <div className="project-switcher">
          <select aria-label="Project" disabled={busy} value={persisted && projects.some((item) => item.id === project.id) ? project.id : ''} onChange={(event) => {
            const id = event.target.value;
            void run(() => loadProject(id));
          }}>
            <option value="">New project</option>
            {projects.map((item) => <option value={item.id} key={item.id}>{item.name}</option>)}
          </select>
          <input aria-label="Project name" value={project.name} disabled={busy} onChange={(event) => {
            const name = event.target.value;
            updateProject((current) => ({ ...current, name }));
          }} />
        </div>
        <div className="topbar-actions">
          <ProjectActions
            persisted={persisted}
            compareProjectId={persisted ? project.id : undefined}
            busy={busy}
            examplesReady={!initializing}
            onNew={newProject}
            onLoadExample={(mode) => void loadMarketValueExample(mode)}
            onImport={(file) => void importProject(file)}
            onExport={(format) => void exportProject(format)}
            onDelete={() => void deleteProject()}
          />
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
              Retry job recovery
            </button>
          )}
          <button className="ghost-button topbar-control" type="button" disabled={buildBlocked} onClick={() => void save()}>Save</button>
          <button
            className="ghost-button topbar-control"
            type="button"
            disabled={buildBlocked || (authoring === 'python' && (activeJob || observedPreviewId !== null))}
            onClick={() => void validate()}
          >
            {authoring === 'python' ? 'Build & validate' : 'Validate'}
          </button>
          {project.runtime.mode === 'batch' ? (
            <>
              {(!isMarketValueExample || persisted) && (
                <button
                  className="ghost-button topbar-control"
                  type="button"
                  disabled={initializing || buildBlocked || observedPreviewId !== null}
                  onClick={() => void runBatch(true)}
                >
                  Preview draft
                </button>
              )}
              <button className="run-button topbar-control" type="button" disabled={buildBlocked || observedPreviewId !== null} onClick={() => void runBatch()}>
                {authoring === 'python' ? 'Build & run batch' : 'Run batch'}
              </button>
            </>
          ) : (
            <>
              {activeJob ? (
                <button className="ghost-button topbar-control job-cancel-button" type="button" disabled={cancellingJob} onClick={() => void cancelJob()}>
                  {cancellingJob ? 'Cancelling…' : 'Cancel job'}
                </button>
              ) : (
                <button className="run-button topbar-control" type="button" disabled={buildBlocked} onClick={startJob}>
                  <span aria-hidden="true">▶</span>{authoring === 'python' ? 'Build & start job' : 'Start job'}
                </button>
              )}
              {job && <a className="ghost-button topbar-control stream-results-link" href="#streaming-results">View results</a>}
            </>
          )}
        </div>
      </header>

      {message && <div className="toast" role="status" onClick={() => setMessage('')}>{message}</div>}

      <section className={authoring === 'python' ? 'workspace python-workspace' : 'workspace'} ref={workspaceRef}>
        <aside className="toolbox panel">
          <AuthoringTabs language={authoring} disabled={busy || initializing} onChange={setAuthoring} />
          {authoring === 'sql' && (
            <>
              <span className="eyebrow">Node catalog</span>
              <h2>Build the flow</h2>
              <p>Drag connections between typed calculation nodes.</p>
              <button className="node-tool expression" type="button" onClick={() => addNode('expression')}><span>ƒx</span><div><strong>Expression</strong><small>Project · filter · calculate</small></div></button>
              <button className="node-tool sql" type="button" onClick={() => addNode('sql')}><span>SQL</span><div><strong>DataFusion SQL</strong><small>Join · aggregate · window</small></div></button>
              {project.runtime.mode === 'stream' && (
                <>
                  <button className="node-tool sql" type="button" onClick={() => addNode('snapshot_sql')}><span>SQL</span><div><strong>Snapshot SQL</strong><small>Query latest complete relations</small></div></button>
                  <button className="node-tool stream_join" type="button" onClick={() => { addNode('stream_join'); }}><span>⋈</span><div><strong>Stream Join</strong><small>Bounded · event time</small></div></button>
                </>
              )}
            </>
          )}

          <StreamConfigEditor
            project={project}
            connectors={capabilities?.runtime.connectors ?? []}
            onChange={updateProject}
            runtimeBusy={busy || activeJob}
            editingDisabled={busy}
            exampleModeSwitch={isMarketValueExample ? {
              disabled: persistenceBusy || activeJob || observedPreviewId !== null,
              onChange: (mode) => void loadMarketValueExample(mode, true),
            } : undefined}
          />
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
        </aside>

        <PanelResizeHandle
          label="Resize Toolbox"
          value={workspaceLayout.toolbox}
          min={PANEL_LIMITS.toolbox.min}
          max={toolboxMaximum}
          grow="start"
          onChange={(width) => setPanelWidth('toolbox', width)}
          onReset={() => resetPanelWidth('toolbox')}
        />

        <section className="canvas-panel">
          <div className="canvas-authoring-panel" id="studio-authoring-panel-sql" role="tabpanel" aria-labelledby="studio-authoring-sql" hidden={authoring !== 'sql'}>
            {authoring === 'sql' && <>
              <div className="canvas-meta">
                <span>{project.graph.nodes.length} nodes</span>
                <span>{project.graph.edges.length} edges</span>
                <span>{project.runtime.mode === 'stream'
                  ? 'Streaming engine'
                  : `DataFusion · ${project.graph.datafusion.target_partitions} partition`}</span>
              </div>
              <ReactFlow<FlowNode, Edge>
                key={project.id}
                nodes={flowNodes}
                edges={flowEdges}
                onInit={(instance) => { canvas.current = instance; }}
                onNodesChange={onNodesChange}
                onEdgesChange={onEdgesChange}
                onConnect={onConnect}
                onNodeClick={(_, node) => setSelectedNodeId(node.id)}
                nodeTypes={nodeTypes}
                fitView
                minZoom={0.3}
                maxZoom={1.8}
              >
                <Background variant={BackgroundVariant.Dots} gap={24} size={1.5} color="#2c4942" />
                <FlowMiniMap />
                <Controls />
              </ReactFlow>
            </>}
          </div>
          <div className="canvas-authoring-panel" id="studio-authoring-panel-python" role="tabpanel" aria-labelledby="studio-authoring-python" hidden={authoring !== 'python'}>
            {authoring === 'python' && (
              <div className="python-project-editor">
                <p>
                  Define <code>calculate(inputs)</code> using the project’s input tables.
                  Return named tables and set their format with <code>output(table, format=...)</code>.
                  {' '}Python builds run with local Studio process permissions.
                  {project.runtime.mode === 'batch' && ' Draft previews rebuild the editor graph and skip project storage only. Switch to SQL to locate nodes.'}
                </p>
                {pythonDraft.source !== null ? (
                  <CodeEditor
                    key={project.id}
                    language="python"
                    label="Python project code"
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
                    <button className="ghost-button" type="button" onClick={pythonDraft.retry}>Retry</button>
                  </div>
                ) : <p role="status">Loading Python example…</p>}
              </div>
            )}
          </div>
        </section>

        {authoring === 'sql' && (
          <>
            <PanelResizeHandle
              label="Resize Inspector"
              value={workspaceLayout.inspector}
              min={PANEL_LIMITS.inspector.min}
              max={inspectorMaximum}
              grow="end"
              onChange={(width) => setPanelWidth('inspector', width)}
              onReset={() => resetPanelWidth('inspector')}
            />
            {selectedNode ? (
              <NodeInspector
                node={selectedNode}
                streamMode={project.runtime.mode === 'stream'}
                lateOutputInUse={lateOutputInUse(project, selectedNode)}
                lateOutputSupported={capabilities?.runtime.lateOutput?.operators.some(
                  (kind) => kind === selectedNode.operator.kind,
                ) ?? false}
                inspection={inspectLoweredNode(project, selectedNode)}
                arrowTypes={ARROW_TYPES}
                udfs={catalog ?? []}
                onChange={updateNode}
                onSqlAliasEdit={(edit) => {
                  const nodeId = selectedNode.id;
                  updateProject((current) => editSqlInputAliases(current, nodeId, edit));
                }}
                onDelete={deleteSelectedNode}
              />
            ) : (
              <aside className="inspector panel"><div className="empty-state"><p>Select a node to edit its calculation.</p></div></aside>
            )}
          </>
        )}
      </section>

      {project.runtime.mode === 'batch' ? (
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
            document.getElementById('studio-authoring-panel-sql')?.scrollIntoView({ block: 'center' });
          }}
        />
      ) : <ResultsPanel
        validation={validation}
        job={job}
        progress={progress}
        joins={joins}
        busy={busy}
        cancelling={cancellingJob}
        onCheckpoint={() => void checkpointJob()}
        onShutdown={() => void shutdownJob()}
        onCancel={() => void cancelJob()}
      />}
      <BenchmarkComparison />
    </main>
  );
}
