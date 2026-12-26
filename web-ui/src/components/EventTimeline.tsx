import { useState } from 'react';
import type { JobHistory } from '../hooks/useJobEvents';
import type { JobEvent } from '../types';

const labels: Record<JobEvent['type'], string> = {
  state: '状态', progress: '进度', checkpoint: '检查点', terminal: '终态',
};

export function EventTimeline({ history, active }: { history: JobHistory; active: boolean }) {
  const [filter, setFilter] = useState('');
  const { events, firstSequence, polling } = history;
  const visible = events.filter((event) => !filter || event.type === filter).reverse();
  const gaps = events.flatMap(({ gap }) => gap ? [gap] : []);
  return (
    <section className="run-metrics event-timeline" aria-label="事件时间线">
      <div className="spread">
        <h3>事件时间线</h3>
        <label className="row">
          事件类型
          <select value={filter} onChange={(e) => setFilter(e.target.value)}>
            <option value="">全部</option>
            {Object.entries(labels).map(([type, name]) => <option key={type} value={type}>{name}</option>)}
          </select>
        </label>
      </div>
      {firstSequence !== undefined && <p>从序号 {firstSequence} 开始观察，保留最近 100 条事件。</p>}
      {polling && (
        <p className="event-notice">
          {active ? '事件连接已断开，正在进行状态轮询。' : '事件连接断开后曾切换为状态轮询。'}
          轮询期间无法确定未观察到的事件范围。
        </p>
      )}
      {gaps.length > 0 && (
        <>
          <div className="event-gaps">
            {gaps.map(({ from, to }) => (
              <span className="event-notice" key={from}>未观察到序号 {from === to ? from : from + '–' + to}</span>
            ))}
          </div>
          <p>断档仅说明浏览器未观察到部分事件，不能据此判断检查点失败或输出丢行。</p>
        </>
      )}
      {visible.length ? (
        <div className="table-wrap">
          <table>
            <thead><tr><th>序号</th><th>时间</th><th>类型</th><th>检查点编号</th></tr></thead>
            <tbody>
              {visible.map(({ sequence, timestamp, type, epoch }) => (
                <tr key={sequence}>
                  <td>{sequence}</td>
                  <td><time dateTime={timestamp}>{timestamp}</time></td>
                  <td>{labels[type]}</td>
                  <td>{epoch ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : <p>{filter ? '当前窗口内没有此类事件。' : '尚未收到事件。'}</p>}
    </section>
  );
}
