import type {
  CapabilitiesResponse,
  CatalogResponse,
  JobOutputsResponse,
  JobResponse,
  ProjectCreateRequest,
  ProjectDocument,
  ProjectSummary,
  RunResponse,
  ValidationReport,
} from '../types';
import {
  ApiContractError,
  decodeCapabilitiesResponse,
  decodeJobList,
  decodeJobOutputsResponse,
  decodeJobResponse,
  decodeMarketValueComparison,
  decodeMarketValueComparisonRun,
  decodeRunResponse,
  decodeValidationReport,
} from './decoders';

import type { components } from './schema';

export { ApiContractError };

const API_PREFIX = '/api/v3';
const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
export const pathId = (id: string): string => {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id)) {
    throw new ApiContractError('Resource ID contains unsupported path characters');
  }
  return encodeURIComponent(id);
};

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

const detailMessage = (detail: unknown): string | null => {
  if (typeof detail === 'string') return detail;
  if (Array.isArray(detail)) {
    const messages = detail.flatMap((item) => {
      if (!item || typeof item !== 'object') return [];
      const error = item as { loc?: unknown; msg?: unknown };
      if (typeof error.msg !== 'string') return [];
      const location = Array.isArray(error.loc)
        ? error.loc.filter((part) => part !== 'body').map(String).join('.')
        : '';
      return [`${location ? `${location}: ` : ''}${error.msg}`];
    });
    return messages.length ? messages.join('; ') : null;
  }
  if (detail && typeof detail === 'object') {
    const report = detail as { issues?: unknown };
    if (!Array.isArray(report.issues)) return null;
    const messages = report.issues.flatMap((item) => {
      if (!item || typeof item !== 'object') return [];
      const issue = item as { path?: unknown; message?: unknown };
      if (typeof issue.message !== 'string') return [];
      const location = typeof issue.path === 'string' ? issue.path : '';
      return [`${location ? `${location}: ` : ''}${issue.message}`];
    });
    return messages.length ? messages.join('; ') : null;
  }
  return null;
};

async function launchToken(signal?: AbortSignal | null): Promise<string> {
  const session = await fetch(`${API_PREFIX}/session`, { cache: 'no-store', signal });
  if (!session.ok) throw new ApiError('Could not get Studio launch token', session.status);
  const body: unknown = await session.json();
  if (!body || typeof body !== 'object' || !('token' in body)
      || typeof body.token !== 'string' || body.token.length === 0) {
    throw new ApiContractError('Studio launch token response is invalid');
  }
  return body.token;
}

async function response(path: string, init?: RequestInit): Promise<Response> {
  const token = MUTATING_METHODS.has(init?.method?.toUpperCase() ?? 'GET')
    ? await launchToken(init?.signal)
    : null;
  const response = await fetch(path, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...init?.headers,
      ...(token === null ? {} : { 'X-Calc-Flow-Session': token }),
    },
  });
  if (!response.ok) {
    let message = `${response.status} ${response.statusText}`;
    try {
      const body = (await response.json()) as { detail?: unknown };
      message = detailMessage(body.detail) ?? message;
    } catch {
      // Keep the HTTP status when a proxy returns a non-JSON error page.
    }
    throw new ApiError(message, response.status);
  }
  return response;
}

type Decoder<T> = (value: unknown) => T;

async function request<T>(
  path: string,
  decoder: Decoder<T> | null,
  init?: RequestInit,
): Promise<T> {
  const result = await response(path, init);
  if (result.status === 204) return undefined as T;
  const value: unknown = await result.json();
  return decoder ? decoder(value) : value as T;
}

async function requestText(
  path: string,
  init?: RequestInit,
): Promise<{ document: string; filename: string | null }> {
  const result = await response(path, init);
  const disposition = result.headers.get('Content-Disposition');
  const extended = disposition?.match(/filename\*\s*=\s*([^;]+)/i)?.[1]
    ?.trim()
    .replace(/^"|"$/g, '');
  let filename: string | null = null;
  if (extended) {
    const encoded = /^UTF-8''(.+)$/i.exec(extended)?.[1];
    if (encoded) {
      try {
        filename = decodeURIComponent(encoded);
      } catch {
        // Fall through to the quoted filename for malformed percent encoding.
      }
    }
  }
  filename ??= disposition?.match(/filename\s*=\s*"([^"]+)"/i)?.[1] ?? null;
  return { document: await result.text(), filename };
}

