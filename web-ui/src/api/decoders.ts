import type { JobEvent } from '../types';
import type { components } from './schema';

type CapabilitiesResponse = components['schemas']['CapabilitiesResponse'];
type JobOutputsResponse = components['schemas']['JobOutputsResponse'];
type JobResponse = components['schemas']['JobResponse'];
type RunResponse = components['schemas']['RunResponse'];
type ValidationReport = components['schemas']['ValidationReport'];

export class ApiContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ApiContractError';
  }
}

const fail = (path: string, message: string): never => {
  throw new ApiContractError(`${path}: ${message}`);
};

const objectAt = (value: unknown, path: string): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return fail(path, 'expected an object');
  }
  return value as Record<string, unknown>;
};

const exactKeys = (
  value: Record<string, unknown>,
  keys: readonly string[],
  path: string,
): void => {
  const expected = new Set(keys);
  const extra = Object.keys(value).find((key) => !expected.has(key));
  if (extra) fail(`${path}.${extra}`, 'extra fields are forbidden');
  const missing = keys.find((key) => !(key in value));
  if (missing) fail(`${path}.${missing}`, 'field is required');
};

const stringAt = (value: unknown, path: string): string => {
  if (typeof value !== 'string') return fail(path, 'expected a string');
  return value;
};

const booleanAt = (value: unknown, path: string): boolean => {
  if (typeof value !== 'boolean') return fail(path, 'expected a boolean');
  return value;
};

const integerAt = (value: unknown, path: string, minimum = 0): number => {
  if (!Number.isInteger(value) || (value as number) < minimum) {
    return fail(path, `expected an integer greater than or equal to ${minimum}`);
  }
  return value as number;
};

const arrayAt = (value: unknown, path: string): unknown[] => {
  if (!Array.isArray(value)) return fail(path, 'expected an array');
  return value;
};

const literalAt = <T extends string>(
  value: unknown,
  allowed: readonly T[],
  path: string,
): T => {
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    return fail(path, `expected ${allowed.map((item) => `'${item}'`).join(' or ')}`);
  }
  return value as T;
};

const stringArrayAt = (
  value: unknown,
  allowed: readonly string[] | null,
  path: string,
): void => {
  arrayAt(value, path).forEach((item, index) => {
    const itemPath = `${path}[${index}]`;
    const decoded = stringAt(item, itemPath);
    if (allowed && !allowed.includes(decoded)) {
      fail(itemPath, `unsupported value '${decoded}'`);
    }
  });
};

const jsonAt = (value: unknown, path: string, depth = 0): void => {
  if (depth > 32) fail(path, 'JSON value exceeds maximum depth 32');
  if (
    value === null
    || typeof value === 'string'
    || typeof value === 'boolean'
  ) return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) fail(path, 'JSON numbers must be finite');
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => jsonAt(item, `${path}[${index}]`, depth + 1));
    return;
  }
  const record = objectAt(value, path);
  Object.entries(record).forEach(([key, item]) => {
    jsonAt(item, `${path}.${key}`, depth + 1);
  });
};

const providerPortAt = (value: unknown, path: string): void => {
  const port = objectAt(value, path);
  exactKeys(port, ['name', 'kind', 'required'], path);
  stringAt(port.name, `${path}.name`);
  literalAt(port.kind, ['table', 'array'], `${path}.kind`);
  booleanAt(port.required, `${path}.required`);
};

const providerOptionsAt = (value: unknown, path: string): void => {
  if (value === null) return;
  const schema = objectAt(value, path);
  exactKeys(schema, ['fields', 'additionalProperties'], path);
  if (schema.additionalProperties !== false) {
    fail(`${path}.additionalProperties`, 'expected false');
  }
  arrayAt(schema.fields, `${path}.fields`).forEach((item, index) => {
    const fieldPath = `${path}.fields[${index}]`;
    const field = objectAt(item, fieldPath);
    exactKeys(field, ['name', 'valueType', 'required'], fieldPath);
    stringAt(field.name, `${fieldPath}.name`);
    literalAt(
      field.valueType,
      ['string', 'integer', 'number', 'boolean'],
      `${fieldPath}.valueType`,
    );
    booleanAt(field.required, `${fieldPath}.required`);
  });
};

