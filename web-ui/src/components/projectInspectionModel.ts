import { isSqlOperator, type NodeConfig, type ProjectDocument } from '../types';
import { hasLateOutput } from '../portNamesModel';

export interface LoweredNodeInspection {
  contract: '项目格式 v3（严格模式）';
  nodeId: string;
  nodeKind: NodeConfig['operator']['kind'];
  sourceExpressions: string[];
  state: string;
  watermark: string;
  staticInputs: string[];
  providerIdentity: string;
  copyBoundaries: string[];
}

const FIXED_TYPE_BYTES: ReadonlyMap<string, number> = new Map([
  ['bool', 1],
  ['int8', 1],
  ['uint8', 1],
  ['int16', 2],
  ['uint16', 2],
  ['int32', 4],
  ['uint32', 4],
  ['float32', 4],
  ['date32', 4],
  ['time32[s]', 4],
  ['int64', 8],
  ['uint64', 8],
  ['float64', 8],
  ['date64', 8],
  ['time64[us]', 8],
  ['timestamp[ms]', 8],
  ['timestamp[us]', 8],
  ['timestamp[us, UTC]', 8],
]);

const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;

const compareCanonicalKeys = (left: string, right: string): number => {
  if (left === right) return 0;
  return left < right ? -1 : 1;
};

const sortedJsonValue = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(sortedJsonValue);
  const mapping = record(value);
  if (!mapping) return value;
  const entries = Object.entries(mapping).sort(([left], [right]) =>
    compareCanonicalKeys(left, right));
  return Object.fromEntries(
    entries.map(([key, item]) => [key, sortedJsonValue(item)]),
  );
};

const stableJson = (value: unknown): string => JSON.stringify(sortedJsonValue(value));

const isString = (value: string | null): value is string => value !== null;

const outputName = (output: Record<string, unknown>): string =>
  typeof output.output === 'string' ? output.output : '?';

const rollingArguments = (output: Record<string, unknown>): string => {
  if (typeof output.input === 'string') return output.input;
  return [output.left, output.right]
    .filter((item): item is string => typeof item === 'string')
    .join(', ');
};

const numberDetail = (
  label: string,
  value: unknown,
  suffix = '',
): string | null => typeof value === 'number'
  ? `${label}=${value}${suffix}`
  : null;

const frameDetails = (value: unknown): string[] => {
  const frame = record(value);
  if (frame?.kind === 'rows') {
    return [numberDetail('rows', frame.size)].filter(isString);
  }
  if (frame?.kind === 'duration') {
    return [numberDetail('duration', frame.micros, 'µs')].filter(isString);
  }
  return [];
};

const detailSuffix = (details: readonly string[]): string =>
  details.length === 0 ? '' : `, ${details.join(', ')}`;

const rollingSource = (value: unknown): string => {
  const output = record(value) ?? {};
  const kind = typeof output.kind === 'string' ? output.kind : 'rolling';
  const details = [
    numberDetail('periods', output.periods),
    ...frameDetails(output.frame),
    numberDetail('min_periods', output.min_periods),
    numberDetail('ddof', output.ddof),
  ].filter(isString);
  return `${kind}(${rollingArguments(output)}${detailSuffix(details)})`
    + ` → ${outputName(output)}`;
};

const crossSectionSource = (value: unknown): string => {
  const output = record(value) ?? {};
  const kind = typeof output.kind === 'string' ? output.kind : 'cross_section';
  const input = typeof output.input === 'string' ? output.input : '?';
  const details = Object.entries(output)
    .filter(([key]) => !['kind', 'primitive_version', 'input', 'output'].includes(key))
    .map(([key, item]) => `${key}=${stableJson(item)}`);
  return `${kind}(${input}${detailSuffix(details)}) → ${outputName(output)}`;
};

const expressionSources = (
  operator: Extract<NodeConfig['operator'], { kind: 'expression' }>,
): string[] => [
  ...(operator.expression ? [operator.expression] : operator.select),
  ...(operator.filter ? [`filter ${operator.filter}`] : []),
];

const directSourceExpressions = (node: NodeConfig): string[] | null => {
  const operator = node.operator;
  if (operator.kind === 'expression') return expressionSources(operator);
  if (isSqlOperator(operator)) return [operator.query];
  if (operator.kind !== 'external') return null;
  return operator.options.expression === undefined
    ? []
    : [stableJson(operator.options.expression)];
};