type LabModels = components['schemas'];
const labs = API_PREFIX + '/labs';

export const api = {
  sources: (signal?: AbortSignal) => request<LabModels['SourceHeader'][]>(labs + '/sources?include_samples=true', null, { signal }),
  source: (key: string, version: number, signal?: AbortSignal) =>
    request<LabModels['SourceVersion']>(labs + '/sources/' + pathId(key) + '/' + version, null, { signal }),
  inspectSource: (draft: LabModels['SourceDraft']) =>
    request<LabModels['SourceSample']>(labs + '/inspect', null, { method: 'POST', body: JSON.stringify(draft) }),
  publishSource: (draft: LabModels['SourceDraft']) =>
    request<LabModels['SourceVersion']>(labs + '/sources', null, { method: 'POST', body: JSON.stringify(draft) }),
  sourceReferences: (signal?: AbortSignal) =>
    request<LabModels['ProjectInputs'][]>(labs + '/references', null, { signal }),
  resultRuns: (signal?: AbortSignal) => request<LabModels['ResultRun'][]>(labs + '/executions', null, { signal }),
  resultPlan: (id: string, signal?: AbortSignal) =>
    request<LabModels['RunPlan']>(labs + '/executions/' + pathId(id), null, { signal }),
  catalog: (signal?: AbortSignal) => request<CatalogResponse>(
    `${API_PREFIX}/catalog`,
    null,
    { signal },
  ),
  capabilities: (signal?: AbortSignal) => request<CapabilitiesResponse>(
    `${API_PREFIX}/capabilities`,
    decodeCapabilitiesResponse,
    { signal },
  ),
  projects: (signal?: AbortSignal) => request<ProjectSummary[]>(
    `${API_PREFIX}/projects`,
    null,
    { signal },
  ),
  marketValueExample: (mode: ProjectDocument['runtime']['mode']) => request<ProjectDocument>(
    `${API_PREFIX}/examples/strategy-market-value?mode=${mode}`,
    null,
    { cache: 'no-store' },
  ),
  startMarketValueComparison: () => request<components['schemas']['MarketValueComparisonRun']>(
    `${API_PREFIX}/examples/strategy-market-value/comparison`, decodeMarketValueComparisonRun, { method: 'POST' },
  ),
  marketValueComparison: (jobId: string, signal: AbortSignal) =>
    request<components['schemas']['MarketValueComparison']>(
      `${API_PREFIX}/jobs/${pathId(jobId)}/market-value-comparison`,
      decodeMarketValueComparison,
      { signal, cache: 'no-store' },
    ),
  marketValuePython: (signal?: AbortSignal) => request<{ source: string }>(
    `${API_PREFIX}/examples/strategy-market-value/python`,
    null,
    { signal },
  ),
  compilePython: (source: string, project: ProjectDocument) => request<ProjectDocument>(
    `${API_PREFIX}/python/compile`,
    null,
    { method: 'POST', body: JSON.stringify({ source, project }) },
  ),
  codeDiagnostics: (language: 'python' | 'sql', source: string, signal: AbortSignal) =>
    request<{ diagnostics: { message: string; line?: number; column?: number }[] }>(
      `${API_PREFIX}/${language}/check`,
      null,
      { method: 'POST', body: JSON.stringify({ source }), signal },
    ),
  createProject: (project: ProjectCreateRequest) =>
    request<ProjectDocument>(`${API_PREFIX}/projects`, null, {
      method: 'POST',
      body: JSON.stringify(project),
    }),
  project: (id: string, signal?: AbortSignal) => request<ProjectDocument>(
    `${API_PREFIX}/projects/${pathId(id)}`,
    null,
    { signal },
  ),
  projectText: (id: string, signal: AbortSignal) =>
    response(`${API_PREFIX}/projects/${pathId(id)}`, { signal }).then((result) => result.text()),
  saveProject: (project: ProjectDocument) =>
    request<ProjectDocument>(`${API_PREFIX}/projects/${pathId(project.id)}`, null, {
      method: 'PUT',
      body: JSON.stringify(project),
    }),
  deleteProject: (id: string) =>
    request<undefined>(`${API_PREFIX}/projects/${pathId(id)}`, null, { method: 'DELETE' }),
  importParquet: (file: File, signal: AbortSignal) =>
    request<components['schemas']['ParquetImportResponse']>(`${API_PREFIX}/data-sources/parquet`, null, {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file, signal,
    }),
  importProject: (document: string, format: 'json' | 'yaml', replace = false) =>
    request<ProjectDocument>(
      `${API_PREFIX}/projects/import?format=${format}&replace=${String(replace)}`,
      null,
      {
        method: 'POST',
        headers: {
          'Content-Type': format === 'json' ? 'application/json' : 'application/yaml',
        },
        body: document,
      },
    ),
  compareProject: (id: string, file: File, format: 'json' | 'yaml', signal: AbortSignal) =>
    request<components['schemas']['ProjectComparisonResponse']>(
      `${API_PREFIX}/projects/${pathId(id)}/compare?format=${format}`,
      null,
      {
        method: 'POST',
        headers: { 'Content-Type': format === 'json' ? 'application/json' : 'application/yaml' },
        body: file,
        signal,
      },
    ),
  exportProject: (id: string, format: 'json' | 'yaml') =>
    requestText(`${API_PREFIX}/projects/${pathId(id)}/export?format=${format}`),
  validateProject: (id: string, project?: ProjectDocument) =>
    request<ValidationReport>(
      `${API_PREFIX}/projects/${pathId(id)}/validate`,
      decodeValidationReport,
      { method: 'POST', ...(project && { body: JSON.stringify({ project }) }) },
    ),
  startJob: (projectId: string, project?: ProjectDocument) =>
    request<JobResponse>(`${API_PREFIX}/jobs`, decodeJobResponse, {
      method: 'POST',
      body: JSON.stringify({ project_id: projectId, project }),
    }),
  startPreview: (projectId: string, project?: ProjectDocument) =>
    request<RunResponse>(`${API_PREFIX}/previews`, decodeRunResponse, {
      method: 'POST',
      body: JSON.stringify({ project_id: projectId, project }),
    }),
  preview: (id: string, signal?: AbortSignal) => request<RunResponse>(
    `${API_PREFIX}/previews/${pathId(id)}`, decodeRunResponse, { signal },
  ),
  cancelPreview: (id: string) => request<RunResponse>(
    `${API_PREFIX}/previews/${pathId(id)}`, decodeRunResponse, { method: 'DELETE' },
  ),
  jobs: (signal?: AbortSignal) => request<JobResponse[]>(
    `${API_PREFIX}/jobs`, decodeJobList, { signal, cache: 'no-store' },
  ),
  job: (id: string, signal?: AbortSignal) => request<JobResponse>(
    `${API_PREFIX}/jobs/${pathId(id)}`,
    decodeJobResponse, { signal, cache: 'no-store' },
  ),
  jobOutputs: (id: string, signal?: AbortSignal) => request<JobOutputsResponse>(
    `${API_PREFIX}/jobs/${pathId(id)}/outputs`, decodeJobOutputsResponse, { signal, cache: 'no-store' },
  ),
  checkpointJob: (id: string) =>
    request<JobResponse>(
      `${API_PREFIX}/jobs/${pathId(id)}/checkpoint`,
      decodeJobResponse,
      { method: 'POST' },
    ),
  shutdownJob: (id: string) =>
    request<JobResponse>(
      `${API_PREFIX}/jobs/${pathId(id)}/shutdown`,
      decodeJobResponse,
      { method: 'POST' },
    ),
  cancelJob: (id: string) =>
    request<JobResponse>(
      `${API_PREFIX}/jobs/${pathId(id)}/cancel`,
      decodeJobResponse,
      { method: 'POST' },
    ),
};