const capabilityLifecycleAt = (
  path: string,
  fields: {
    modes: unknown;
    finality: unknown;
    stateful: unknown;
    microbatchInvariant: unknown;
    requiresWatermark: unknown;
    checkpointSupport: unknown;
    stateVersion: unknown;
    deterministic: unknown;
    replaySafe: unknown;
  },
): void => {
  const modes = arrayAt(fields.modes, `${path}.modes`);
  stringArrayAt(modes, ['batch', 'stream'], `${path}.modes`);
  if (modes.length === 0) {
    fail(`${path}.modes`, 'expected at least one execution mode');
  }
  literalAt(
    fields.finality,
    ['per_row_final', 'group_final_append_only', 'unproven'],
    `${path}.finality`,
  );
  booleanAt(fields.stateful, `${path}.stateful`);
  booleanAt(fields.microbatchInvariant, `${path}.microbatchInvariant`);
  booleanAt(fields.requiresWatermark, `${path}.requiresWatermark`);
  literalAt(
    fields.checkpointSupport,
    ['stateless', 'checkpointed_stateful', 'unproven'],
    `${path}.checkpointSupport`,
  );
  if (fields.stateVersion === null) {
    if (fields.checkpointSupport === 'checkpointed_stateful') {
      fail(`${path}.stateVersion`, 'must be a positive integer when checkpointed_stateful');
    }
  } else {
    integerAt(fields.stateVersion, `${path}.stateVersion`);
    if (
      typeof fields.stateVersion === 'number'
      && fields.stateVersion < 1
    ) {
      fail(`${path}.stateVersion`, 'expected a positive state layout version');
    }
    if (fields.checkpointSupport !== 'checkpointed_stateful') {
      fail(
        `${path}.stateVersion`,
        'must be null unless checkpointSupport is checkpointed_stateful',
      );
    }
  }
  if (fields.checkpointSupport === 'stateless' && fields.stateful === true) {
    fail(`${path}.stateful`, 'stateless capability must set stateful=false');
  }
  booleanAt(fields.deterministic, `${path}.deterministic`);
  booleanAt(fields.replaySafe, `${path}.replaySafe`);
};

const operatorStateLayoutsAt = (
  layouts: unknown,
  checkpointSupport: unknown,
  path: string,
): void => {
  const items = arrayAt(layouts, `${path}.stateLayouts`);
  if (checkpointSupport !== 'checkpointed_stateful') {
    if (items.length > 0) {
      fail(`${path}.stateLayouts`, 'must be empty unless checkpointSupport is checkpointed_stateful');
    }
    return;
  }
  if (items.length === 0) {
    fail(`${path}.stateLayouts`, 'checkpointed_stateful requires at least one state layout');
  }
  let previousLayout: unknown = null;
  items.forEach((layout) => {
    integerAt(layout, `${path}.stateLayouts`);
    if (typeof layout === 'number' && layout < 1) {
      fail(`${path}.stateLayouts`, 'expected a positive state layout');
    }
    if (
      typeof previousLayout === 'number'
      && typeof layout === 'number'
      && previousLayout >= layout
    ) {
      fail(`${path}.stateLayouts`, 'must be strictly ascending without duplicates');
    }
    previousLayout = layout;
  });
};

const CLOSED_CAPABILITY_RULES: ReadonlySet<string> = new Set([
  'array_api_safe_dtype@1',
  'elementwise_broadcast@1',
  'feature_axis_reduction@1',
  'table_matmul_static_rhs@1',
]);

const capabilityRuleAt = (value: unknown, path: string): void => {
  const rule = objectAt(value, path);
  exactKeys(rule, ['name', 'version'], path);
  stringAt(rule.name, `${path}.name`);
  stringAt(rule.version, `${path}.version`);
  if (!CLOSED_CAPABILITY_RULES.has(`${String(rule.name)}@${String(rule.version)}`)) {
    fail(path, `unknown capability rule ${String(rule.name)}@${String(rule.version)}`);
  }
};

