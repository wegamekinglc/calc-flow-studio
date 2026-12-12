import type { Dispatch } from 'react';
import { lateOutputSchema } from '../portNamesModel';
import type { NodeConfig, OperatorSpec } from '../types';

type StatefulOperator = Extract<OperatorSpec, { kind: 'rolling' | 'cross_section' }>;
type Policy = StatefulOperator['spec']['late_policy'];

interface Props {
  node: NodeConfig;
  operator: StatefulOperator;
  streamMode: boolean;
  supported: boolean;
  inUse: boolean;
  onChange: Dispatch<NodeConfig>;
}

const policyFor = (kind: string): Policy => {
  if (kind === 'side_output') return { kind, metrics_version: 1, schema_version: 1 };
  if (kind === 'drop') return { kind, metrics_version: 1 };
  return { kind: 'error', scope: 'envelope' };
};

const withPolicy = (operator: StatefulOperator, late_policy: Policy): StatefulOperator =>
  operator.kind === 'rolling'
    ? { kind: 'rolling', spec: { ...operator.spec, late_policy } }
    : { kind: 'cross_section', spec: { ...operator.spec, late_policy } };

const policyPorts = (node: NodeConfig, kind: string) => {
  if (node.output_ports.length === 0) return node.output_ports;
  const normal = node.output_ports.filter((port) => port.name !== 'late');
  if (kind !== 'side_output') return normal;
  return [...normal, {
    name: 'late', kind: 'table' as const, required: true,
    schema: lateOutputSchema(node),
  }];
};

export function LatePolicyEditor({ node, operator, streamMode, supported, inUse, onChange }: Props) {
  const policy = operator.spec.late_policy;
  const bound = policy.kind === 'side_output' && inUse;
  return <section className="inspector-section">
    <label>
      迟到数据策略
      <select value={policy.kind} disabled={bound} onChange={(event) => {
        const kind = event.target.value;
        if (bound || (kind === 'side_output' && (!streamMode || !supported))) return;
        onChange({ ...node, output_ports: policyPorts(node, kind),
          operator: withPolicy(operator, policyFor(kind)),
        });
      }}>
        <option value="error">报错</option>
        <option value="drop">丢弃</option>
        <option value="side_output" disabled={!streamMode || !supported}>侧输出</option>
      </select>
    </label>
    {bound && <p>请先断开迟到数据的连线并移除对应的输出绑定。</p>}
    {!supported && <p>当前运行时尚未确认支持迟到侧输出，请先校验再启动任务。</p>}
    {policy.kind === 'side_output' && <>
      <h3>迟到侧输出</h3>
      <p>迟到数据不按事件时间排序，不发送水位线或空闲标记，仍传递屏障和结束信号。</p>
      <p>本地边界 {operator.kind === 'rolling' ? 't' : 'group closing time'} + {operator.spec.allowed_lateness_micros}µs ≤ W.</p>
      <p>64 位诊断时间和序列号保留在 Arrow 中，不提供 JSON 行预览。</p>
      <p>late_rows 记录从正常输出排除的行数。交付量以输出端和连线指标为准。</p>
    </>}
  </section>;
}
