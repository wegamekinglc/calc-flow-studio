import type { NodeConfig, OutputPreview } from '../types';
import { externalOutputs } from '../portNamesModel';
import { externalInputs, findSource, sourceVersion, type Header, type Row, type RunPlan } from './model';

export interface Vertex {
  key: string;
  title: string;
  kind: string;
  details: string;
  source?: Header;
  node?: string;
  level: number;
  fields: string[];
  x: number;
  y: number;
}

export const formula = (node: NodeConfig) => {
  const op = node.operator;
  if (op.kind === 'sql' || op.kind === 'snapshot_sql') return op.query;
  if (op.kind === 'expression') return op.expression;
  return JSON.stringify(op, null, 2);
};

// Restrict field inference to direct, single-input projections. Complex operators
// still have exact graph edges and their submitted configuration available.
export function dependencies(node: NodeConfig, fields: string[]): string[] {
  const op = node.operator;
  if (op.kind !== 'sql' && op.kind !== 'expression' && op.kind !== 'snapshot_sql') return [];
  if (op.kind !== 'expression' && op.aliases.length !== 1) return [];
  const text = formula(node).trim();
  const select = /^select\s+([\s\S]+?)\s+from\s+[\w"]+(?:\s+(?:group by|order by|where)\s+[^;]*)?;?$/i.exec(
    text,
  )?.[1];
  if (op.kind !== 'expression' && !select) return [];
  if (select && /\b(select|join|union|case|over)\b|['"]|\([^)]*,/.test(select.toLowerCase())) return [];
  const expressions = (select ?? text).split(/[,;]/).map((v) => v.trim());
  const deps = fields.flatMap((field) => {
    for (const expr of expressions) {
      const parts = select ? expr.split(/\s+as\s+/i) : expr.split('=').reverse();
      if ((parts.at(-1) ?? '').trim().toLowerCase() !== field.toLowerCase()) continue;
      const rhs = parts[0] ?? '';
      if (!/^[\w\s+*/%().-]+$/.test(rhs)) return [];
      return [...rhs.matchAll(/\b[a-z_]\w*\b(?!\s*[(.])/gi)].map((m) => m[0]);
    }
    return expressions.includes('*') ? [field] : [];
  });
  return [...new Set(deps)];
}

export function lineage(plan: RunPlan, output: string, field: string, headers: Header[], at: string) {
  const graph = plan.graph;
  const end = externalOutputs(graph).find((o) => o.binding === output || o.nodeId + '.' + o.port === output);
  const nodes = new Map(graph.nodes.map((n) => [n.id, n]));
  const vertices = new Map<string, Vertex>();
  const links: { from: string; to: string; port: string }[] = [];
  const inputs = externalInputs(graph);
  const visit = (id: string, fields: string[]): number => {
    const existing = vertices.get(id);
    if (existing) return existing.level;
    const n = nodes.get(id);
    if (!n) return 0;
    const v: Vertex = {
      key: id,
      node: id,
      title: id,
      kind: n.operator.kind,
      details: formula(n),
      level: 1,
      fields,
      x: 0,
      y: 0,
    };
    vertices.set(id, v);
    const upstream = dependencies(n, fields);
    for (const edge of graph.edges.filter((e) => e.target_node === id)) {
      links.push({ from: edge.source_node, to: id, port: edge.target_port });
      v.level = Math.max(v.level, visit(edge.source_node, upstream) + 1);
    }
    for (const input of inputs.filter((i) => i.id === id)) {
      const ref = plan.inputs.find((i) => i.port === input.binding);
      const source = ref && findSource(headers, ref, at);
      const key = 'input:' + input.binding;
      const schema = n.input_ports.find((p) => p.name === input.port)?.schema;
      const details = [
        source ? source.key + ' · ' + sourceVersion(source.version) : ref?.label,
        '输入端口 ' + input.binding,
        ...(schema?.map((f) => f.name + '  ' + f.data_type) ?? ref?.fields ?? []),
      ].join('\n');
      vertices.set(key, {
        key,
        title: source?.name ?? ref?.label ?? input.binding,
        kind: '输入 · ' + input.binding,
        details,
        source,
        fields: upstream,
        level: v.level - 1,
        x: 0,
        y: 0,
      });
      links.push({ from: key, to: id, port: input.port });
    }
    return v.level;
  };
  if (!end) return null;
  const level = visit(end.nodeId, field ? [field] : []) + 1;
  vertices.set('output:' + output, {
    key: 'output:' + output,
    title: output,
    kind: '结果',
    details: output,
    level,
    fields: field ? [field] : [],
    x: 0,
    y: 0,
  });
  links.push({ from: end.nodeId, to: 'output:' + output, port: end.port });
  const list = [...vertices.values()];
  const lanes = Array.from({ length: level + 1 }, (_, i) => list.filter((v) => v.level === i));
  const height = Math.max(240, ...lanes.map((l) => l.length * 110 + 24));
  for (const lane of lanes)
    lane.forEach((v, i) => {
      v.x = v.level * 184 + 16;
      v.y = (height - lane.length * 110) / 2 + i * 110 + 14;
      const next = links.find((l) => l.from === v.key);
      const target = next && vertices.get(next.to);
      if (target && lane.length === 1 && !v.node) {
        const peers = lanes[target.level] ?? [];
        v.y = (height - peers.length * 110) / 2 + peers.indexOf(target) * 110 + 14;
      }
    });
  return { vertices, links, height, width: (level + 1) * 184, root: end.nodeId };
}

// Show a reconciliation only if the actual sibling output adds up exactly.
export function reconcile(row: Row, outputs: Record<string, OutputPreview>) {
  const detail = outputs['contract_market_value.output'];
  if (detail?.kind !== 'table' || row.valuation_time == null || row.strategy_market_value_cents == null)
    return [];
  const rows = detail.rows.filter((r) => r.valuation_time === row.valuation_time);
  const cents = rows.map((r) => r.market_value_cents);
  if (!cents.every((c) => typeof c === 'number' && Number.isSafeInteger(c))) return [];
  return cents.reduce((total, c) => total + c, 0) === row.strategy_market_value_cents ? rows : [];
}