const runtimeCapabilitiesAt = (value: unknown, path: string): void => {
  const runtime = objectAt(value, path);
  exactKeys(runtime, [
    'scope',
    'packageVersion',
    'projectFormatVersions',
    'batchKinds',
    'portableArrowTypes',
    'operators',
    'udfs',
    'providers',
    'connectors',
    ...('lateOutput' in runtime ? ['lateOutput'] : []),
  ], path);
  if ('lateOutput' in runtime) lateOutputAt(runtime.lateOutput, `${path}.lateOutput`);
  const scope = objectAt(runtime.scope, `${path}.scope`);
  exactKeys(scope, ['kind', 'sessionId', 'revision'], `${path}.scope`);
  if (scope.kind !== 'runtimeSession') fail(`${path}.scope.kind`, "expected 'runtimeSession'");
  stringAt(scope.sessionId, `${path}.scope.sessionId`);
  integerAt(scope.revision, `${path}.scope.revision`);
  stringAt(runtime.packageVersion, `${path}.packageVersion`);
  arrayAt(runtime.projectFormatVersions, `${path}.projectFormatVersions`)
    .forEach((item, index) => integerAt(item, `${path}.projectFormatVersions[${index}]`));
  stringArrayAt(runtime.batchKinds, ['table', 'array'], `${path}.batchKinds`);
  stringArrayAt(runtime.portableArrowTypes, null, `${path}.portableArrowTypes`);
  arrayAt(runtime.operators, `${path}.operators`).forEach((item, index) => {
    const itemPath = `${path}.operators[${index}]`;
    const operator = objectAt(item, itemPath);
    exactKeys(
      operator,
      [
        'kind',
        'version',
        'inputPorts',
        'outputPorts',
        'modes',
        'finality',
        'requiresDatafusion',
        'stateful',
        'microbatchInvariant',
        'requiresWatermark',
        'checkpointSupport',
        'stateVersion',
        'deterministic',
        'replaySafe',
        'stateLayouts',
      ],
      itemPath,
    );
    stringAt(operator.kind, `${itemPath}.kind`);
    stringAt(operator.version, `${itemPath}.version`);
    arrayAt(operator.inputPorts, `${itemPath}.inputPorts`)
      .forEach((port, portIndex) => providerPortAt(port, `${itemPath}.inputPorts[${portIndex}]`));
    arrayAt(operator.outputPorts, `${itemPath}.outputPorts`)
      .forEach((port, portIndex) => providerPortAt(port, `${itemPath}.outputPorts[${portIndex}]`));
    booleanAt(operator.requiresDatafusion, `${itemPath}.requiresDatafusion`);
    capabilityLifecycleAt(itemPath, {
      modes: operator.modes,
      finality: operator.finality,
      stateful: operator.stateful,
      microbatchInvariant: operator.microbatchInvariant,
      requiresWatermark: operator.requiresWatermark,
      checkpointSupport: operator.checkpointSupport,
      stateVersion: operator.stateVersion,
      deterministic: operator.deterministic,
      replaySafe: operator.replaySafe,
    });
    operatorStateLayoutsAt(
      operator.stateLayouts,
      operator.checkpointSupport,
      itemPath,
    );
  });
  arrayAt(runtime.udfs, `${path}.udfs`).forEach((item, index) => {
    const itemPath = `${path}.udfs[${index}]`;
    const udf = objectAt(item, itemPath);
    exactKeys(
      udf,
      ['provider', 'name', 'version', 'kind', 'inputTypes', 'returnType', 'volatility'],
      itemPath,
    );
    stringAt(udf.provider, `${itemPath}.provider`);
    stringAt(udf.name, `${itemPath}.name`);
    stringAt(udf.version, `${itemPath}.version`);
    if (udf.kind !== 'data_fusion_scalar') {
      fail(`${itemPath}.kind`, "expected 'data_fusion_scalar'");
    }
    stringArrayAt(udf.inputTypes, null, `${itemPath}.inputTypes`);
    stringAt(udf.returnType, `${itemPath}.returnType`);
    stringAt(udf.volatility, `${itemPath}.volatility`);
  });
  arrayAt(runtime.providers, `${path}.providers`).forEach((item, index) => {
    const itemPath = `${path}.providers[${index}]`;
    const provider = objectAt(item, itemPath);
    exactKeys(
      provider,
      [
        'provider',
        'name',
        'version',
        'inputPorts',
        'outputPorts',
        'optionsSchema',
        'modes',
        'finality',
        'stateful',
        'microbatchInvariant',
        'requiresWatermark',
        'checkpointSupport',
        'stateVersion',
        'deterministic',
        'replaySafe',
        'supportsStaticInputs',
        'partitionContract',
        'arrayRules',
      ],
      itemPath,
    );
    stringAt(provider.provider, `${itemPath}.provider`);
    stringAt(provider.name, `${itemPath}.name`);
    stringAt(provider.version, `${itemPath}.version`);
    arrayAt(provider.inputPorts, `${itemPath}.inputPorts`)
      .forEach((port, portIndex) => providerPortAt(port, `${itemPath}.inputPorts[${portIndex}]`));
    arrayAt(provider.outputPorts, `${itemPath}.outputPorts`)
      .forEach((port, portIndex) => providerPortAt(port, `${itemPath}.outputPorts[${portIndex}]`));
    providerOptionsAt(provider.optionsSchema, `${itemPath}.optionsSchema`);
    capabilityLifecycleAt(itemPath, {
      modes: provider.modes,
      finality: provider.finality,
      stateful: provider.stateful,
      microbatchInvariant: provider.microbatchInvariant,
      requiresWatermark: provider.requiresWatermark,
      checkpointSupport: provider.checkpointSupport,
      stateVersion: provider.stateVersion,
      deterministic: provider.deterministic,
      replaySafe: provider.replaySafe,
    });
    booleanAt(provider.supportsStaticInputs, `${itemPath}.supportsStaticInputs`);
    literalAt(
      provider.partitionContract,
      ['none', 'row_axis_independent'],
      `${itemPath}.partitionContract`,
    );
    if (provider.arrayRules === null) return;
    const rulesPath = `${itemPath}.arrayRules`;
    const rules = objectAt(provider.arrayRules, rulesPath);
    exactKeys(rules, ['supportedDtypes', 'safeDtypeRule', 'shapeRules'], rulesPath);
    stringArrayAt(rules.supportedDtypes, null, `${rulesPath}.supportedDtypes`);
    capabilityRuleAt(rules.safeDtypeRule, `${rulesPath}.safeDtypeRule`);
    arrayAt(rules.shapeRules, `${rulesPath}.shapeRules`)
      .forEach((rule, ruleIndex) => {
        capabilityRuleAt(rule, `${rulesPath}.shapeRules[${ruleIndex}]`);
      });
  });
  arrayAt(runtime.connectors, `${path}.connectors`).forEach((item, index) => {
    const itemPath = `${path}.connectors[${index}]`;
    const connector = objectAt(item, itemPath);
    exactKeys(
      connector,
      ['provider', 'name', 'version', 'kind', 'capabilities', 'formats', 'optionsSchema'],
      itemPath,
    );
    stringAt(connector.provider, `${itemPath}.provider`);
    stringAt(connector.name, `${itemPath}.name`);
    stringAt(connector.version, `${itemPath}.version`);
    literalAt(connector.kind, ['source', 'sink', 'both'], `${itemPath}.kind`);
    stringArrayAt(connector.formats, null, `${itemPath}.formats`);
    const axes = objectAt(connector.capabilities, `${itemPath}.capabilities`);
    exactKeys(
      axes,
      ['delivery', 'replay', 'watermark', 'transaction', 'snapshot', 'polling', 'cdc', 'lookup'],
      `${itemPath}.capabilities`,
    );
    literalAt(
      axes.delivery,
      ['best_effort', 'at_least_once', 'exactly_once'],
      `${itemPath}.capabilities.delivery`,
    );
    literalAt(
      axes.replay,
      ['replayable_exact', 'unreplayable'],
      `${itemPath}.capabilities.replay`,
    );
    literalAt(
      axes.watermark,
      ['native', 'generated_only'],
      `${itemPath}.capabilities.watermark`,
    );
    literalAt(
      axes.transaction,
      ['none', 'pre_commit_commit', 'ledger_idempotent', 'retry_deduplicated'],
      `${itemPath}.capabilities.transaction`,
    );
    booleanAt(axes.snapshot, `${itemPath}.capabilities.snapshot`);
    booleanAt(axes.polling, `${itemPath}.capabilities.polling`);
    booleanAt(axes.cdc, `${itemPath}.capabilities.cdc`);
    booleanAt(axes.lookup, `${itemPath}.capabilities.lookup`);
    const options = objectAt(connector.optionsSchema, `${itemPath}.optionsSchema`);
    Object.entries(options).forEach(([name, option]) => {
      jsonAt(option, `${itemPath}.optionsSchema.${name}`);
    });
  });
};

