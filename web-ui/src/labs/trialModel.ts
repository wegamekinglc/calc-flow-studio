import type { api } from '../api/client';
import type { ProjectDocument } from '../types';
import { findSource, withSourceFields, type Draft, type Header, type Ref, type Sample, type Source } from './model';

export interface Consumer extends Ref {
  id: string;
  name: string;
}

export function consumers(
  refs: Awaited<ReturnType<typeof api.sourceReferences>>,
  catalog: Header[],
  key: string,
  version: number,
): Consumer[] {
  return refs.flatMap((p) =>
    p.inputs.flatMap((input) => {
      const match = findSource(catalog, input);
      return match?.key === key && match.version === version &&
          p.inputs.filter((item) => item.port === input.port).length === 1
        ? [{ id: p.id, name: p.name, ...input }]
        : [];
    }),
  );
}

function containsNumber(value: unknown, matches: (n: number) => boolean): boolean {
  if (typeof value === 'number') return matches(value);
  return value !== null && typeof value === 'object' &&
    Object.values(value).some((item) => containsNumber(item, matches));
}

export function parseTrialProject(text: string): ProjectDocument {
  const project = JSON.parse(text) as ProjectDocument;
  // Arrow infers different types for 1.0 and 1. Only structured inputs with
  // integer-valued numbers need the original tokens. Keep graph fields numeric.
  if (!project.data_sources.some(({ data }) => containsNumber(data, Number.isSafeInteger))) return project;
  const { rawJSON } = JSON as { rawJSON?: (source: string) => unknown };
  const preserved = JSON.parse(text, (_key, value: unknown, context?: { source?: string }) => {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || context?.source === String(value)) {
      return value;
    }
    if (!context?.source || !rawJSON) {
      throw new Error('当前浏览器无法无损复制其他输入的数值类型，请使用 JSON 原始文本或 Arrow IPC。');
    }
    return rawJSON(context.source);
  }) as ProjectDocument;
  return { ...project, data_sources: preserved.data_sources };
}

export function checkTrial(
  project: ProjectDocument,
  parent: Source,
  catalog: Header[],
  target: Consumer,
  draft: Draft,
  sample: Sample,
) {
  const match = findSource(catalog, target);
  if (!draft.parent || draft.kind === 'stream' || !sample.ipc ||
      match?.key !== draft.key || match.kind !== draft.kind || match.version !== draft.parent ||
      parent.definition.key !== draft.key || parent.version !== draft.parent ||
      catalog.some((h) => h.key === draft.key && h.version > draft.parent)) {
    throw new Error('数据源版本或签名已变更，请刷新数据源并重新选择。');
  }
  if (project.id !== target.id || project.runtime.mode !== 'batch') {
    throw new Error('只能试算选中的已保存批处理指标。');
  }
  const inputs = project.data_sources.filter((s) => s.input === target.port);
  const [input] = inputs;
  if (inputs.length !== 1 || input?.id !== target.label || input.format !== 'arrow_ipc' ||
      input.data !== parent.sample.ipc || project.sources.some((s) => s.binding === target.port)) {
    throw new Error('指标输入已变更或来源不唯一，请刷新后重新选择。');
  }
  if (containsNumber(project, (n) => !Number.isFinite(n) || Math.abs(n) > Number.MAX_SAFE_INTEGER)) {
    throw new Error('指标含超出安全范围的数值，无法无损复制。');
  }
  const { graph } = withSourceFields(project, target.port, sample.fields);
  return { input, graph };
}

export function trialProject(
  project: ProjectDocument,
  parent: Source,
  catalog: Header[],
  target: Consumer,
  draft: Draft,
  sample: Sample,
): ProjectDocument {
  const { graph, input } = checkTrial(project, parent, catalog, target, draft, sample);
  const id = crypto.randomUUID();
  return {
    ...project,
    id: 'trial_' + id,
    name: '试算 · ' + project.name + ' · ' + target.port + ' · ' + draft.key + ' 草稿',
    graph,
    data_sources: project.data_sources.map((source) =>
      source === input ? { ...source, id: 'draft_' + id, data: sample.ipc } : source,
    ),
  };
}
