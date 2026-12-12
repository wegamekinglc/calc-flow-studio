import {
  CodeXml,
  GitMerge,
  Radio,
  Table2,
  FileInput,
  ChartSpline,
  SquareFunction,
  Sigma,
} from 'lucide-react';
import { operatorName, titleOf } from '../labs/labels';
import { Handle, Position, type Node, type NodeProps } from '@xyflow/react';

import type { NodeConfig } from '../types';

export interface FlowNodeData extends Record<string, unknown> {
  label: string;
  caption?: string;
  title?: string;
  version?: string;
  role?: 'stream' | 'file' | 'table' | 'result';
  target?: string;
  kind: NodeConfig['operator']['kind'];
  inputPorts: string[];
  outputPorts: string[];
}

export type CalculationFlowNode = Node<FlowNodeData, 'calculation'>;

export function CalculationNode({ data, selected }: NodeProps<CalculationFlowNode>) {
  const style = data.role ?? data.kind;
  const [Icon, color] =
    style === 'stream'
      ? [Radio, 'mint']
      : style === 'file'
        ? [FileInput, 'gold']
        : style === 'table'
          ? [Table2, 'blue']
          : style === 'result'
            ? [ChartSpline, 'gold']
            : style === 'expression'
              ? [SquareFunction, 'mint']
              : style.includes('join')
                ? [GitMerge, 'blue']
                : style.includes('sql')
                  ? [CodeXml, 'violet']
                  : [Sigma, 'gold'];
  const title = data.title ?? titleOf(data.label);
  const caption = data.caption ?? operatorName[data.kind];
  return (
    <div title={data.label} className={'node calculation-node ' + style + (selected ? ' selected' : '')}>
      {data.inputPorts.map((port, index) => (
        <Handle
          id={port}
          key={port}
          type="target"
          position={Position.Left}
          style={{ top: `${((index + 1) / (data.inputPorts.length + 1)) * 100}%` }}
        />
      ))}

      <div className="row">
        <span className={'tile ' + color}>
          <Icon />
        </span>
        <b className="truncate">{title}</b>
        {data.version && <small className="sub">{data.version}</small>}
      </div>
      <small className="truncate">{caption}</small>
      {data.outputPorts.map((port, index) => (
        <Handle
          id={port}
          key={port}
          type="source"
          position={Position.Right}
          style={{ top: `${((index + 1) / (data.outputPorts.length + 1)) * 100}%` }}
        />
      ))}
    </div>
  );
}
