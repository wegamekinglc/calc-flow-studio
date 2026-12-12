import { display, type Row, type Table } from './model';

export interface Point {
  t: number;
  y: number;
  row: Row;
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

export function series(rows: Row[], time: string, value: string, group: string, key: string): Point[] {
  return rows
    .flatMap((row, i) => {
      if (group && display(row[group]) !== key) return [];
      const raw = row[value];
      if ((typeof raw !== 'number' && typeof raw !== 'string') || raw === '') return [];
      const y = Number(raw);
      const t = time ? timestamp(row[time]) : i + 1;
      return Number.isFinite(t) && Number.isFinite(y) ? [{ t, y, row }] : [];
    })
    .sort((a, b) => a.t - b.t);
}
