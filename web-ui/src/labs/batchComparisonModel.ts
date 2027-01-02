import type { Table } from './model';
import { exactInteger } from './series';

type Field = Table['schema'][number];
const integer = (field: Field) => /^u?int(8|16|32|64)$/i.test(field.type);
const text = (field: Field) => /^(string|large_string|string_view)$/i.test(field.type);

function uniqueFields(table: Table) {
  const fields = new Map<string, Field | undefined>();
  for (const field of table.schema) {
    fields.set(field.name, fields.has(field.name) ? undefined : field);
  }
  return fields;
}

export function comparisonColumns(baseline: Table, current: Table) {
  const before = uniqueFields(baseline);
  const after = uniqueFields(current);
  const shared = current.schema.filter((field) =>
    field.name && after.get(field.name) && before.get(field.name)?.type === field.type,
  );
  return { keys: shared.filter((field) => integer(field) || text(field)), values: shared.filter(integer) };
}

function indexRows(table: Table, key: Field, value: Field, label: string) {
  const rows = new Map<string, { amount: bigint; count: number }>();
  for (const [i, row] of table.rows.entries()) {
    const raw = row[key.name];
    const id = text(key)
      ? (typeof raw === 'string' && raw.trim() ? raw : undefined)
      : exactInteger(key.type, raw)?.toString();
    if (id === undefined) throw new Error(`${label}第 ${i + 1} 行的业务键为空或无法精确读取。`);
    const amount = exactInteger(value.type, row[value.name]);
    if (amount === undefined) throw new Error(`${label}第 ${i + 1} 行的值为空或无法精确读取。`);
    rows.set(id, { amount, count: (rows.get(id)?.count ?? 0) + 1 });
  }
  return rows;
}

export interface Difference {
  key: string;
  kind: '新增' | '缺失' | '重复' | '差额';
  baseline: string;
  current: string;
  delta: string;
}

export function compareTables(baseline: Table, current: Table, keyName: string, valueName: string) {
  if ([baseline, current].some((table) => table.truncated || table.rows.length !== table.total_rows)) {
    throw new Error('预览已截断或行数不完整，无法对账。');
  }
  const { keys, values } = comparisonColumns(baseline, current);
  const key = keys.find((field) => field.name === keyName);
  const value = values.find((field) => field.name === valueName);
  if (!key || !value || keyName === valueName) throw new Error('请选择两份结果中同名同类型的业务键列和整数值列。');
  const before = indexRows(baseline, key, value, '基准批次');
  const after = indexRows(current, key, value, '当前批次');
  const changes: Difference[] = [];
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    const a = before.get(id);
    const b = after.get(id);
    if ((a?.count ?? 0) > 1 || (b?.count ?? 0) > 1) {
      changes.push({ key: id, kind: '重复', baseline: `${a?.count ?? 0} 行`, current: `${b?.count ?? 0} 行`, delta: '—' });
    } else if (!a || !b) {
      changes.push({
        key: id, kind: a ? '缺失' : '新增', baseline: a?.amount.toString() ?? '—',
        current: b?.amount.toString() ?? '—', delta: '—',
      });
    } else if (a.amount !== b.amount) {
      const delta = b.amount - a.amount;
      changes.push({
        key: id, kind: '差额', baseline: String(a.amount), current: String(b.amount),
        delta: delta > 0n ? '+' + delta : String(delta),
      });
    }
  }
  return changes;
}