const lateOutputAt = (value: unknown, path: string): void => {
  const feature = objectAt(value, path);
  exactKeys(feature, ['operators', 'schemaVersion', 'metricsVersion'], path);
  stringArrayAt(feature.operators, ['cross_section', 'rolling'], `${path}.operators`);
  if (feature.schemaVersion !== 1) fail(`${path}.schemaVersion`, 'expected 1');
  if (feature.metricsVersion !== 1) fail(`${path}.metricsVersion`, 'expected 1');
};

const previewCapabilitiesAt = (value: unknown, path: string): void => {
  const preview = objectAt(value, path);
  exactKeys(preview, [
    'inputBatchKinds',
    'requestInputFormats',
    'projectInputFormats',
    'workerRegistrations',
    'limits',
  ], path);
  stringArrayAt(preview.inputBatchKinds, ['table', 'array'], `${path}.inputBatchKinds`);
  stringArrayAt(
    preview.requestInputFormats,
    ['arrow_ipc', 'columns', 'records'],
    `${path}.requestInputFormats`,
  );
  stringArrayAt(
    preview.projectInputFormats,
    ['arrow_ipc', 'csv', 'inline_json', 'json'],
    `${path}.projectInputFormats`,
  );
  arrayAt(preview.workerRegistrations, `${path}.workerRegistrations`)
    .forEach((item, index) => {
      const itemPath = `${path}.workerRegistrations[${index}]`;
      const registration = objectAt(item, itemPath);
      const reconstruction = literalAt(
        registration.reconstruction,
        ['serialized', 'lazyBuiltin', 'unavailable'],
        `${itemPath}.reconstruction`,
      );
      const keys = ['reconstruction', 'registrationKind', 'provider', 'name', 'version'];
      if (reconstruction === 'unavailable') keys.push('reasonCode');
      exactKeys(registration, keys, itemPath);
      literalAt(
        registration.registrationKind,
        ['provider', 'dataFusionScalar'],
        `${itemPath}.registrationKind`,
      );
      stringAt(registration.provider, `${itemPath}.provider`);
      stringAt(registration.name, `${itemPath}.name`);
      stringAt(registration.version, `${itemPath}.version`);
      if (reconstruction === 'unavailable' && registration.reasonCode !== 'serializationFailed') {
        fail(`${itemPath}.reasonCode`, "expected 'serializationFailed'");
      }
    });
  const limits = objectAt(preview.limits, `${path}.limits`);
  const limitNames = [
    'maxInputBytes',
    'maxRows',
    'timeoutSeconds',
    'memoryLimitMb',
    'outputRows',
  ];
  exactKeys(limits, limitNames, `${path}.limits`);
  limitNames.forEach((name) => {
    const itemPath = `${path}.limits.${name}`;
    const limit = objectAt(limits[name], itemPath);
    exactKeys(limit, ['default', 'minimum', 'maximum'], itemPath);
    integerAt(limit.default, `${itemPath}.default`);
    integerAt(limit.minimum, `${itemPath}.minimum`);
    integerAt(limit.maximum, `${itemPath}.maximum`);
  });
};