const structuredSourceExpressions = (node: NodeConfig): string[] => {
  const operator = node.operator;
  if (operator.kind === 'rolling') return operator.spec.outputs.map(rollingSource);
  if (operator.kind === 'cross_section') {
    return operator.spec.outputs.map(crossSectionSource);
  }
  if (operator.kind === 'bounded_over') return operator.expressions.map(stableJson);
  if (operator.kind === 'bounded_order') return operator.by.map(stableJson);
  if (operator.kind === 'distinct') return operator.columns;
  if (operator.kind === 'window' || operator.kind === 'stream_join' || operator.kind === 'stream_asof_join') {
    return [stableJson(operator.spec)];
  }
  return [];
};

const sourceExpressions = (node: NodeConfig): string[] =>
  directSourceExpressions(node) ?? structuredSourceExpressions(node);

const inputSchemaCost = (node: NodeConfig): { fixed: number; variable: number } => {
  const fields = node.input_ports.find((port) => port.kind === 'table')?.schema ?? [];
  return fields.reduce(
    (cost, field) => {
      const width = FIXED_TYPE_BYTES.get(field.data_type);
      return width === undefined
        ? { ...cost, variable: cost.variable + 1 }
        : { ...cost, fixed: cost.fixed + width };
    },
    { fixed: 0, variable: 0 },
  );
};

const rowHistoryBound = (value: unknown): number | null => {
  const output = record(value);
  if (!output) return null;
  const frame = record(output.frame);
  const candidates = [
    typeof output.periods === 'number' ? output.periods : null,
    frame?.kind === 'rows' && typeof frame.size === 'number' ? frame.size : null,
  ].filter((item): item is number => item !== null);
  return candidates.length === 0 ? null : Math.max(...candidates);
};

const durationHistoryBound = (value: unknown): number | null => {
  const output = record(value);
  const frame = record(output?.frame);
  return frame?.kind === 'duration' && typeof frame.micros === 'number'
    ? frame.micros
    : null;
};

const maximum = (values: readonly (number | null)[]): number | null => {
  const present = values.filter((value): value is number => value !== null);
  return present.length === 0 ? null : Math.max(...present);
};

interface RollingBounds {
  rows: number | null;
  duration: number | null;
}

const rollingBounds = (outputs: readonly unknown[]): RollingBounds => ({
  rows: maximum(outputs.map(rowHistoryBound)),
  duration: maximum(outputs.map(durationHistoryBound)),
});

const rollingHistoryFacts = (bounds: RollingBounds): string[] => [
  bounds.rows === null ? null : `行窗口历史≤${bounds.rows} 行`,
  bounds.duration === null
    ? null
    : `时间窗口历史≤${bounds.duration}µs`,
].filter(isString);

const rollingStateFact = (node: NodeConfig): string => {
  if (node.operator.kind !== 'rolling') return 'unknown';
  const bounds = rollingBounds(node.operator.spec.outputs);
  const cost = inputSchemaCost(node);
  return [
    '有界',
    ...rollingHistoryFacts(bounds),
    `固定开销≥${cost.fixed} 字节/保留行`,
    `可变长度字段数=${cost.variable}`,
  ].join(' · ');
};

const stateFact = (node: NodeConfig): string => {
  const operator = node.operator;
  if (operator.kind === 'rolling') return rollingStateFact(node);
  if (operator.kind === 'cross_section') {
    const cost = inputSchemaCost(node);
    return [
      '受水位线确定的分组限制',
      '活动分组数取决于运行情况',
      `固定开销≥${cost.fixed} 字节/保留行`,
      `可变长度字段数=${cost.variable}`,
    ].join(' · ');
  }
  if (operator.kind === 'stream_join') {
    const { max_state_rows_per_side: rows, max_state_bytes_per_side: bytes } =
      operator.spec.limits;
    return `有界 · 行数≤${rows}（每侧） · 字节数≤${bytes}（每侧）`;
  }
  if (operator.kind === 'stream_asof_join') {
    const { max_state_rows: rows, max_state_bytes: bytes } = operator.spec.limits;
    return `有界 · 行数≤${rows}（合计） · 字节数≤${bytes}（合计）`;
  }
  if (operator.kind === 'bounded_over' || operator.kind === 'bounded_order' || operator.kind === 'distinct') {
    const { max_rows: rows, max_bytes: bytes } = operator.spec.state_budget;
    return `有界 · 行数≤${rows} · 字节数≤${bytes}`;
  }
  if (operator.kind === 'window') return '受声明的窗口限制';
  if (operator.kind === 'snapshot_sql') return '最新完整表 · 已纳入检查点的替换状态';
  if (operator.kind === 'aligned_snapshot_sql') return '按版本对齐完整快照 · 等待对齐的快照纳入检查点';
  if (operator.kind === 'sql' && operator.aggregate_output === 'changelog') {
    return '聚合状态 · 撤回和更新日志';
  }
  if (operator.kind === 'external') return '未声明提供方的生命周期';
  return '无状态';
};

