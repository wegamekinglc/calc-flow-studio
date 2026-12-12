import { Activity, Layers3 } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { Dispatch } from 'react';
import { externalOutputs, hasLateOutput } from '../portNamesModel';

import type {
  ConnectorCapability,
  EditableProject,
  ProjectSinkBinding,
  ProjectSourceBinding,
} from '../types';
import { useEditableRows } from './useEditableRows';

interface StreamConfigEditorProps {
  project: EditableProject;
  connectors: readonly ConnectorCapability[];
  onChange: Dispatch<EditableProject>;
  runtimeBusy?: boolean;
  editingDisabled?: boolean;
  exampleModeSwitch?: {
    disabled: boolean;
    onChange: Dispatch<EditableProject['runtime']['mode']>;
  };
}

interface JsonEditorProps {
  label: string;
  value: object;
  onChange: Dispatch<Record<string, unknown>>;
}

const connectorKey = (connector: ConnectorCapability): string =>
  `${connector.provider}:${connector.name}:${connector.version}`;

const connectorRef = (connector: ConnectorCapability) => ({
  provider: connector.provider,
  name: connector.name,
  version: connector.version,
});

function JsonEditor({ label, value, onChange }: JsonEditorProps) {
  const canonical = JSON.stringify(value, null, 2);
  const [text, setText] = useState(canonical);
  const [error, setError] = useState('');

  useEffect(() => {
    setText(canonical);
  }, [canonical]);

  return (
    <label>
      {label}
      <textarea
        value={text}
        rows={4}
        onChange={(event) => {
          const next = event.target.value;
          setText(next);
          try {
            const parsed: unknown = JSON.parse(next);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
              throw new Error('请输入 JSON 对象');
            }
            setError('');
            onChange(parsed as Record<string, unknown>);
          } catch (parseError) {
            setError(parseError instanceof SyntaxError ? 'JSON 格式无效' : (parseError as Error).message);
          }
        }}
      />
      {error && <small className="field-error">{error}</small>}
    </label>
  );
}

const defaultSource = (connector: ConnectorCapability | undefined): ProjectSourceBinding | null =>
  connector
    ? {
        binding: 'input',
        connector: connectorRef(connector),
        format: null,
        options: connector.name === 'file' ? { path: '.calc-flow-input/input.json', format: 'json' } : {},
        secrets: {},
        watermark: { policy: 'disabled' },
        schema: [],
      }
    : null;

const defaultSink = (connector: ConnectorCapability | undefined): ProjectSinkBinding | null =>
  connector
    ? {
        binding: 'output',
        connector: connectorRef(connector),
        delivery: 'at_least_once',
        format: null,
        options: connector.name === 'file' ? { path: '.calc-flow-output', output: 'results' } : {},
        secrets: {},
      }
    : null;

