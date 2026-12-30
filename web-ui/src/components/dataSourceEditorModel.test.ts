import { describe, expect, it } from 'vitest';

import { at, type DataSourceSpec } from '../types';
import {
  createDataSourceDrafts,
  materializeDataSources,
  nextDataSource,
} from './dataSourceEditorModel';

const sources: DataSourceSpec[] = [
  { id: 'left', input: 'left_source', format: 'inline_json', data: [{ value: 1 }] },
  { id: 'right', input: 'right_source', format: 'csv', data: 'value\n2\n' },
];

describe('data source editor helpers', () => {
  it('creates stable drafts without mutating source data', () => {
    const keys = ['key-left', 'key-right'][Symbol.iterator]();
    const drafts = createDataSourceDrafts(sources, () => keys.next().value!);

    expect(drafts).toEqual([
      { key: 'key-left', dataText: '[\n  {\n    "value": 1\n  }\n]', error: null },
      { key: 'key-right', dataText: 'value\n2\n', error: null },
    ]);
    expect(at(sources).data).toEqual([{ value: 1 }]);
  });

  it('selects the first source and input names that are both unused', () => {
    expect(nextDataSource([
      ...sources,
      { id: 'source_1', input: 'input_2', format: 'inline_json', data: [] },
    ])).toEqual({ id: 'source_3', input: 'input_3', format: 'inline_json', data: [] });
  });

  it('materializes all supported formats and clears prior errors', () => {
    const allSources: DataSourceSpec[] = [
      at(sources),
      { id: 'json', input: 'json_input', format: 'json', data: '' },
      at(sources, 1),
      { id: 'arrow', input: 'arrow_input', format: 'arrow_ipc', data: '' },
    ];
    const drafts = createDataSourceDrafts(allSources, () => crypto.randomUUID()).map(
      (draft, index) => ({
        ...draft,
        dataText: at(
          ['[{"value":3}]', '{"value":4}', 'value\n5\n', 'YXJyb3c='],
          index,
        ),
        error: 'old error',
      }),
    );

    const result = materializeDataSources(allSources, drafts);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.sources.map(({ data }) => data)).toEqual([
      [{ value: 3 }],
      '{"value":4}',
      'value\n5\n',
      'YXJyb3c=',
    ]);
    expect(result.drafts.every(({ error }) => error === null)).toBe(true);
  });

  it('never turns an integer-valued float into an integer on submission', () => {
    const dataText = '[{"value":1.0,"values":[-0.0,1e0,1,1.25,"1.0"]}]';
    const drafts = createDataSourceDrafts(sources);
    const result = materializeDataSources(sources, [{ ...at(drafts), dataText }, at(drafts, 1)]);
    if (typeof (JSON as { rawJSON?: unknown }).rawJSON === 'function') {
      expect(result.ok).toBe(true);
      if (result.ok) expect(JSON.stringify(at(result.sources).data)).toBe(dataText);
    } else {
      expect(result).toMatchObject({ ok: false, message: expect.stringContaining('无损') });
    }
  });

  it('marks only invalid inline JSON and returns no stale sources', () => {
    const drafts = createDataSourceDrafts(sources, () => crypto.randomUUID());
    const result = materializeDataSources(sources, [
      { ...at(drafts, 0), dataText: '[{' },
      at(drafts, 1),
    ]);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toBe('数据源 left 的内嵌 JSON 格式无效');
    expect(at(result.drafts).error).toBe('内嵌 JSON 格式无效');
    expect(at(result.drafts, 1).error).toBeNull();
  });

  it.each(['9007199254740992', '9007199254740993', '-9007199254740993', '1e400'])(
    'rejects unsafe nested inline numbers before saving %s',
    (number) => {
      const dataText = `[{"nested":[{"id":${number}}]}]`;
      const drafts = createDataSourceDrafts(sources);
      const result = materializeDataSources(sources, [{ ...at(drafts), dataText }, at(drafts, 1)]);
      expect(result).toMatchObject({ ok: false, message: expect.stringContaining('安全整数') });
      expect(at(result.drafts)).toMatchObject({ dataText, error: expect.stringContaining('安全整数') });
      expect(at(result.drafts, 1).error).toBeNull();
    },
  );

  it('flags unsafe inputs from a loaded project before showing a rounded value', () => {
    const data = JSON.parse('[{"id":9007199254740993}]');
    const loaded = [{ ...at(sources), data }];
    const drafts = createDataSourceDrafts(loaded);
    expect(at(drafts).error).toContain('安全整数');
    expect(at(drafts).dataText).toBeNull();
    expect(materializeDataSources(loaded, drafts)).toMatchObject({
      ok: false, message: expect.stringContaining('安全整数'),
    });
  });

  it.each(['rows', 'columns'])('guards both integer limits in stored structured JSON %s', (shape) => {
    const load = (literal: string) => {
      const data = JSON.parse(shape === 'rows' ? `[{"id":${literal}}]` : `{"id":[${literal}]}`);
      const loaded = [{ ...at(sources), format: 'json', data }];
      return materializeDataSources(loaded, createDataSourceDrafts(loaded));
    };
    for (const literal of ['9007199254740992', '-9007199254740992', '9007199254740993', '-9007199254740993']) {
      expect(load(literal)).toMatchObject({
        ok: false, message: expect.stringContaining('安全整数'), drafts: [{ dataText: null }],
      });
    }
    for (const id of [Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]) {
      const result = load(String(id));
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(JSON.parse(String(at(result.sources).data))).toEqual(shape === 'rows' ? [{ id }] : { id: [id] });
      }
    }
  });

  it('round trips safe limits, quoted identifiers and opaque JSON text', () => {
    const data = [{ ids: [Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, '9007199254740993'], n: 0.25 }];
    const inputs = [
      { ...at(sources), data },
      { ...at(sources, 1), format: 'json', data: '{"id":9007199254740993}' },
      { id: 'lines', input: 'lines', format: 'json', data: '{"id":9007199254740993}\n{"id":-9007199254740993}\n' },
    ];
    const result = materializeDataSources(inputs, createDataSourceDrafts(inputs));
    expect(result).toMatchObject({ ok: true, sources: inputs });
  });
});