const latePolicyKind = (value: unknown): string => {
  const policy = record(value);
  return typeof policy?.kind === 'string' ? policy.kind : 'unknown';
};

const watermarkFact = (node: NodeConfig): string => {
  const operator = node.operator;
  if (operator.kind === 'rolling' || operator.kind === 'cross_section') {
    return [
      hasLateOutput(node) ? '需要 · 仅用于输出' : '需要',
      `事件时间=${operator.spec.event_time}`,
      `允许迟到=${operator.spec.allowed_lateness_micros}µs`,
      `策略=${latePolicyKind(operator.spec.late_policy)}`,
    ].join(' · ');
  }
  if (operator.kind === 'stream_join') {
    return [
      '需要',
      `左侧=${operator.spec.left_event_time}`,
      `右侧=${operator.spec.right_event_time}`,
    ].join(' · ');
  }
  if (operator.kind === 'stream_asof_join') {
    return '两个输入都需要 · 严格超过左侧时间 · 空闲时等待';
  }
  if (operator.kind === 'bounded_over' || operator.kind === 'bounded_order' || operator.kind === 'distinct') {
    const history = operator.spec.history;
    return history.kind === 'closed_window'
      ? `到达水位线或文件结束时关闭 · 事件时间=${history.event_time_column}`
      : '有界输入结束时确定';
  }
  if (operator.kind === 'window') return '窗口最终结果需要水位线';
  if (operator.kind === 'external') {
    return '未声明提供方的水位线约定';
  }
  return '不需要';
};

type StaticInput = NonNullable<ProjectDocument['static_inputs']>[number];
type ExternalOperator = Extract<NodeConfig['operator'], { kind: 'external' }>;
type MatrixBackend = 'numpy' | 'jax';

const staticInputDescription = (input: StaticInput): string => input.kind === 'array'
  ? `${input.name} · 数组 · ${input.backend} · ${input.dtype} · [${input.shape.join(', ')}]`
  : `${input.name} · 数据表 · 字段数=${input.schema.length}`;

const nodeStaticInputs = (project: ProjectDocument, node: NodeConfig): StaticInput[] => {
  const declared = project.static_inputs ?? [];
  const requiredNames = new Set(
    node.input_ports.filter((port) => port.required).map((port) => port.name),
  );
  return declared.filter((input) => requiredNames.has(input.name));
};

const safeStaticBytes = (input: StaticInput): number | null => {
  if (input.kind !== 'array') return null;
  const width = FIXED_TYPE_BYTES.get(input.dtype);
  if (width === undefined) return null;
  let bytes = width;
  for (const dimension of input.shape) {
    bytes *= dimension;
    if (!Number.isSafeInteger(bytes)) return null;
  }
  return bytes;
};

const matrixBackend = (operator: ExternalOperator): MatrixBackend | null => {
  if (operator.name !== 'symbolic_matrix' || operator.version !== '1') return null;
  if (operator.provider === 'numpy' || operator.provider === 'jax') {
    return operator.provider;
  }
  return null;
};

const isNonEmptyStringArray = (value: unknown): value is string[] =>
  Array.isArray(value)
  && value.length > 0
  && value.every((item) => typeof item === 'string' && item.length > 0);

const hasUniqueItems = (values: readonly string[]): boolean =>
  new Set(values).size === values.length;

const isUniqueStringArray = (value: unknown): value is string[] =>
  isNonEmptyStringArray(value) && hasUniqueItems(value);

const hasExactKeys = (
  value: Record<string, unknown>,
  expected: readonly string[],
): boolean => JSON.stringify(Object.keys(value).sort(compareCanonicalKeys))
  === JSON.stringify(expected);

const isExactPort = (
  port: NodeConfig['input_ports'][number],
  name: string,
  kind: 'table' | 'array',
): boolean => hasExactKeys(port, ['kind', 'name', 'required', 'schema'])
  && port.name === name
  && port.kind === kind
  && port.required
  && port.schema.length === 0;

const hasExactMatrixPorts = (node: NodeConfig): boolean => {
  if (node.input_ports.length !== 2 || node.output_ports.length !== 1) return false;
  const tableInput = node.input_ports.at(0);
  const weightsInput = node.input_ports.at(1);
  const tableOutput = node.output_ports.at(0);
  if (tableInput === undefined || weightsInput === undefined || tableOutput === undefined) {
    return false;
  }
  return isExactPort(tableInput, 'input', 'table')
    && isExactPort(weightsInput, 'weights', 'array')
    && isExactPort(tableOutput, 'output', 'table');
};