export function StreamConfigEditor({
  project,
  connectors,
  onChange,
  editingDisabled = false,
  exampleModeSwitch,
}: StreamConfigEditorProps) {
  const sources = connectors.filter(({ kind }) => kind === 'source' || kind === 'both');
  const sinks = connectors.filter(({ kind }) => kind === 'sink' || kind === 'both');
  const sourceRows = useEditableRows(
    project.sources,
    (next) => {
      onChange({ ...project, sources: next });
    },
    project.id,
  );
  const sinkRows = useEditableRows(
    project.sinks,
    (next) => {
      onChange({ ...project, sinks: next });
    },
    project.id,
  );
  const streamOptions = project.runtime.mode === 'stream' ? project.runtime.options : null;
  const streamMode = streamOptions !== null;
  const positionSnapshotExample =
    exampleModeSwitch && project.graph.nodes.some(({ id }) => id === 'apply_initial_positions');
  const lateOutput = project.graph.nodes.some(hasLateOutput);
  const outputs = externalOutputs(project.graph);
  const unresolved = project.sinks.filter(
    (sink) => !outputs.some((output) => output.binding === sink.binding),
  );
  const unbound = outputs.filter((output) => !project.sinks.some((sink) => sink.binding === output.binding));

  const updateSource = sourceRows.update;
  const updateSink = sinkRows.update;

  return (
    <section className="stream-config">
      {exampleModeSwitch && <p className="muted">切换模式时会重新加载示例。</p>}
      {positionSnapshotExample && (
        <p className="muted" role="note" aria-label="策略市值输入">
          期初持仓取自静态快照 <code>initial_positions.parquet</code>。行情与成交来自两条独立的事件流。
          {streamMode ? ' 流处理按事件时间回放 Parquet 文件。' : ' 批处理一次性读取相同的 Parquet 历史数据。'}
        </p>
      )}
      {lateOutput && (
        <p className="muted">
          侧输出仅适用于流处理。请分别绑定两个输出。恢复后迟到数据可能重复交付，两个输出的可见时间也可能不同。
        </p>
      )}

      {streamOptions && (
        <fieldset className="stream-config-fields" disabled={editingDisabled}>
          <label>
            计算图名称
            <input
              value={project.graph.name}
              onChange={(event) => {
                onChange({ ...project, graph: { ...project.graph, name: event.target.value } });
              }}
            />
            {!/^[A-Za-z0-9_.-]+$/.test(project.graph.name) && (
              <small className="field-error">流式计算图名称仅支持英文字母、数字、点、下划线和连字符。</small>
            )}
          </label>
          <p className="muted">文件流读取服务端已有文件。请在输入配置的 path 中填写文件路径。</p>
          <label>
            检查点间隔（毫秒）
            <input
              type="number"
              min={1}
              value={streamOptions.checkpoint_interval_ms}
              onChange={(event) => {
                onChange({
                  ...project,
                  runtime: {
                    mode: 'stream',
                    options: {
                      ...streamOptions,
                      checkpoint_interval_ms: Number(event.target.value),
                    },
                  },
                });
              }}
            />
          </label>
          <label>
            状态存储目录
            <input
              value={project.state.root}
              onChange={(event) => {
                onChange({
                  ...project,
                  state: { ...project.state, root: event.target.value },
                });
              }}
            />
          </label>

          <div className="binding-heading">
            <strong>输入源</strong>
            <button
              type="button"
              className="text-button"
              disabled={!sources.length}
              onClick={() => {
                const source = defaultSource(sources[0]);
                if (source) sourceRows.append(source);
              }}
            >
              添加
            </button>
          </div>
          {sourceRows.rows.map(({ key, value: source }, index) => (
            <article className="binding-card" key={key}>
              <label>
                输入端口
                <input
                  value={source.binding}
                  onChange={(event) => {
                    updateSource(index, { binding: event.target.value });
                  }}
                />
              </label>
              <label>
                连接器
                <select
                  value={`${source.connector.provider}:${source.connector.name}:${source.connector.version}`}
                  onChange={(event) => {
                    const selected = sources.find((item) => connectorKey(item) === event.target.value);
                    if (selected) {
                      updateSource(index, { connector: connectorRef(selected) });
                    }
                  }}
                >
                  {sources.map((connector) => (
                    <option key={connectorKey(connector)} value={connectorKey(connector)}>
                      {connector.name}@{connector.version}
                    </option>
                  ))}
                </select>
              </label>
              <JsonEditor
                label="配置参数"
                value={source.options}
                onChange={(options) => {
                  updateSource(index, { options });
                }}
              />
              <JsonEditor
                label="密钥引用"
                value={source.secrets}
                onChange={(secrets) => {
                  updateSource(index, {
                    secrets: secrets as ProjectSourceBinding['secrets'],
                  });
                }}
              />
              <button
                type="button"
                className="text-button danger"
                onClick={() => {
                  sourceRows.remove(index);
                }}
              >
                移除输入源
              </button>
            </article>
          ))}

          <div className="binding-heading">
            <strong>输出端</strong>
            <button
              type="button"
              className="text-button"
              disabled={!sinks.length}
              onClick={() => {
                const sink = defaultSink(sinks[0]);
                if (sink)
                  sinkRows.append({
                    ...sink,
                    binding: unbound[0]?.binding ?? sink.binding,
                  });
              }}
            >
              添加
            </button>
          </div>
          {lateOutput && unbound.length > 0 && (
            <p className="field-error">未绑定的输出 {unbound.map((output) => output.binding).join(', ')}</p>
          )}
          {unresolved.length > 0 && (
            <p className="field-error">
              请重新绑定没有外部输出的输出端 {unresolved.map((sink) => sink.binding).join(', ')}
            </p>
          )}
          <datalist id="graph-output-bindings">
            {outputs.map((output) => (
              <option key={output.binding} value={output.binding}>
                {output.nodeId}.{output.port} → {output.binding}
              </option>
            ))}
          </datalist>
          {sinkRows.rows.map(({ key, value: sink }, index) => (
            <article className="binding-card" key={key}>
              <label>
                输出端口
                <input
                  list="graph-output-bindings"
                  value={sink.binding}
                  onChange={(event) => {
                    updateSink(index, { binding: event.target.value });
                  }}
                />
              </label>
              <label>
                连接器
                <select
                  value={`${sink.connector.provider}:${sink.connector.name}:${sink.connector.version}`}
                  onChange={(event) => {
                    const selected = sinks.find((item) => connectorKey(item) === event.target.value);
                    if (selected) {
                      updateSink(index, { connector: connectorRef(selected) });
                    }
                  }}
                >
                  {sinks.map((connector) => (
                    <option key={connectorKey(connector)} value={connectorKey(connector)}>
                      {connector.name}@{connector.version}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                交付语义
                <select
                  value={sink.delivery}
                  onChange={(event) => {
                    updateSink(index, {
                      delivery: event.target.value as ProjectSinkBinding['delivery'],
                    });
                  }}
                >
                  <option value="best_effort">尽力交付</option>
                  <option value="at_least_once">至少一次</option>
                  <option value="exactly_once">恰好一次</option>
                </select>
              </label>
              <JsonEditor
                label="配置参数"
                value={sink.options}
                onChange={(options) => {
                  updateSink(index, { options });
                }}
              />
              <JsonEditor
                label="密钥引用"
                value={sink.secrets}
                onChange={(secrets) => {
                  updateSink(index, {
                    secrets: secrets as ProjectSinkBinding['secrets'],
                  });
                }}
              />
              <button
                type="button"
                className="text-button danger"
                onClick={() => {
                  sinkRows.remove(index);
                }}
              >
                移除输出端
              </button>
            </article>
          ))}
        </fieldset>
      )}
    </section>
  );
}

export function RuntimeMode({
  project,
  connectors,
  runtimeBusy = false,
  exampleModeSwitch,
  onChange,
}: StreamConfigEditorProps) {
  const sources = connectors.filter(({ kind }) => kind === 'source' || kind === 'both');
  const sinks = connectors.filter(({ kind }) => kind === 'sink' || kind === 'both');
  const lateOutput = project.graph.nodes.some(hasLateOutput);
  const streamMode = project.runtime.mode === 'stream';
  const setMode = (mode: 'batch' | 'stream') => {
    if (runtimeBusy || mode === project.runtime.mode) return;
    if (exampleModeSwitch) {
      if (!exampleModeSwitch.disabled) exampleModeSwitch.onChange(mode);
      return;
    }
    if (mode === 'batch' && lateOutput) return;
    if (mode === 'stream') {
      const source = defaultSource(sources[0]);
      const sink = defaultSink(sinks[0]);
      onChange({
        ...project,
        graph:
          project.graph.name === 'Main pipeline'
            ? { ...project.graph, name: 'main-pipeline' }
            : project.graph,
        runtime: {
          mode: 'stream',
          options: {
            checkpoint_interval_ms: 30_000,
            max_batch_rows: 10_000,
            max_batch_bytes: 64 * 1024 * 1024,
          },
        },
        data_sources: [],
        sources: source ? [source] : [],
        sinks: sink ? [sink] : [],
      });
      return;
    }
    onChange({
      ...project,
      runtime: {
        mode: 'batch',
        options: {
          max_input_bytes: 10 * 1024 * 1024,
          max_rows: 100_000,
          timeout_seconds: 30,
          memory_limit_mb: 512,
          output_rows: 1000,
        },
      },
      data_sources: project.data_sources.length
        ? project.data_sources
        : [
            {
              id: 'sample',
              input: 'input',
              format: 'inline_json',
              data: [{ a: 1, b: 2 }],
            },
          ],
      sources: [],
      sinks: [],
    });
  };

  return (
    <fieldset className="mode">
      <legend className="sr-label">运行模式</legend>
      <button
        type="button"
        className={!streamMode ? 'on' : ''}
        aria-pressed={!streamMode}
        disabled={runtimeBusy || (exampleModeSwitch ? exampleModeSwitch.disabled : lateOutput)}
        onClick={() => {
          setMode('batch');
        }}
      >
        <Layers3 />
        批处理
      </button>
      <button
        type="button"
        className={streamMode ? 'on' : ''}
        aria-pressed={streamMode}
        disabled={runtimeBusy || exampleModeSwitch?.disabled}
        onClick={() => {
          setMode('stream');
        }}
      >
        <Activity />
        流处理
      </button>
    </fieldset>
  );
}
