import {
  getBezierPath,
  MiniMap,
  MiniMapNode,
  useEdges,
  useInternalNode,
  useStore,
  type Edge,
  type HandleType,
  type InternalNode,
  type MiniMapNodeProps,
} from '@xyflow/react';

import type { CalculationFlowNode } from './CalculationNode';

const nodeColor = (node: CalculationFlowNode) => {
  const { kind } = node.data;
  if (kind === 'sql' || kind === 'snapshot_sql' || kind === 'aligned_snapshot_sql') return '#ef9456';
  if (kind === 'stream_join') return '#56a8d5';
  if (kind === 'external') return '#a994ff';
  return '#56d5b2';
};

function portPosition(node: InternalNode | undefined, type: HandleType, id: string | null | undefined) {
  if (!node || node.hidden) return null;
  const handles = node.internals.handleBounds?.[type];
  const handle = id ? handles?.find((candidate) => candidate.id === id) : handles?.[0];
  if (!handle) return null;
  const { x, y } = node.internals.positionAbsolute;
  return {
    // CalculationNode places outputs on the right and inputs on the left.
    x: x + handle.x + (type === 'source' ? handle.width : 0),
    y: y + handle.y + handle.height / 2,
    side: handle.position,
  };
}

function MiniMapEdge({ edge }: { edge: Edge }) {
  const sourceNode = useInternalNode(edge.source);
  const targetNode = useInternalNode(edge.target);
  const source = portPosition(sourceNode, 'source', edge.sourceHandle);
  const target = portPosition(targetNode, 'target', edge.targetHandle);
  if (edge.hidden || !source || !target) return null;
  const [path] = getBezierPath({
    sourceX: source.x, sourceY: source.y, sourcePosition: source.side,
    targetX: target.x, targetY: target.y, targetPosition: target.side,
  });
  return <path className="flow-minimap-edge" d={path} />;
}

function MiniMapEdges() {
  const edges = useEdges();
  return <g aria-hidden="true">{edges.map((edge) => <MiniMapEdge key={edge.id} edge={edge} />)}</g>;
}

function MiniMapNodeWithEdges(props: MiniMapNodeProps) {
  const firstVisibleNode = useStore(({ nodes }) => nodes.find((node) =>
    !node.hidden && node.measured?.width !== undefined && node.measured.height !== undefined)?.id === props.id);
  return <>
    {/* Draw the connections once, behind every node in the minimap's SVG. */}
    {firstVisibleNode && <MiniMapEdges />}
    <MiniMapNode {...props} />
  </>;
}

export function FlowMiniMap() {
  return (
    <MiniMap
      nodeComponent={MiniMapNodeWithEdges}
      nodeColor={nodeColor}
      bgColor="#15332a"
      maskColor="rgba(7, 20, 18, 0.35)"
      maskStrokeColor="#b5dfd2"
      maskStrokeWidth={2}
    />
  );
}
