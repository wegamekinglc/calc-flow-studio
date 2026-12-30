import { describe, expect, it } from 'vitest';
import { blankProject, type NodeConfig } from '../types';
import { dependencies, lineage, reconcile } from './lineage';
import {
  bindSource,
  blankField,
  findSource,
  fromSource,
  newDraft,
  type Header,
  type Source,
  type Table,
} from './model';
import { exactInteger, groupKey, series, timestamp } from './series';

const fields = [{ ...blankField(), name: 'value', data_type: 'int64' }];
const version = {
  definition: { ...newDraft(), key: 'orders', name: 'Orders', fields, content: 'value\n42' },
  sample: { fields, rows: [{ value: 42 }], total: 1, ipc: 'example' },
  version: 1,
  published: '2026-01-01T00:00:00Z',
} satisfies Source;

describe('catalog bindings', () => {
  it('distinguishes sample bindings from a workspace publication with the same key and data', () => {
    const sample: Header = {
      key: 'market_quotes',
      name: '合约行情',
      version: 0,
      published: null,
      signature: 'same',
      kind: 'file',
    };
    const own = { ...sample, version: 1, published: version.published };
    const resolve = (label: string) =>
      findSource([own, sample], { label, port: 'left', signature: 'same', fields: [] }, version.published);
    expect(resolve('market_quotes')).toBe(sample);
    expect(resolve('market_quotes__v0_1')).toBe(sample);
    expect(resolve('market_quotes__v1_1')).toBe(own);
    expect(resolve('another_input')).toBeUndefined();
  });

  it('pins an Arrow snapshot and replaces only the chosen implicit port', () => {
    const project = blankProject();
    const original = project.graph.nodes[0]!;
    const extra = { id: 'other', input: 'rates', format: 'csv' as const, data: 'rate\n1' };
    project.data_sources.push(extra);
    const next = bindSource(project, version, 'input');
    expect(next.data_sources).toEqual([
      extra,
      { id: 'orders__v1_1', input: 'input', format: 'arrow_ipc', data: 'example' },
    ]);
    expect(next.graph.nodes[0]?.input_ports[0]?.schema).toEqual([
      { name: 'value', data_type: 'int64', nullable: true },
    ]);
    expect(next.graph.nodes[0]?.operator).toBe(original.operator);
    expect(original.input_ports).toEqual([]);
    expect(() => bindSource(project, version, 'unknown')).toThrow();
    expect(() =>
      bindSource(project, { ...version, definition: { ...version.definition, kind: 'stream' } }, 'input'),
    ).toThrow();
  });

  it('never guesses an ambiguous stream version or points to a future version', () => {
    const source: Header = {
      key: 'ticks',
      name: 'ticks',
      version: 1,
      kind: 'stream',
      signature: 'same',
      published: version.published,
    };
    const another = { ...source, version: 2, published: '2026-01-04T00:00:00Z' };
    const ref = { port: 'input', label: 'file', signature: 'same', fields: [] };
    expect(findSource([source, another], ref)).toBeUndefined();
    expect(findSource([source, another], ref, '2026-01-02T01:00:00Z')).toEqual(source);
    expect(findSource([source], { ...ref, signature: 'edited' })).toBeUndefined();
  });
});

describe('time series', () => {
  it('accepts only exact values in the declared integer range', () => {
    expect(exactInteger('int64', '-9223372036854775808')).toBe(-(2n ** 63n));
    expect(exactInteger('int64', '9223372036854775807')).toBe(2n ** 63n - 1n);
    expect(exactInteger('uint64', '18446744073709551615')).toBe(2n ** 64n - 1n);
    expect(exactInteger('uint8', 0)).toBe(0n);
    expect(exactInteger('int8', -128)).toBe(-128n);
    expect(exactInteger('int8', 128)).toBeUndefined();
    expect(exactInteger('uint16', 65536)).toBeUndefined();
    expect(exactInteger('uint32', -1)).toBeUndefined();
    expect(exactInteger('uint64', '18446744073709551616')).toBeUndefined();
    expect(exactInteger('float64', 42)).toBeUndefined();
    for (const value of [null, '', ' ', '1.0', '1e3', '0xff', '9223372036854775808',
      '-9223372036854775809', 9007199254740992, 1.5]) {
      expect(exactInteger('int64', value)).toBeUndefined();
    }
  });

  it('orders points in UTC, filters groups, keeps zero and excludes missing values', () => {
    const rows = [
      { time: '2026-06-01T08:00:04+08:00', value: 0, group: 'A' },
      { time: '2026-06-01T00:00:02', value: '14.25', group: 'A' },
      { time: 'invalid', value: 13, group: 'A' },
      { time: '2026-06-01T00:00:01', value: null, group: 'A' },
      { time: '2026-06-01T00:00:01', value: 3, group: 'B' },
    ];
    const points = series(rows, 'time', 'value', 'group', groupKey('A'));
    expect(points.map((p) => p.y)).toEqual([14.25, 0]);
    expect(points[1]?.t).toEqual(timestamp('2026-06-01T00:00:04Z'));
    expect(points[1]?.row).toBe(rows[0]);
  });
});

describe('lineage', () => {
  it('traces simple projections through aligned snapshots', () => {
    const snapshot: NodeConfig = {
      id: 'aligned',
      input_ports: [],
      output_ports: [],
      operator: {
        kind: 'aligned_snapshot_sql',
        query: 'SELECT value AS total FROM input',
        aliases: ['input'],
        udfs: [],
      },
    };
    expect(dependencies(snapshot, ['total'])).toEqual(['value']);
  });

  it('resolves only reachable nodes and simple field dependencies', () => {
    const graph = fromSource(version).graph;
    const node = graph.nodes[0]!;
    const aggregate: NodeConfig = {
      ...node,
      id: 'aggregate',
      operator: { kind: 'sql', query: 'SELECT SUM(value) AS total FROM input', aliases: ['input'], udfs: [] },
    };
    graph.nodes.push(aggregate, { ...node, id: 'unrelated' });
    graph.edges.push({
      source_node: 'calculate',
      source_port: 'output',
      target_node: 'aggregate',
      target_port: 'input',
    });
    const result = lineage(
      { graph, name: 'snapshot', inputs: [] },
      'aggregate.output',
      'total',
      [],
      version.published,
    );
    expect(result?.vertices.has('unrelated')).toBe(false);
    expect(result?.vertices.get('calculate')?.fields).toEqual(['value']);
    expect(
      dependencies(
        {
          ...aggregate,
          operator: {
            kind: 'sql',
            query: 'SELECT * FROM input JOIN other ON input.id = other.id',
            aliases: ['input', 'other'],
            udfs: [],
          },
        },
        ['value'],
      ),
    ).toEqual([]);
    expect(
      lineage({ graph, name: 'snapshot', inputs: [] }, 'unknown', 'total', [], version.published),
    ).toBeNull();
  });
  it('omits row reconciliation when actual output values do not add up', () => {
    const table: Table = {
      kind: 'table',
      total_rows: 1,
      truncated: false,
      metadata: {},
      schema: [],
      rows: [{ valuation_time: 't', market_value_cents: 100 }],
    };
    const outputs = { 'contract_market_value.output': table };
    expect(reconcile({ valuation_time: 't', strategy_market_value_cents: 101 }, outputs)).toEqual([]);
    expect(reconcile({ valuation_time: 't', strategy_market_value_cents: 100 }, outputs)).toEqual(table.rows);
  });
});
