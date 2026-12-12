import type { components } from '../api/schema';
import { derivedInputNames } from '../portNamesModel';
import { blankProject, type ProjectDocument, type ProjectSourceBinding } from '../types';

type Models = components['schemas'];
export type Source = Models['SourceVersion'];
export type Header = Models['SourceHeader'];
export type Draft = Models['SourceDraft'];
export type Field = Models['LabField'];
export type Sample = Models['SourceSample'];
export type Ref = Models['InputRef'];
export type ResultRun = Models['ResultRun'];
export type RunPlan = Models['RunPlan'];
export type Table = Models['TableOutputPreview'];
export type Row = Table['rows'][number];
export type Graph = ProjectDocument['graph'];
export type Lab = 'data' | 'metric' | 'results';
export type View = 'table' | 'chart' | 'lineage';

export const dateLabel = (date: string) => new Date(date).toLocaleString('zh-CN', { hour12: false });
export const display = (value: unknown): string =>
  value == null ? '∅' : typeof value === 'object' ? JSON.stringify(value) : String(value);
export const problem = (error: unknown) => (error instanceof Error ? error.message : '操作失败');
export const kinds = { stream: '流式数据', table: '数据表', file: '文件' };
// Published versions start at one. Version zero belongs to the bundled samples.
export const sourceVersion = (version: number) => (version === 0 ? '内置样例' : 'v' + version);
export const roles = { value: '普通字段', dimension: '维度', event_time: '事件时间', sequence: '序列号' };
export const blankField = (): Field => ({
  name: '',
  data_type: 'string',
  nullable: true,
  role: 'value',
  description: '',
});
export const newDraft = (): Draft => ({
  key: '',
  name: '',
  kind: 'table',
  format: 'csv',
  origin: '',
  content: '',
  fields: [],
  parent: 0,
  delay_ms: 1000,
});

export function findSource(headers: Header[], ref: Ref, at?: string) {
  const matches = headers.filter(
    (h) =>
      h.signature === ref.signature &&
      (!at || h.version === 0 || (h.published && Date.parse(h.published) <= Date.parse(at))) &&
      (h.kind === 'stream'
        ? ref.label === 'file'
        : ref.label.startsWith(`${h.key}__v${h.version}_`) || (h.version === 0 && ref.label === h.key)),
  );
  return matches.length === 1 ? matches[0] : undefined;
}

export function externalInputs(graph: Graph) {
  const linked = new Set(graph.edges.map((e) => e.target_node + '.' + e.target_port));
  const inputs = graph.nodes.flatMap((node) =>
    derivedInputNames(node)
      .filter((port) => !linked.has(node.id + '.' + port))
      .map((port) => ({ id: node.id, port })),
  );
  return inputs.map((p) => ({
    ...p,
    binding: inputs.filter((i) => i.port === p.port).length > 1 ? p.id + '.' + p.port : p.port,
  }));
}

const file = { name: 'file', provider: 'calc-flow-connectors', version: '2.0.0' };

export function bindSource(project: ProjectDocument, source: Source, input: string): ProjectDocument {
  const { definition: d, version, sample } = source;
  if ((project.runtime.mode === 'stream') !== (d.kind === 'stream')) {
    throw new Error('该版本与指标运行模式不兼容');
  }
  const schema = d.fields.map(({ name, data_type, nullable }) => ({ name, data_type, nullable }));
  const endpoint = externalInputs(project.graph).find((i) => i.binding === input);
  if (!endpoint) throw new Error('此输入端口已不存在');
  const graph = {
    ...project.graph,
    nodes: project.graph.nodes.map((node) =>
      node.id !== endpoint.id
        ? node
        : {
            ...node,
            input_ports: (node.input_ports.length
              ? node.input_ports
              : derivedInputNames(node).map((name) => ({
                  name,
                  kind: 'table' as const,
                  required: true,
                  schema: [],
                }))
            ).map((port) => (port.name === endpoint.port ? { ...port, schema } : port)),
          },
    ),
  };
  if (d.kind !== 'stream') {
    const others = project.data_sources.filter((s) => s.input !== input);
    const prefix = `${d.key}__v${version}_`;
    let i = 1;
    while (others.some((s) => s.id === prefix + i)) i++;
    return {
      ...project,
      graph,
      data_sources: [...others, { id: prefix + i, input, format: 'arrow_ipc', data: sample.ipc }],
    };
  }
  const time = d.fields.find((f) => f.role === 'event_time');
  const binding: ProjectSourceBinding = {
    binding: input,
    connector: file,
    format: null,
    options: {
      path: d.origin,
      format: d.format,
      ...(d.format === 'parquet' ? {} : { schema }),
      ...(version === 0 ? { max_batch_rows: 2 } : {}),
    },
    secrets: {},
    schema,
    watermark: time
      ? { policy: 'bounded_out_of_orderness', column: time.name, delay_ms: d.delay_ms, emit_interval_ms: 0 }
      : { policy: 'disabled' },
  };
  return { ...project, graph, sources: [...project.sources.filter((s) => s.binding !== input), binding] };
}

export function fromSource(source: Source): ProjectDocument {
  const project = blankProject();
  project.name = source.definition.name + ' · 指标';
  const query =
    source.version === 0 && source.definition.key === 'intraday_quotes'
      ? 'SELECT event_time, contract, price, volume,\n       ROUND(price * volume, 2) AS turnover\nFROM input\nORDER BY event_time'
      : 'SELECT * FROM input';
  project.graph.nodes = [
    {
      id: 'calculate',
      position: { x: 80, y: 100 },
      input_ports: [{ name: 'input', kind: 'table', required: true, schema: [] }],
      output_ports: [],
      operator: { kind: 'sql', aliases: ['input'], query, udfs: [] },
    },
  ];
  project.data_sources = [];
  if (source.definition.kind === 'stream') {
    project.runtime = {
      mode: 'stream',
      options: { checkpoint_interval_ms: 30000, max_batch_rows: 10000, max_batch_bytes: 67108864 },
    };
    project.sinks = [
      {
        binding: 'output',
        connector: file,
        format: null,
        delivery: 'at_least_once',
        secrets: {},
        options: { path: '.calc-flow-output/' + project.id, output: 'results' },
      },
    ];
  }
  return bindSource(project, source, 'input');
}

export function changes(before: Field[], after: Field[]) {
  return before.flatMap((f) => {
    const next = after.find((n) => n.name === f.name);
    if (!next) return [f.name + ' 被移除或重命名'];
    if (next.data_type !== f.data_type) return [f.name + ' 类型变化'];
    if (next.nullable && !f.nullable) return [f.name + ' 允许空值'];
    if (next.role !== f.role) return [f.name + ' 角色变化'];
    return [];
  });
}
