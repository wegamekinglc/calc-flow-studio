import type { Edge } from '@xyflow/react';
import type { CalculationFlowNode as FlowNode } from '../components/CalculationNode';
import type { ProjectDocument } from '../types';
import { externalOutputs } from '../portNamesModel';
import { externalInputs, sourceVersion } from './model';
import { outputKey, outputName, titleOf } from './labels';

export interface MetricInput {
  port: string;
  target: string;
  binding: string;
  title: string;
  name: string;
  version?: string;
  role: 'stream' | 'table' | 'file';
  fields: { name: string; data_type: string }[];
}

export function metricInputs(p: ProjectDocument) {
  const inputs: MetricInput[] = [];
  const example = /^market_value_[a-f0-9]{32}$/.test(p.id);
  const ports = externalInputs(p.graph);
  for (const source of p.runtime.mode === 'stream' ? p.sources : p.data_sources) {
    const stream = 'binding' in source;
    const binding = stream ? source.binding : source.input;
    const link = ports.find((i) => i.binding === binding);
    const node = p.graph.nodes.find((n) => n.id === link?.id);
    const raw = stream ? source.binding : source.id;
    const version = stream ? null : /^(.+)__v(\d+)_\d+$/.exec(raw);
    const sampleFile = version?.[2] === '0' && version[1] !== 'intraday_quotes';
    const name =
      example && binding === 'left'
        ? 'market_quotes'
        : example && binding === 'input'
          ? 'trade_flows'
          : (version?.[1] ?? raw);
    let fields = stream
      ? source.schema
      : (node?.input_ports.find((f) => f.name === link?.port)?.schema ?? []);
    if (!fields.length && !stream && Array.isArray(source.data)) {
      const row = source.data[0];
      if (row && typeof row === 'object')
        fields = Object.entries(row).map(([name, v]) => ({
          name,
          data_type:
            typeof v === 'number'
              ? Number.isInteger(v)
                ? 'int64'
                : 'float64'
              : typeof v === 'boolean'
                ? 'bool'
                : 'string',
          nullable: true,
        }));
    }
    inputs.push({
      binding,
      target: link?.id ?? '',
      port: link?.port ?? binding,
      role: stream
        ? 'stream'
        : source.format === 'inline_json' || (version && !sampleFile)
          ? 'table'
          : 'file',
      name,
      title: sampleFile && name === 'market_quotes' ? '合约行情' : titleOf(name),
      version: version ? sourceVersion(Number(version[2])) : undefined,
      fields,
    });
  }
  if (
    example &&
    p.graph.nodes.some(
      (n) =>
        n.id === 'apply_initial_positions' &&
        n.operator.kind === 'sql' &&
        n.operator.query.includes('initial_positions.parquet'),
    )
  ) {
    inputs.push({
      binding: 'initial_positions',
      target: 'apply_initial_positions',
      port: '',
      role: 'table',
      name: 'initial_positions',
      title: '期初持仓',
      fields: [
        { name: 'contract', data_type: 'string' },
        { name: 'initial_position', data_type: 'int64' },
      ],
    });
  }
  return inputs.sort((a, b) => Number(b.name === 'market_quotes') - Number(a.name === 'market_quotes'));
}