const isExpressionLeaf = (value: unknown, operation: string): boolean => {
  const expression = record(value);
  return expression !== null
    && hasExactKeys(expression, ['op'])
    && expression.op === operation;
};

const isRecognizedMatrixExpression = (value: unknown): boolean => {
  const expression = record(value);
  return expression !== null
    && hasExactKeys(expression, ['left', 'op', 'right'])
    && expression.op === 'matmul'
    && isExpressionLeaf(expression.left, 'input')
    && isExpressionLeaf(expression.right, 'weights');
};

const hasStaticWeightIdentity = (
  input: unknown,
  backend: MatrixBackend,
): boolean => {
  const rawInput = record(input);
  if (rawInput === null) return false;
  if (!hasExactKeys(
    rawInput,
    ['backend', 'dtype', 'kind', 'mutability', 'name', 'shape'],
  )) return false;
  if (rawInput.kind !== 'array') return false;
  if (rawInput.name !== 'weights') return false;
  if (rawInput.mutability !== 'static') return false;
  if (rawInput.backend !== backend) return false;
  return rawInput.dtype === 'float32' || rawInput.dtype === 'float64';
};

const hasStaticWeightShape = (
  input: StaticInput,
  columns: readonly string[],
  names: readonly string[],
): boolean => input.kind === 'array'
  && input.shape.length === 2
  && input.shape[0] === columns.length
  && input.shape[1] === names.length;

const hasExactStaticWeights = (
  staticInputs: readonly StaticInput[],
  backend: MatrixBackend,
  columns: readonly string[],
  names: readonly string[],
): boolean => {
  if (staticInputs.length !== 1) return false;
  const input = staticInputs.at(0);
  if (input === undefined) return false;
  return hasStaticWeightIdentity(input, backend)
    && hasStaticWeightShape(input, columns, names);
};

interface MatrixOptions {
  columns: string[];
  names: string[];
}

const recognizedMatrixOptions = (
  options: Record<string, unknown>,
): MatrixOptions | null => {
  if (!hasExactKeys(options, ['columns', 'expression', 'names'])) return null;
  if (!isUniqueStringArray(options.columns)) return null;
  if (!isUniqueStringArray(options.names)) return null;
  return isRecognizedMatrixExpression(options.expression)
    ? { columns: options.columns, names: options.names }
    : null;
};

interface SymbolicMatrixFacts {
  backend: MatrixBackend;
  columnCount: number;
}

const symbolicMatrixFacts = (
  node: NodeConfig,
  staticInputs: readonly StaticInput[],
): SymbolicMatrixFacts | null => {
  if (node.operator.kind !== 'external') return null;
  const backend = matrixBackend(node.operator);
  if (backend === null || !hasExactMatrixPorts(node)) return null;
  if (!hasExactKeys(
    node.operator,
    ['kind', 'name', 'options', 'provider', 'version'],
  )) return null;
  const options = recognizedMatrixOptions(node.operator.options);
  if (options === null) return null;
  return hasExactStaticWeights(staticInputs, backend, options.columns, options.names)
    ? { backend, columnCount: options.columns.length }
    : null;
};

const copyBoundaries = (
  node: NodeConfig,
  staticInputs: readonly StaticInput[],
): string[] => {
  const matrix = symbolicMatrixFacts(node, staticInputs);
  if (matrix === null) return [];
  const staticFacts = staticInputs.map((input) => {
    const bytes = safeStaticBytes(input);
    return `静态输入 ${input.name} → 提供方 · 字节数=${bytes ?? 'runtime'}`;
  });
  return [
    `表 → 稠密数组 · 列数=${matrix.columnCount} · 行数取决于运行情况`,
    ...(matrix.backend === 'jax' ? ['主机 → 设备 · 后端为 JAX'] : []),
    ...staticFacts,
    '数组 → 表 · 保留行数',
  ];
};

export const inspectLoweredNode = (
  project: ProjectDocument,
  node: NodeConfig,
): LoweredNodeInspection => {
  const staticInputs = nodeStaticInputs(project, node);
  return {
    contract: '项目格式 v3（严格模式）',
    nodeId: node.id,
    nodeKind: node.operator.kind,
    sourceExpressions: sourceExpressions(node),
    state: stateFact(node),
    watermark: watermarkFact(node),
    staticInputs: staticInputs.map(staticInputDescription),
    providerIdentity: node.operator.kind === 'external'
      ? `${node.operator.provider}:${node.operator.name}@${node.operator.version}`
      : 'Calc Flow 内置算子',
    copyBoundaries: copyBoundaries(node, staticInputs),
  };
};