export const decodeCapabilitiesResponse = (value: unknown): CapabilitiesResponse => {
  const root = objectAt(value, 'capabilities');
  if (root.schemaVersion !== 3) {
    throw new ApiContractError(
      `capabilities schema version ${String(root.schemaVersion)} is unsupported; expected 3`,
    );
  }
  exactKeys(root, ['schemaVersion', 'runtime', 'preview'], 'capabilities');
  runtimeCapabilitiesAt(root.runtime, 'capabilities.runtime');
  previewCapabilitiesAt(root.preview, 'capabilities.preview');
  return value as CapabilitiesResponse;
};

const validationIssueAt = (value: unknown, path: string): void => {
  const issue = objectAt(value, path);
  exactKeys(issue, ['path', 'code', 'message'], path);
  stringAt(issue.path, `${path}.path`);
  stringAt(issue.code, `${path}.code`);
  stringAt(issue.message, `${path}.message`);
};

export const decodeValidationReport = (value: unknown): ValidationReport => {
  const report = objectAt(value, 'validation');
  exactKeys(report, ['kind', 'valid', 'issues', 'fingerprint'], 'validation');
  const kind = literalAt(report.kind, ['valid', 'invalid'], 'validation.kind');
  const issues = arrayAt(report.issues, 'validation.issues');
  issues.forEach((issue, index) => validationIssueAt(issue, `validation.issues[${index}]`));
  if (kind === 'valid') {
    if (report.valid !== true) fail('validation.valid', 'expected true');
    if (issues.length !== 0) fail('validation.issues', 'valid reports require no issues');
    if (!stringAt(report.fingerprint, 'validation.fingerprint')) {
      fail('validation.fingerprint', 'valid reports require a fingerprint');
    }
  } else {
    if (report.valid !== false) fail('validation.valid', 'expected false');
    if (issues.length === 0) {
      fail('validation.issues', 'invalid reports require at least one issue');
    }
    if (report.fingerprint !== null) fail('validation.fingerprint', 'expected null');
  }
  return value as ValidationReport;
};

const nullableStringAt = (value: unknown, path: string): void => {
  if (value !== null) stringAt(value, path);
};

const outputPreviewAt = (
  value: unknown,
  path: string,
  kinds: readonly ('table' | 'array')[] = ['table', 'array'],
): void => {
  const output = objectAt(value, path);
  const kind = literalAt(output.kind, kinds, `${path}.kind`);
  exactKeys(output, kind === 'table'
    ? ['kind', 'total_rows', 'truncated', 'metadata', 'schema', 'rows']
    : ['kind', 'total_rows', 'truncated', 'metadata', 'backend', 'data'], path);
  integerAt(output.total_rows, `${path}.total_rows`);
  booleanAt(output.truncated, `${path}.truncated`);
  jsonAt(objectAt(output.metadata, `${path}.metadata`), `${path}.metadata`);
  if (kind === 'array') {
    stringAt(output.backend, `${path}.backend`);
    jsonAt(output.data, `${path}.data`);
    return;
  }
  arrayAt(output.schema, `${path}.schema`).forEach((value, index) => {
    const field = objectAt(value, `${path}.schema[${index}]`);
    exactKeys(field, ['name', 'type', 'nullable'], `${path}.schema[${index}]`);
    stringAt(field.name, `${path}.schema[${index}].name`);
    stringAt(field.type, `${path}.schema[${index}].type`);
    booleanAt(field.nullable, `${path}.schema[${index}].nullable`);
  });
  arrayAt(output.rows, `${path}.rows`).forEach((row, index) => {
    jsonAt(objectAt(row, `${path}.rows[${index}]`), `${path}.rows[${index}]`);
  });
};

