import type { NodeConfig } from '../types';

export const statusText: Record<string, string> = {
  pending: '等待中',
  running: '运行中',
  completed: '已完成',
  failed: '运行失败',
  timed_out: '已超时',
  cancelled: '已取消',
  cancelling: '正在取消',
};
export const statusName = (s: string) => statusText[s] ?? s;
const titles: Record<string, string> = {
  calculate: '计算',
  positions: '持仓变化',
  asof_join: '持仓对齐',
  apply_initial_positions: '合并期初持仓',
  mark_to_market: '合约市值',
  total_by_instant: '窗口汇总',
  contract_market_value: '合约明细',
  strategy_market_value: '策略市值',
  market_quotes: '实时行情',
  trade_flows: '成交流水',
  initial_positions: '期初持仓',
  sample: '示例数据',
  intraday_quotes: '分时行情',
  output: '计算结果',
  input: '输入数据',
  late: '迟到数据',
};
export function titleOf(id: string) {
  return (
    titles[id] ??
    id.replace(
      /^(expression|sql|snapshot_sql|aligned_snapshot_sql|stream_join|source)_(\d+)$/,
      (_, kind: string, n: string) =>
        (kind === 'source' ? '数据源' : operatorName[kind as NodeConfig['operator']['kind']]) + ' ' + n,
    )
  );
}
export function outputName(id: string) {
  const key = outputKey(id);
  if (key === 'strategy_market_value') return '策略市值汇总';
  if (key === 'contract_market_value') return '合约市值明细';
  return titleOf(key);
}
export const outputKey = (id: string) => id.replace(/\.output$/, '');
export const projectName = (name: string) =>
  name === 'Untitled flow'
    ? '未命名指标'
    : name.replace(/^Strategy market value · (SQL \(batch\)|Streaming|Python.*)$/, '策略市值');
export const operatorName: Record<NodeConfig['operator']['kind'], string> = {
  expression: '表达式',
  sql: 'DataFusion SQL',
  snapshot_sql: '快照 SQL',
  aligned_snapshot_sql: '对齐快照 SQL',
  stream_join: '时序关联',
  stream_asof_join: '时点关联',
  window: '窗口聚合',
  rolling: '滚动计算',
  cross_section: '截面计算',
  union: '合并',
  bounded_over: '窗口计算',
  bounded_order: '排序',
  distinct: '去重',
  external: '外部算子',
};
export const readableField = (name: string) =>
  (
    ({
      strategy_market_value_cents: '策略市值',
      market_value_cents: '合约市值',
      price_cents: '合约价格',
      position: '持仓量',
      contract_multiplier: '合约乘数',
      initial_position: '期初持仓',
      cumulative_trade_delta: '累计成交',
      valuation_time: '估值时间',
      event_time: '事件时间',
      contract: '合约代码',
      quantity_delta: '成交量变化',
      price: '价格',
      volume: '成交量',
      turnover: '成交额',
      sequence: '序列号',
      total: '总计',
    }) as Record<string, string>
  )[name] ?? name;