// Display-only nodes never enter the project, its connections or its saved positions.
export function displayFlow(
  project: ProjectDocument,
  nodes: FlowNode[],
  edges: Edge[],
  inputs: MetricInput[],
  expanded: boolean,
  selected: string,
  measurements: ReadonlyMap<string, FlowNode['measured']>,
) {
  const outputs = externalOutputs(project.graph);
  const summary =
    inputs.some((i) => i.name === 'initial_positions' && !i.port) &&
    nodes.length === (project.runtime.mode === 'stream' ? 7 : 6) &&
    ['asof_join', 'positions', 'mark_to_market', 'strategy_market_value', 'contract_market_value'].every(
      (id) => nodes.some((n) => n.id === id),
    ) &&
    edges.some((e) => e.source === 'apply_initial_positions' && e.target === 'mark_to_market') &&
    outputs.length === 2;
  const compact = summary && !expanded;
  const picture: FlowNode[] = [];
  const wires: Edge[] = [];
  function wire(from: string, to: string, port: string, source = 'output') {
    wires.push({
      id: 'display:' + from + '>' + to + ':' + port,
      source: from,
      target: to,
      targetHandle: port,
      sourceHandle: source,
      selectable: false,
      deletable: false,
    });
  }
  function extra(
    id: string,
    x: number,
    y: number,
    role: MetricInput['role'] | 'result',
    target: string,
    title: string,
    caption: string,
    version?: string,
  ) {
    const result = role === 'result';
    picture.push({
      id,
      position: { x, y },
      type: 'calculation',
      measured: measurements.get(id),
      draggable: false,
      connectable: false,
      deletable: false,
      selectable: false,
      data: {
        label: caption,
        title,
        caption,
        version,
        kind: 'sql',
        role,
        target,
        inputPorts: result ? ['input'] : [],
        outputPorts: result ? [] : ['output'],
      },
    });
  }
  if (compact) {
    const positions: Record<string, [number, number]> = {
      asof_join: [222, 65],
      mark_to_market: [450, 129],
      contract_market_value: [668, 58],
      strategy_market_value: [668, 211],
    };
    for (const n of nodes) {
      const xy = positions[n.id];
      if (!xy) continue;
      const join = n.id === 'asof_join',
        mark = n.id === 'mark_to_market';
      picture.push({
        ...n,
        position: { x: xy[0], y: xy[1] },
        draggable: false,
        connectable: false,
        deletable: false,
        data: {
          ...n.data,
          role: join || mark ? undefined : 'result',
          caption: join
            ? 'SUM · ASOF JOIN'
            : mark
              ? 'DataFusion SQL'
              : n.id === 'strategy_market_value'
                ? 'SUM · ' + (project.runtime.mode === 'stream' ? '1 μs' : '按时刻')
                : '明细输出',
          inputPorts: mark || join ? ['left', 'right'] : ['input'],
          outputPorts: mark || join ? ['output'] : [],
        },
      });
    }
    wire('asof_join', 'mark_to_market', 'left');
    wire('mark_to_market', 'strategy_market_value', 'input');
    wire('mark_to_market', 'contract_market_value', 'input');
  } else {
    picture.push(...nodes);
    wires.push(...edges);
  }
  const counts = new Map<string, number>();
  for (const [i, s] of inputs.entries()) {
    const dest = nodes.find((n) => n.id === s.target);
    if (!dest || (!compact && !s.port)) continue;
    const id = 'input:' + s.binding;
    const index = counts.get(dest.id) ?? 0;
    counts.set(dest.id, index + 1);
    const siblings = inputs.filter((x) => x.target === s.target && x.port).length;
    extra(
      id,
      compact ? 0 : dest.position.x - 230,
      compact ? i * 129 : dest.position.y + 120 * (index - (siblings - 1) / 2),
      s.role,
      s.target,
      s.title,
      s.name,
      s.version,
    );
    if (compact) wire(id, i === 2 ? 'mark_to_market' : 'asof_join', i === 0 ? 'left' : 'right');
    else wire(id, s.target, s.port);
  }
  if (!compact)
    for (const out of outputs) {
      const origin = nodes.find((n) => n.id === out.nodeId);
      if (!origin) continue;
      const siblings = outputs.filter((o) => o.nodeId === out.nodeId);
      const id = 'output:' + out.binding;
      extra(
        id,
        origin.position.x + 230,
        origin.position.y + (siblings.indexOf(out) - (siblings.length - 1) / 2) * 117,
        'result',
        out.nodeId,
        outputName(out.binding),
        outputKey(out.binding),
      );
      wire(out.nodeId, id, 'input', out.port);
    }
  return {
    summary,
    compact,
    picture,
    wires: wires.map((e) => ({
      ...e,
      animated: false,
      className: e.source === selected || e.target === selected ? 'hot' : '',
    })),
  };
}
