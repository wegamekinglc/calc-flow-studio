import { CircleCheck, Maximize, Minimize, PanelRightClose, Pencil, ArrowRight, CodeXml } from 'lucide-react';
import { titleOf, operatorName } from '../labs/labels';
import type { Graph } from '../labs/model';
import { useState, useMemo } from 'react';

import { CodeEditor } from './CodeEditor';
import { SchemaEditor } from './SchemaEditor';
import { LatePolicyEditor } from './LatePolicyEditor';
import { InputAliasEditor } from './InputAliasEditor';
import type { SqlInputAliasEdit } from './inputAliasEditorModel';
import type {
  ArrowFieldConfig,
  NodeConfig,
  OperatorSpec,
  PortConfig,
  UdfCatalogEntry,
  UdfReference,
} from '../types';
import type { LoweredNodeInspection } from './projectInspectionModel';
import { derivedInputNames, derivedOutputNames, hasLateOutput, lateOutputSchema } from '../portNamesModel';

interface NodeInspectorProps {
  onCollapse?: () => void;
  graph?: Graph;
  validated?: boolean;
  node: NodeConfig;
  inspection?: LoweredNodeInspection;
  arrowTypes: readonly string[];
  udfs: UdfCatalogEntry[];
  onChange: (node: NodeConfig) => void;
  onSqlAliasEdit: (edit: SqlInputAliasEdit) => void;
  onDelete: () => void;
  streamMode?: boolean;
  lateOutputSupported?: boolean;
  lateOutputInUse?: boolean;
}

type ExpressionOperator = Extract<OperatorSpec, { kind: 'expression' }>;
type SqlOperator = Extract<OperatorSpec, { kind: 'sql' | 'snapshot_sql' }>;
type StreamJoinOperator = Extract<OperatorSpec, { kind: 'stream_join' }>;
type StreamJoinBounds = StreamJoinOperator['spec']['bounds'];
type StreamJoinLimits = StreamJoinOperator['spec']['limits'];

/** Parses one integer input, truncating fractions and clamping to [min, MAX_SAFE_INTEGER]. */
const parseBoundedInteger = (raw: string, min: number): number => {
  const parsed = Math.trunc(Number(raw));
  if (!Number.isFinite(parsed)) return min;
  return Math.min(Math.max(parsed, min), Number.MAX_SAFE_INTEGER);
};

const boundMicros = (bounds: StreamJoinBounds, field: keyof StreamJoinBounds): number =>
  field === 'before_micros' ? bounds.before_micros : bounds.after_micros;

const withBound = (bounds: StreamJoinBounds, field: keyof StreamJoinBounds, raw: string): StreamJoinBounds =>
  field === 'before_micros'
    ? { ...bounds, before_micros: parseBoundedInteger(raw, 0) }
    : { ...bounds, after_micros: parseBoundedInteger(raw, 0) };

const limitValue = (limits: StreamJoinLimits, field: keyof StreamJoinLimits): number => {
  switch (field) {
    case 'max_state_rows_per_side':
      return limits.max_state_rows_per_side;
    case 'max_state_bytes_per_side':
      return limits.max_state_bytes_per_side;
    default:
      return limits.max_matches_per_input_batch;
  }
};

const withLimit = (
  limits: StreamJoinLimits,
  field: keyof StreamJoinLimits,
  raw: string,
): StreamJoinLimits => {
  const value = parseBoundedInteger(raw, 1);
  switch (field) {
    case 'max_state_rows_per_side':
      return { ...limits, max_state_rows_per_side: value };
    case 'max_state_bytes_per_side':
      return { ...limits, max_state_bytes_per_side: value };
    default:
      return { ...limits, max_matches_per_input_batch: value };
  }
};

