import type { Row, Table } from './model';

export interface Point {
  t: number;
  y: number;
  row: Row;
}

// Plot coordinates may coincide even when two Arrow integers differ.
export function exactInteger(type: string, raw: unknown): bigint | undefined {
  const match = /^(u?)int(8|16|32|64)$/i.exec(type);
  if (!match) return;
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw)) return;
  } else if (typeof raw !== 'string' || !/^[+-]?\d{1,20}$/.test(raw)) return;
  const size = 1n << BigInt(match[2]!);
  const min = match[1] ? 0n : -(size / 2n);
  const value = BigInt(raw);
  return value >= min && value < min + size ? value : undefined;
}

export function timestamp(value: unknown) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d/.test(value)) return NaN;
  const normalized = value.replace(' ', 'T');
  return Date.parse(
    normalized.includes('T') && !/(Z|[+-]\d\d:?\d\d)$/i.test(normalized) ? normalized + 'Z' : normalized,
  );
}
export const timeLabel = (time: number) =>
  new Date(time)
    .toISOString()
    .replace('T', ' ')
    .replace(/\.000Z$|Z$/, '');
export function columns(table: Table) {
  const times = table.schema.filter(
    (c) => /^(date|timestamp)/i.test(c.type) || table.rows.some((r) => Number.isFinite(timestamp(r[c.name]))),
  );
  const values = table.schema.filter((c) => /^(u?int|float|double|decimal|halffloat)/i.test(c.type));
  const groups = table.schema.filter((c) => !times.includes(c) && !values.includes(c));
  return { times, values, groups };
}

// Keep the JSON type in the key. A display label can itself be a group value.
export const groupKey = (value: unknown): string =>
  value === undefined ? 'undefined' : JSON.stringify(value);

export function series(rows: Row[], time: string, value: string, group: string, key: string): Point[] {
  return rows
    .flatMap((row, i) => {
      if (group && groupKey(row[group]) !== key) return [];
      const raw = row[value];
      if ((typeof raw !== 'number' && typeof raw !== 'string') || raw === '') return [];
      const y = Number(raw);
      const t = time ? timestamp(row[time]) : i + 1;
      return Number.isFinite(t) && Number.isFinite(y) ? [{ t, y, row }] : [];
    })
    .sort((a, b) => a.t - b.t);
}
