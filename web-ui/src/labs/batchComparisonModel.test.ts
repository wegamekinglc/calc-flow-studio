import { expect, it } from 'vitest';
import { compareTables } from './batchComparisonModel';
import type { Table } from './model';

const table = (rows: Table['rows'], keyType = 'string'): Table => ({
  kind: 'table', metadata: {}, total_rows: rows.length, truncated: false, rows,
  schema: [
    { name: 'id', type: keyType, nullable: true },
    { name: 'amount', type: 'int64', nullable: true },
  ],
});

it('aligns original rows by key, independent of ordering and integer wire representation', () => {
  const before = table([{ id: '001', amount: 3 }, { id: '1', amount: 7 }]);
  const after = table([{ id: '1', amount: '7' }, { id: '001', amount: 3 }]);
  expect(compareTables(before, after, 'id', 'amount')).toEqual([]);
  const large = '9007199254740992';
  const next = '9007199254740993';
  const a = table([{ id: next, amount: large }, { id: large, amount: 5 }], 'uint64');
  const b = table([{ id: large, amount: 4 }, { id: next, amount: next }], 'uint64');
  expect(compareTables(a, b, 'id', 'amount')).toEqual([
    expect.objectContaining({ key: next, delta: '+1' }),
    expect.objectContaining({ key: large, delta: '-1' }),
  ]);
});

it('lists added, missing and duplicate keys without pairing ambiguous rows', () => {
  const a = table([{ id: 'D', amount: 5 }, { id: 'D', amount: 7 }, { id: 'M', amount: 1 }]);
  const b = table([{ id: 'D', amount: 5 }, { id: 'A', amount: 0 }]);
  expect(compareTables(a, b, 'id', 'amount')).toEqual([
    expect.objectContaining({ key: 'D', kind: '重复', delta: '—' }),
    expect.objectContaining({ key: 'M', kind: '缺失', baseline: '1' }),
    expect.objectContaining({ key: 'A', kind: '新增', current: '0' }),
  ]);
});

it('rejects incomplete outputs, invalid keys and amounts, unsafe numbers and mismatched types on either side', () => {
  const full = table([{ id: '1', amount: 1 }]);
  for (const bad of [
    { ...full, truncated: true }, { ...full, total_rows: 2 },
    table([{ id: null, amount: 1 }]), table([{ id: '', amount: 1 }]),
    table([{ id: '1', amount: null }]), table([{ id: '1', amount: 9007199254740992 }]),
    table([{ id: 1, amount: 1 }], 'int32'),
    { ...full, schema: [...full.schema, ...full.schema] },
    { ...full, schema: full.schema.map((c) => c.name === 'amount' ? { ...c, type: 'uint64' } : c) },
  ]) {
    expect(() => compareTables(full, bad, 'id', 'amount')).toThrow();
    expect(() => compareTables(bad, full, 'id', 'amount')).toThrow();
  }
  const unsafe = table([{ id: 9007199254740992, amount: 1 }], 'int64');
  expect(() => compareTables(unsafe, unsafe, 'id', 'amount')).toThrow();
});
