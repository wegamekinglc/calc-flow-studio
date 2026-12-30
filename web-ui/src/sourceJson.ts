import type { JSONValue, ProjectDocument } from './types';

export function containsNumber(value: unknown, matches: (n: number) => boolean): boolean {
  if (typeof value === 'number') return matches(value);
  return value !== null && typeof value === 'object' &&
    Object.values(value).some((item) => containsNumber(item, matches));
}

const unsupported = '当前浏览器无法无损保留输入的数值类型，请使用 JSON 原始文本或 Arrow IPC。';

export function isRawNumber(value: unknown): boolean {
  return (JSON as { isRawJSON?: (v: unknown) => boolean }).isRawJSON?.(value) ?? false;
}

function preserveInputNumbers<T>(text: string, parsed: T, inputs: (value: T) => unknown): T {
  const data = inputs(parsed);
  if (!containsNumber(data, Number.isSafeInteger)) return parsed;
  const { rawJSON } = JSON as { rawJSON?: (source: string) => unknown };
  if (!rawJSON) {
    // On older engines, mask ambiguous numeric tokens in a throwaway copy.
    // Only block if this affects inputs, never quoted text or graph coordinates.
    const masked = text.replace(
      /"[^"\\]*(?:\\.[^"\\]*)*"|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g,
      (match, token?: string) => {
        if (!token) return match;
        const value = Number(token);
        return Number.isSafeInteger(value) && String(value) !== token ? 'null' : match;
      },
    );
    if (masked !== text && JSON.stringify(inputs(JSON.parse(masked))) !== JSON.stringify(data)) {
      throw new RangeError(unsupported);
    }
    return parsed;
  }
  return JSON.parse(text, (_key, value: unknown, context?: { source?: string }) => {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || context?.source === String(value)) {
      return value;
    }
    if (!context?.source) throw new RangeError(unsupported);
    return rawJSON(context.source);
  }) as T;
}

export function parseSourceJson(text: string): JSONValue {
  return preserveInputNumbers(text, JSON.parse(text) as JSONValue, (value) => value);
}

export function parseProjectJson(text: string): ProjectDocument {
  const project = JSON.parse(text) as ProjectDocument;
  // Arrow distinguishes 1.0 and 1. Keep graph coordinates and options numeric.
  const preserved = preserveInputNumbers(text, project, (value) => value.data_sources);
  return { ...project, data_sources: preserved.data_sources };
}