export function NodeInspector({
  node,
  onCollapse,
  graph,
  validated,
  inspection,
  arrowTypes,
  udfs,
  onChange,
  onSqlAliasEdit,
  onDelete,
  streamMode = false,
  lateOutputSupported = false,
  lateOutputInUse = true,
}: NodeInspectorProps) {
  const [large, expand] = useState(false);
  const patchNode = (change: Partial<NodeConfig>) => onChange({ ...node, ...change });
  const patchExpression = (change: Partial<ExpressionOperator>) => {
    if (node.operator.kind !== 'expression') return;
    patchNode({ operator: { ...node.operator, ...change } });
  };
  const patchSql = (change: Partial<SqlOperator>) => {
    if (node.operator.kind !== 'sql' && node.operator.kind !== 'snapshot_sql') return;
    patchNode({ operator: { ...node.operator, ...change } });
  };
  const patchStreamJoin = (change: Partial<StreamJoinOperator['spec']>) => {
    if (node.operator.kind !== 'stream_join') return;
    patchNode({ operator: { ...node.operator, spec: { ...node.operator.spec, ...change } } });
  };
  const inputNames = derivedInputNames(node);
  const outputNames = derivedOutputNames(node);
  const isTable =
    node.operator.kind !== 'external' ||
    ![...node.input_ports, ...node.output_ports].some((port) => port.kind === 'array');
  const matchingUdfs =
    node.operator.kind === 'expression' ||
    node.operator.kind === 'sql' ||
    node.operator.kind === 'snapshot_sql'
      ? udfs
      : [];
  const streamJoin = node.operator.kind === 'stream_join' ? node.operator : null;
  const sqlAliases =
    node.operator.kind === 'sql' || node.operator.kind === 'snapshot_sql' ? node.operator.aliases : null;
  const sqlCompletions = useMemo(
    () => [
      ...new Set([
        'CF_ASOF_JOIN',
        ...(sqlAliases ?? []),
        ...node.input_ports.flatMap((port) => port.schema.map((field) => field.name)),
        ...udfs.map((entry) => entry.name),
      ]),
    ],
    [sqlAliases, node.input_ports, udfs],
  );

  const schema = (direction: 'input' | 'output', name: string): ArrowFieldConfig[] => {
    const ports = direction === 'input' ? node.input_ports : node.output_ports;
    const existing = ports.find((port) => port.name === name);
    if (existing) return existing.schema;
    return direction === 'output' && name === 'late' && hasLateOutput(node) ? lateOutputSchema(node) : [];
  };

  const updateSchema = (direction: 'input' | 'output', name: string, fields: ArrowFieldConfig[]) => {
    const names = direction === 'input' ? inputNames : outputNames;
    const current = direction === 'input' ? node.input_ports : node.output_ports;
    const ports: PortConfig[] = names.map((portName) => {
      const existing = current.find((port) => port.name === portName);
      return {
        name: portName,
        kind: existing?.kind ?? (isTable ? 'table' : 'array'),
        required: existing?.required ?? true,
        schema: portName === name ? fields : schema(direction, portName),
      };
    });
    patchNode(direction === 'input' ? { input_ports: ports } : { output_ports: ports });
  };

  const toggleUdf = (entry: UdfCatalogEntry, checked: boolean) => {
    if (
      node.operator.kind !== 'expression' &&
      node.operator.kind !== 'sql' &&
      node.operator.kind !== 'snapshot_sql'
    )
      return;
    const reference: UdfReference = {
      provider: entry.provider,
      name: entry.name,
      version: entry.version,
      kind: entry.kind,
    };
    const others = node.operator.udfs.filter(
      (current) =>
        current.provider !== reference.provider ||
        current.name !== reference.name ||
        current.version !== reference.version ||
        current.kind !== reference.kind,
    );
    const udfs = checked ? [...others, reference] : others;
    if (node.operator.kind === 'expression') patchExpression({ udfs });
    else patchSql({ udfs });
  };

  return (
    <aside className="dock inspector">
      <div className="spread dock-title">
        <h2>节点配置</h2>
        <button className="icon" title="收起节点配置" aria-label="收起节点配置" onClick={onCollapse}>
          <PanelRightClose />
        </button>
      </div>
      <div className="props">
        <label className="field">
          <span>节点名称</span>
          <input value={titleOf(node.id)} title={node.id} readOnly />
        </label>
        {!!inputNames.length && (
          <div className="stack relations">
            <span>输入关系</span>
            {inputNames.map((port) => {
              const from = graph?.edges.find(
                (e) => e.target_node === node.id && e.target_port === port,
              )?.source_node;
              return (
                <div className="row" key={port}>
                  <span className="tag">{from ? titleOf(from) : '外部输入'}</span>
                  <ArrowRight />
                  <code className="mint">{port}</code>
                </div>
              );
            })}
          </div>
        )}
        {node.operator.kind === 'expression' && (
          <>
            <label>
              计算表达式
              <textarea
                rows={5}
                value={node.operator.expression}
                onChange={(event) =>
                  patchExpression({
                    expression: event.target.value,
                    select: [],
                  })
                }
              />
            </label>
            <label>
              过滤条件
              <input
                placeholder="amount > 0"
                value={node.operator.filter ?? ''}
                onChange={(event) => patchExpression({ filter: event.target.value || null })}
              />
            </label>
          </>
        )}

        {(node.operator.kind === 'sql' || node.operator.kind === 'snapshot_sql') && (
          <>
            {node.operator.kind === 'snapshot_sql' && (
              <p className="muted">每次输入都会替换整张关系表。请将输出直接连接到输出端。</p>
            )}
            <div className={'logic' + (large ? ' large-code' : '')}>
              <div className="spread">
                <h3>计算逻辑</h3>
                <button className="bare mint" onClick={() => expand(!large)}>
                  <Pencil />
                  {large ? '完成' : '编辑'}
                </button>
              </div>
              <div className="codebox">
                <div className="codebar spread">
                  <span className="row violet">
                    <CodeXml /> SQL
                  </span>
                  <button
                    className="icon"
                    aria-label={large ? '收起编辑器' : '展开编辑器'}
                    onClick={() => expand(!large)}
                  >
                    {large ? <Minimize /> : <Maximize />}
                  </button>
                </div>
                <CodeEditor
                  key={node.id}
                  language="sql"
                  label="DataFusion SQL"
                  value={node.operator.query}
                  completions={sqlCompletions}
                  onChange={(query) => patchSql({ query })}
                />
              </div>
            </div>
            {streamMode && node.operator.kind === 'sql' && (
              <label>
                聚合输出
                <select
                  value={node.operator.aggregate_output ?? 'snapshot'}
                  onChange={(event) => {
                    const mode = event.target.value;
                    if (mode === 'snapshot' || mode === 'changelog') {
                      patchSql({ aggregate_output: mode });
                    }
                  }}
                >
                  <option value="snapshot">累计快照</option>
                  <option value="changelog">撤回与更新插入</option>
                </select>
              </label>
            )}
          </>
        )}

        {node.operator.kind === 'external' && (
          <section className="inspector-section">
            <h3>外部提供方</h3>
            <p className="muted">
              {node.operator.provider} · {node.operator.name} · v{node.operator.version}
            </p>
          </section>
        )}

        {streamJoin && (
          <section className="inspector-section">
            <h3>限定事件时间范围的关联</h3>
            <label>
              关联类型
              <select
                value={streamJoin.spec.join_type}
                onChange={(event) => {
                  const joinType = event.target.value;
                  if (joinType === 'inner' || joinType === 'left_semi' || joinType === 'left_anti') {
                    patchStreamJoin({ join_type: joinType });
                  }
                }}
              >
                <option value="inner">内关联</option>
                <option value="left_semi">左半关联</option>
                <option value="left_anti">左反关联</option>
              </select>
            </label>
            {streamJoin.spec.join_type !== 'inner' && (
              <p className="muted">显式输出结构请使用左侧输入列，不添加前缀。</p>
            )}
            <label>
              左侧关联键
              <input
                placeholder="account_id, region"
                value={streamJoin.spec.left_keys.join(', ')}
                onChange={(event) => {
                  patchStreamJoin({
                    left_keys: event.target.value
                      .split(',')
                      .map((key) => key.trim())
                      .filter(Boolean),
                  });
                }}
              />
            </label>
            <label>
              右侧关联键
              <input
                placeholder="account_id, region"
                value={streamJoin.spec.right_keys.join(', ')}
                onChange={(event) => {
                  patchStreamJoin({
                    right_keys: event.target.value
                      .split(',')
                      .map((key) => key.trim())
                      .filter(Boolean),
                  });
                }}
              />
            </label>
            <label>
              左侧事件时间列
              <input
                value={streamJoin.spec.left_event_time}
                onChange={(event) => {
                  patchStreamJoin({ left_event_time: event.target.value });
                }}
              />
            </label>
            <label>
              右侧事件时间列
              <input
                value={streamJoin.spec.right_event_time}
                onChange={(event) => {
                  patchStreamJoin({ right_event_time: event.target.value });
                }}
              />
            </label>
            {(['before_micros', 'after_micros'] as const).map((field) => (
              <label key={field}>
                {field === 'before_micros' ? '向前范围（微秒）' : '向后范围（微秒）'}
                <input
                  type="number"
                  min={0}
                  max={Number.MAX_SAFE_INTEGER}
                  value={boundMicros(streamJoin.spec.bounds, field)}
                  onChange={(event) => {
                    patchStreamJoin({
                      bounds: withBound(streamJoin.spec.bounds, field, event.target.value),
                    });
                  }}
                />
              </label>
            ))}
            {(
              ['max_state_rows_per_side', 'max_state_bytes_per_side', 'max_matches_per_input_batch'] as const
            ).map((field) => (
              <label key={field}>
                {
                  {
                    max_state_rows_per_side: '每侧状态行数上限',
                    max_state_bytes_per_side: '每侧状态字节上限',
                    max_matches_per_input_batch: '每批输入匹配数上限',
                  }[field]
                }
                <input
                  type="number"
                  min={1}
                  max={Number.MAX_SAFE_INTEGER}
                  value={limitValue(streamJoin.spec.limits, field)}
                  onChange={(event) => {
                    patchStreamJoin({
                      limits: withLimit(streamJoin.spec.limits, field, event.target.value),
                    });
                  }}
                />
              </label>
            ))}
            <label>
              左侧前缀
              <input
                value={streamJoin.spec.left_prefix}
                onChange={(event) => {
                  patchStreamJoin({ left_prefix: event.target.value });
                }}
              />
            </label>
            <label>
              右侧前缀
              <input
                value={streamJoin.spec.right_prefix}
                onChange={(event) => {
                  patchStreamJoin({ right_prefix: event.target.value });
                }}
              />
            </label>
          </section>
        )}

        {(node.operator.kind === 'rolling' || node.operator.kind === 'cross_section') && (
          <LatePolicyEditor
            node={node}
            operator={node.operator}
            streamMode={streamMode}
            supported={lateOutputSupported}
            inUse={lateOutputInUse}
            onChange={onChange}
          />
        )}

        {validated && (
          <span className="row mint">
            <CircleCheck />
            校验通过
          </span>
        )}
        {isTable &&
          outputNames.map((port) => {
            const fields = schema('output', port);
            return (
              <section className="outfields" key={port}>
                <h3 className="row">
                  输出字段 {outputNames.length > 1 && port}
                  <span className="num">{fields.length}</span>
                </h3>
                {!fields.length && (
                  <small className="muted">由{operatorName[node.operator.kind]}在运行时推断</small>
                )}
                {fields.map((f, i) => (
                  <div key={i} className="spread">
                    <code className="truncate" title={f.name}>
                      {f.name}
                    </code>
                    <small>{f.data_type}</small>
                  </div>
                ))}
              </section>
            );
          })}
        {sqlAliases && (
          <details>
            <summary>输入别名</summary>
            <InputAliasEditor
              aliases={sqlAliases}
              onAdd={() => onSqlAliasEdit({ type: 'add' })}
              onRename={(alias, nextAlias) =>
                onSqlAliasEdit({
                  type: 'rename',
                  alias,
                  nextAlias,
                })
              }
              onRemove={(alias) => onSqlAliasEdit({ type: 'remove', alias })}
            />
          </details>
        )}
        <details className="inspector-section">
          <summary>自定义函数</summary>
          {matchingUdfs.length === 0 && <p className="muted">未安装兼容的自定义函数。</p>}
          {matchingUdfs.map((entry) => {
            const operatorUdfs =
              node.operator.kind === 'expression' ||
              node.operator.kind === 'sql' ||
              node.operator.kind === 'snapshot_sql'
                ? node.operator.udfs
                : [];
            const checked = operatorUdfs.some(
              (reference) =>
                reference.provider === entry.provider &&
                reference.name === entry.name &&
                reference.version === entry.version &&
                reference.kind === entry.kind,
            );
            return (
              <label
                className="udf-option"
                key={`${entry.provider}-${entry.name}-${entry.version}-${entry.kind}`}
              >
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={(event) => toggleUdf(entry, event.target.checked)}
                />
                <span>
                  <strong>{entry.name}</strong>
                  <small>
                    {entry.provider} · v{entry.version} · {entry.signature.return_type}
                  </small>
                </span>
              </label>
            );
          })}
        </details>

        {isTable && (
          <details className="inspector-section">
            <summary>输入与输出结构</summary>
            {inputNames.map((name) => (
              <div className="port-schema" key={name}>
                <span className="port-label">输入 · {name}</span>
                <SchemaEditor
                  fields={schema('input', name)}
                  arrowTypes={arrowTypes}
                  onChange={(fields) => updateSchema('input', name, fields)}
                />
              </div>
            ))}
            {outputNames.map((name) => (
              <div className="port-schema" key={name}>
                <span className="port-label">输出 · {name}</span>
                <SchemaEditor
                  fields={schema('output', name)}
                  arrowTypes={arrowTypes}
                  onChange={(fields) => updateSchema('output', name, fields)}
                />
              </div>
            ))}
          </details>
        )}

        {inspection && (
          <section aria-label="编译后的计算图" className="inspector-section project-inspection">
            <div className="inspection-heading">
              <h3>编译后的计算图</h3>
              <span>{inspection.contract}</span>
            </div>
            <dl className="inspection-facts">
              <div>
                <dt>编译节点</dt>
                <dd>
                  {inspection.nodeId} · {inspection.nodeKind}
                </dd>
              </div>
              <div>
                <dt>预估状态</dt>
                <dd>{inspection.state}</dd>
              </div>
              <div>
                <dt>水位线</dt>
                <dd>{inspection.watermark}</dd>
              </div>
              <div>
                <dt>提供方</dt>
                <dd>{inspection.providerIdentity}</dd>
              </div>
            </dl>
            <h4>源表达式</h4>
            {inspection.sourceExpressions.length ? (
              <ul className="inspection-list source-expression-list">
                {inspection.sourceExpressions.map((expression, index) => (
                  <li key={`${index}-${expression}`}>
                    <code>{expression}</code>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="inspection-empty">此节点没有记录</p>
            )}
            <h4>静态输入</h4>
            {inspection.staticInputs.length ? (
              <ul className="inspection-list">
                {inspection.staticInputs.map((input) => (
                  <li key={input}>{input}</li>
                ))}
              </ul>
            ) : (
              <p className="muted">未声明</p>
            )}
            <h4>复制边界</h4>
            {inspection.copyBoundaries.length ? (
              <ol className="inspection-list">
                {inspection.copyBoundaries.map((boundary) => (
                  <li key={boundary}>{boundary}</li>
                ))}
              </ol>
            ) : (
              <p className="inspection-empty">无</p>
            )}
          </section>
        )}

        <button className="danger-button" type="button" onClick={onDelete}>
          删除节点
        </button>
      </div>
    </aside>
  );
}