export function decodeCheckpointUsage(value: unknown): components['schemas']['CheckpointUsage'] {
  const sample = objectAt(value, 'checkpoint usage');
  exactKeys(sample, ['status', 'sampled_at', 'used_bytes', 'limit_bytes'], 'checkpoint usage');
  const status = literalAt(sample.status, ['pending', 'available', 'unavailable'], 'usage.status');
  if (!/^[1-9][0-9]*$/.test(stringAt(sample.limit_bytes, 'usage.limit_bytes'))) {
    fail('usage.limit_bytes', 'expected a positive decimal integer');
  }
  if (status === 'available') {
    if (!/^(0|[1-9][0-9]*)$/.test(stringAt(sample.used_bytes, 'usage.used_bytes'))) {
      fail('usage.used_bytes', 'expected a non-negative decimal integer');
    }
  } else if (sample.used_bytes !== null) fail('usage.used_bytes', 'expected null');
  if (status === 'pending') {
    if (sample.sampled_at !== null) fail('usage.sampled_at', 'expected null');
  } else if (!Number.isFinite(Date.parse(stringAt(sample.sampled_at, 'usage.sampled_at')))) {
    fail('usage.sampled_at', 'invalid sample time');
  }
  return value as components['schemas']['CheckpointUsage'];
}

export const decodeJobOutputsResponse = (value: unknown): JobOutputsResponse => {
  const response = objectAt(value, 'job outputs');
  exactKeys(response, ['outputs'], 'job outputs');
  const outputs = objectAt(response.outputs, 'job outputs.outputs');
  Object.entries(outputs).forEach(([name, output]) => {
    outputPreviewAt(output, `job outputs.outputs.${name}`, ['table']);
  });
  return value as JobOutputsResponse;
};

const metricIntegerAt = (value: unknown, path: string): void => {
  if (!Number.isSafeInteger(integerAt(value, path))) fail(path, 'expected a safe integer');
};

const nodeTimingAt = (value: unknown, path: string): void => {
  const timing = objectAt(value, path);
  metricIntegerAt(timing.duration_ns, `${path}.duration_ns`);
  for (const field of ['input_rows', 'output_rows']) {
    const ports = objectAt(timing[field], `${path}.${field}`);
    for (const [name, rows] of Object.entries(ports)) {
      metricIntegerAt(rows, `${path}.${field}.${name}`);
    }
  }
};

const queryMetricAt = (value: unknown, path: string): void => {
  const metric = objectAt(value, path);
  metricIntegerAt(metric.query_id, `${path}.query_id`);
  nullableStringAt(metric.node_id, `${path}.node_id`);
  for (const field of ['planning_ns', 'execution_ns', 'spill_bytes']) {
    if (field in metric) metricIntegerAt(metric[field], `${path}.${field}`);
  }
  if ('diagnostics_collected' in metric) {
    booleanAt(metric.diagnostics_collected, `${path}.diagnostics_collected`);
  }
};

const previewResultAt = (value: unknown): void => {
  const result = objectAt(value, 'preview.result');
  exactKeys(result, ['outputs', 'node_timings', 'datafusion_metrics', 'metadata'], 'preview.result');
  const outputs = objectAt(result.outputs, 'preview.result.outputs');
  Object.entries(outputs).forEach(([name, output]) => {
    outputPreviewAt(output, `preview.result.outputs.${name}`);
  });
  const timings = objectAt(result.node_timings, 'preview.result.node_timings');
  Object.entries(timings).forEach(([id, timing]) => nodeTimingAt(timing, `preview.result.node_timings.${id}`));
  arrayAt(result.datafusion_metrics, 'preview.result.datafusion_metrics').forEach((metric, index) => {
    queryMetricAt(metric, `preview.result.datafusion_metrics[${index}]`);
  });
  jsonAt(objectAt(result.metadata, 'preview.result.metadata'), 'preview.result.metadata');
};

const activePreviewAt = (preview: Record<string, unknown>, status: string): void => {
  if (preview.finished_at !== null || preview.error !== null || preview.result !== null) {
    fail('preview', 'active preview payload is inconsistent');
  }
  if (status === 'pending') {
    if (preview.started_at !== null) fail('preview.started_at', 'pending previews cannot have a start time');
  } else stringAt(preview.started_at, 'preview.started_at');
};

const terminalPreviewAt = (preview: Record<string, unknown>, status: string): void => {
  stringAt(preview.finished_at, 'preview.finished_at');
  if (status !== 'cancelled') stringAt(preview.started_at, 'preview.started_at');
  if (status === 'failed' || status === 'timed_out') {
    if (!stringAt(preview.error, 'preview.error')) fail('preview.error', 'must not be empty');
  } else if (preview.error !== null) fail('preview.error', 'expected null');
  if (status === 'completed') previewResultAt(preview.result);
  else if (preview.result !== null) fail('preview.result', 'expected null');
};

