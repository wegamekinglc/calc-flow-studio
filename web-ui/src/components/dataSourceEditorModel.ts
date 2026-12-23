import type { DataSourceSpec, JSONValue } from '../types';

export const DATA_SOURCE_FORMATS = ['inline_json', 'json', 'csv', 'arrow_ipc'] as const;
export type DataSourceFormat = typeof DATA_SOURCE_FORMATS[number];

export interface DataSourceDraft {
  readonly key: string;
  // Null means the loaded value cannot be represented faithfully in the editor.
  readonly dataText: string | null;
  readonly error: string | null;
}

type Materialization =
  | { readonly ok: true; readonly sources: DataSourceSpec[]; readonly drafts: DataSourceDraft[] }
  | { readonly ok: false; readonly message: string; readonly drafts: DataSourceDraft[] };

const unsafeIntegerError = '数值超出安全整数范围，请使用 JSON / JSONL 原始文本、Arrow IPC 或字符串';

const checkJsonNumber = (_key: string, value: unknown) => {
  if (typeof value === 'number' && Math.abs(value) > Number.MAX_SAFE_INTEGER) {
    throw new RangeError(unsafeIntegerError);
  }
  return value;
};

const sourceDraft = (source: DataSourceSpec): Pick<DataSourceDraft, 'dataText' | 'error'> => {
  if (source.format !== 'inline_json' && typeof source.data === 'string') {
    return { dataText: source.data, error: null };
  }
  try {
    // A loaded document may already have been rounded by the browser's JSON decoder.
    return { dataText: JSON.stringify(source.data, checkJsonNumber, 2), error: null };
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return { dataText: null, error: `${error.message}。请重新载入原始数据` };
  }
};

export const createDataSourceDrafts = (
  sources: readonly DataSourceSpec[],
  keyFactory: () => string = () => crypto.randomUUID(),
): DataSourceDraft[] => sources.map((source) => ({
  key: keyFactory(),
  ...sourceDraft(source),
}));

export const nextDataSource = (
  sources: readonly DataSourceSpec[],
  index = 1,
): DataSourceSpec => {
  const id = `source_${index}`;
  const input = `input_${index}`;
  return sources.some((source) => source.id === id || source.input === input)
    ? nextDataSource(sources, index + 1)
    : { id, input, format: 'inline_json', data: [] };
};

export const parseInlineJson = (text: string):
  | { ok: true; data: JSONValue }
  | { ok: false; error: string } => {
  try {
    const data = JSON.parse(text, checkJsonNumber) as JSONValue;
    return { ok: true, data };
  } catch (error) {
    return { ok: false, error: error instanceof RangeError ? error.message : '内嵌 JSON 格式无效' };
  }
};

export const materializeDataSources = (
  sources: readonly DataSourceSpec[],
  drafts: readonly DataSourceDraft[],
): Materialization => {
  const invalid = new Map<number, string>();
  const materialized = sources.map((source, index) => {
    const { dataText, error } = drafts[index] ?? sourceDraft(source);
    if (dataText === null) {
      invalid.set(index, error ?? unsafeIntegerError);
      return source;
    }
    if (source.format !== 'inline_json') return { ...source, data: dataText };
    const parsed = parseInlineJson(dataText);
    if (parsed.ok) return { ...source, data: parsed.data };
    invalid.set(index, parsed.error);
    return source;
  });
  const nextDrafts = drafts.map((draft, index) => ({
    ...draft,
    error: invalid.get(index) ?? null,
  }));
  const first = invalid.entries().next().value;
  if (first) {
    const [index, error] = first;
    const label = sources.at(index)?.id ?? `#${index + 1}`;
    return {
      ok: false,
      message: `数据源 ${label} 的${error}`,
      drafts: nextDrafts,
    };
  }
  return { ok: true, sources: materialized, drafts: nextDrafts };
};