export const decodeRunResponse = (value: unknown): RunResponse => {
  const preview = objectAt(value, 'preview');
  exactKeys(preview, [
    'id', 'project_id', 'status', 'created_at', 'started_at', 'finished_at', 'error', 'result',
  ], 'preview');
  stringAt(preview.id, 'preview.id');
  stringAt(preview.project_id, 'preview.project_id');
  stringAt(preview.created_at, 'preview.created_at');
  const status = literalAt(preview.status, [
    'pending', 'running', 'completed', 'failed', 'cancelled', 'timed_out',
  ], 'preview.status');
  nullableStringAt(preview.started_at, 'preview.started_at');
  nullableStringAt(preview.finished_at, 'preview.finished_at');
  nullableStringAt(preview.error, 'preview.error');
  if (status === 'pending' || status === 'running') {
    activePreviewAt(preview, status);
  } else terminalPreviewAt(preview, status);
  return value as RunResponse;
};

const decimalAt = (value: unknown, path: string, signed = false): void => {
  const text = stringAt(value, path);
  if (text.length > 20 || !/^(0|-?[1-9][0-9]*)$/.test(text)) fail(path, 'invalid decimal integer');
  const number = BigInt(text);
  if (signed ? BigInt.asIntN(64, number) !== number : BigInt.asUintN(64, number) !== number) {
    fail(path, 'integer outside 64-bit range');
  }
};

const joinMetricsAt = (value: unknown, path: string, asof: boolean): void => {
  const ids = new Set<string>();
  arrayAt(value, path).forEach((item, index) => {
    const base = `${path}[${index}]`;
    const metric = objectAt(item, base);
    const id = stringAt(metric.node_id, `${base}.node_id`);
    if (!id || ids.has(id)) fail(base, 'expected a unique node ID');
    ids.add(id);
    for (const side of ['left', 'right']) {
      const data = objectAt(metric[side], `${base}.${side}`);
      for (const flag of ['idle', 'ended']) booleanAt(data[flag], `${base}.${side}.${flag}`);
      if (data.watermark_micros !== null) {
        decimalAt(data.watermark_micros, `${base}.${side}.watermark_micros`, true);
      }
      if (asof) {
        for (const field of ['accepted_rows', 'late_rows', 'duplicate_rows']) {
          decimalAt(data[field], `${base}.${side}.${field}`);
        }
      } else {
        for (const field of ['retained_rows', 'retained_bytes', 'evicted_rows', 'late_rows',
          'late_affected_batches', 'null_event_time_rows', 'null_key_rows']) {
          integerAt(data[field], `${base}.${side}.${field}`);
        }
        if (data.max_lateness_micros != null) {
          integerAt(data.max_lateness_micros, `${base}.${side}.max_lateness_micros`);
        }
      }
    }
    if (asof) {
      for (const field of ['pending_left_rows', 'retained_right_rows', 'identity_only_rows',
        'state_rows', 'state_bytes', 'emitted_left_rows', 'matched_rows', 'unmatched_rows',
        'evicted_right_rows', 'state_limit_failures', 'workspace_limit_failures', 'output_limit_failures']) {
        decimalAt(metric[field], `${base}.${field}`);
      }
      if (metric.output_watermark_micros !== null) {
        decimalAt(metric.output_watermark_micros, `${base}.output_watermark_micros`, true);
      }
    } else {
      for (const field of ['emitted_match_rows', 'state_limit_failures', 'match_limit_failures']) {
        integerAt(metric[field], `${base}.${field}`);
      }
    }
  });
};

export const decodeJobEvent = (value: unknown, type: string): JobEvent => {
  const event = objectAt(value, 'event');
  if (event.type !== type) fail('event.type', 'does not match the SSE event');
  metricIntegerAt(event.sequence, 'event.sequence');
  const timestamp = stringAt(event.timestamp, 'event.timestamp');
  if (!Number.isFinite(Date.parse(timestamp))) fail('event.timestamp', 'invalid sample time');
  stringAt(event.message, 'event.message');
  for (const field of ['state', 'watermark']) {
    if (field in event) stringAt(event[field], `event.${field}`);
  }
  for (const field of ['epoch', 'throughput_rows', 'queue_envelopes', 'queue_rows', 'queue_bytes',
    'backpressure_events', 'late_rows']) {
    if (field in event) integerAt(event[field], `event.${field}`);
  }
  if (event.stream_joins != null) joinMetricsAt(event.stream_joins, 'event.stream_joins', false);
  if (event.stream_asof_joins != null) joinMetricsAt(event.stream_asof_joins, 'event.stream_asof_joins', true);
  return value as JobEvent;
};

export const decodeJobResponse = (value: unknown): JobResponse => {
  const job = objectAt(value, 'job');
  exactKeys(job, [
    'id',
    'project_id',
    'status',
    'created_at',
    'started_at',
    'finished_at',
    'error_code',
    'reason_code',
    'error',
  ], 'job');
  stringAt(job.id, 'job.id');
  stringAt(job.project_id, 'job.project_id');
  stringAt(job.created_at, 'job.created_at');
  const status = literalAt(
    job.status,
    ['pending', 'running', 'completed', 'failed', 'cancelled'],
    'job.status',
  );
  nullableStringAt(job.started_at, 'job.started_at');
  nullableStringAt(job.finished_at, 'job.finished_at');
  nullableStringAt(job.error_code, 'job.error_code');
  nullableStringAt(job.reason_code, 'job.reason_code');
  nullableStringAt(job.error, 'job.error');
  if (status === 'pending') {
    if (job.started_at !== null || job.finished_at !== null) {
      fail('job', 'pending jobs cannot have start or finish times');
    }
    if (job.error_code !== null || job.reason_code !== null || job.error !== null) {
      fail('job', 'pending job payload is inconsistent');
    }
  } else if (status === 'running') {
    stringAt(job.started_at, 'job.started_at');
    if (
      job.finished_at !== null
      || job.error_code !== null
      || job.reason_code !== null
      || job.error !== null
    ) {
      fail('job', 'running job payload is inconsistent');
    }
  } else if (status === 'completed') {
    stringAt(job.started_at, 'job.started_at');
    stringAt(job.finished_at, 'job.finished_at');
    if (job.error_code !== null || job.reason_code !== null || job.error !== null) {
      fail('job.error', 'completed jobs require null errors');
    }
  } else if (status === 'failed') {
    stringAt(job.started_at, 'job.started_at');
    stringAt(job.finished_at, 'job.finished_at');
    literalAt(
      job.error_code,
      ['job_limit_exceeded', 'worker_failed'],
      'job.error_code',
    );
    if (!stringAt(job.error, 'job.error')) fail('job.error', 'must not be empty');
  } else {
    stringAt(job.finished_at, 'job.finished_at');
    if (job.error_code !== null || job.reason_code !== null || job.error !== null) {
      fail('job', 'cancelled job payload is inconsistent');
    }
  }
  return value as JobResponse;
};

export const decodeJobList = (value: unknown): JobResponse[] =>
  arrayAt(value, 'jobs').map(decodeJobResponse);

type MarketValueComparison = components['schemas']['MarketValueComparison'];
type MarketValueComparisonRun = components['schemas']['MarketValueComparisonRun'];

export const decodeMarketValueComparisonRun = (value: unknown): MarketValueComparisonRun => {
  const run = objectAt(value, 'Comparison run');
  return {
    preview_id: stringAt(run.preview_id, 'Comparison run.preview_id'),
    job_id: stringAt(run.job_id, 'Comparison run.job_id'),
  };
};

function comparisonCentsAt(value: unknown, path: string): void {
  if (value != null && !/^-?(0|[1-9]\d*)$/.test(stringAt(value, path))) {
    fail(path, 'expected integer cents as a decimal string');
  }
}

export const decodeMarketValueComparison = (value: unknown): MarketValueComparison => {
  const path = 'Market-value comparison';
  const result = objectAt(value, path);
  decodeMarketValueComparisonRun(result);
  const status = literalAt(result.status, ['pending', 'incomplete', 'match', 'different'], `${path}.status`);
  if (result.reason != null) stringAt(result.reason, `${path}.reason`);
  comparisonCentsAt(result.final_strategy_cents, `${path}.final_strategy_cents`);
  const completeBindings = new Set<string>();
  arrayAt(result.tables, `${path}.tables`).forEach((item, index) => {
    const tablePath = `${path}.tables[${index}]`;
    const table = objectAt(item, tablePath);
    const binding = stringAt(table.binding, `${tablePath}.binding`);
    const batch = booleanAt(table.batch_complete, `${tablePath}.batch_complete`);
    const stream = booleanAt(table.stream_complete, `${tablePath}.stream_complete`);
    if (table.reason != null) stringAt(table.reason, `${tablePath}.reason`);
    if (batch || table.batch_rows != null) integerAt(table.batch_rows, `${tablePath}.batch_rows`);
    if (stream || table.stream_rows != null) integerAt(table.stream_rows, `${tablePath}.stream_rows`);
    const differences = arrayAt(table.differences, `${tablePath}.differences`);
    if (status === 'match' && differences.length) fail(tablePath, 'matching table has differences');
    differences.forEach((entry, index) => {
      const entryPath = `${tablePath}.differences[${index}]`;
      const difference = objectAt(entry, entryPath);
      stringArrayAt(difference.key, null, `${entryPath}.key`);
      literalAt(difference.change, ['missing', 'extra', 'duplicate', 'amount'], `${entryPath}.change`);
      if (difference.side != null) literalAt(difference.side, ['batch', 'stream'], `${entryPath}.side`);
      comparisonCentsAt(difference.batch_cents, `${entryPath}.batch_cents`);
      comparisonCentsAt(difference.stream_cents, `${entryPath}.stream_cents`);
    });
    if (batch && stream) completeBindings.add(binding);
  });
  if (status === 'match' || status === 'different') {
    if (!completeBindings.has('contract_market_value.output')
        || !completeBindings.has('strategy_market_value.output')) {
      fail(path, 'expected two complete Batch and Stream tables');
    }
  }
  return result as MarketValueComparison;
};
