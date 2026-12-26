import { useState } from 'react';
import { Check, Plus, Trash2, Upload, WandSparkles, ArrowRight } from 'lucide-react';
import { api } from '../api/client';
import { icons, Rows, Modal } from './Common';
import { projectName } from './labels';
import { SourceTrial } from './SourceTrial';
import type { Consumer } from './trialModel';
import {
  blankField,
  changes,
  kinds,
  newDraft,
  problem,
  roles,
  type Draft,
  type Field,
  type Header,
  type Sample,
  type Source,
} from './model';

export function SourceEditor({
  initial,
  downstream,
  catalog,
  startSchema,
  minimized,
  minimize,
  types,
  onClose,
  onSave,
}: {
  initial: Draft;
  downstream: Consumer[];
  catalog: Header[];
  startSchema: boolean;
  minimized: boolean;
  minimize: () => void;
  types: string[];
  onClose: () => void;
  onSave: (v: Source) => void;
}) {
  const [step, setStep] = useState(startSchema ? 2 : 1);
  const [draft, setDraft] = useState(initial);
  const [sample, setSample] = useState<Sample>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const stream = draft.kind === 'stream';
  const changed = initial.parent && draft.fields.length ? changes(initial.fields, draft.fields) : [];
  const patch = (partial: Partial<Draft>) => {
    setError('');
    setSample(undefined);
    setDraft((prev) => ({ ...prev, ...partial }));
  };
  const updateField = (index: number, partial: Partial<Field>) =>
    patch({ fields: draft.fields.map((f, i) => (i === index ? { ...f, ...partial } : f)) });
  const perform = async (work: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try {
      await work();
    } catch (e) {
      setError(problem(e));
    } finally {
      setBusy(false);
    }
  };
  const load = (file: File) =>
    perform(async () => {
      if (file.size > 8 * 1024 * 1024) throw new Error('请选择 8 MiB 以内的文件');
      const format = /\.parquet$/i.test(file.name) ? 'arrow_ipc' : /\.csv$/i.test(file.name) ? 'csv' : 'json';
      const content =
        format === 'arrow_ipc'
          ? (await api.importParquet(file, new AbortController().signal)).data
          : await file.text();
      patch({ origin: file.name, format, content, fields: [], name: draft.name || file.name.split('.')[0] });
    });
  const inspect = (infer: boolean, next = step) =>
    perform(async () => {
      const result = await api.inspectSource(infer ? { ...draft, fields: [] } : draft);
      setSample(result);
      setStep(next);
      setDraft({ ...draft, fields: result.fields });
    });
  return (
    <Modal
      minimized={minimized}
      className={step === 1 ? 'wizard' : 'large'}
      title={initial.parent ? '编辑数据源 · ' + initial.name : '接入数据源'}
      onClose={() => {
        if (!busy) onClose();
      }}
      actions={
        <>
          <button className="btn" disabled={busy} onClick={onClose}>
            取消
          </button>
          <button className="bare" disabled={busy} onClick={minimize}>
            暂存草稿
          </button>
          <span className="fill" />
          {step > 1 && (
            <button
              className="btn"
              disabled={busy}
              onClick={() => {
                setError('');
                setStep(step - 1);
              }}
            >
              上一步
            </button>
          )}
          {step === 1 ? (
            <button
              className="btn primary"
              disabled={busy || !draft.name || !draft.key || !(stream ? draft.origin : draft.content)}
              onClick={() => {
                if (stream || draft.fields.length) setStep(2);
                else void inspect(true, 2);
              }}
            >
              {busy ? '处理中…' : '下一步'}
              <ArrowRight />
            </button>
          ) : step === 2 ? (
            <button
              className="btn primary"
              disabled={busy || !draft.fields.length}
              onClick={() => void inspect(false, 3)}
            >
              校验并预览
              <ArrowRight />
            </button>
          ) : (
            <button
              className="btn primary"
              disabled={busy}
              onClick={() => void perform(async () => onSave(await api.publishSource(draft)))}
            >
              <Check />
              {busy ? '处理中…' : '发布 v' + (draft.parent + 1)}
            </button>
          )}
        </>
      }
    >
      <div className="steps">
        <span className={step >= 1 ? 'mint' : ''}>
          <em>1</em>接入配置
        </span>
        <i className="line" />
        <span className={step >= 2 ? 'mint' : ''}>
          <em>2</em>定义字段
        </span>
        <i className="line" />
        <span className={step >= 3 ? 'mint' : ''}>
          <em>3</em>确认发布
        </span>
      </div>
      {error && (
        <div className="lab-error" role="alert">
          {error}
        </div>
      )}
      <fieldset className="stack source-form" disabled={busy}>
        {step === 1 && (
          <>
            {!initial.parent && (
              <div className="choices">
                {(Object.keys(kinds) as Draft['kind'][]).map((kind) => {
                  const Icon = icons[kind];
                  return (
                    <button
                      key={kind}
                      className={'choice ' + (draft.kind === kind ? 'on' : '')}
                      aria-pressed={draft.kind === kind}
                      onClick={() => {
                        if (kind !== draft.kind)
                          patch({
                            ...newDraft(),
                            kind,
                            key: draft.key,
                            name: draft.name,
                            fields: kind === 'stream' ? [blankField()] : [],
                          });
                      }}
                    >
                      <span className={'tile ' + kind}>
                        <Icon />
                      </span>
                      {draft.kind === kind && <Check className="mint" />}
                      <b>{kinds[kind]}</b>
                      <small>
                        {
                          { stream: '服务端文件流', table: '录入 CSV 或 JSON', file: 'CSV / JSON / Parquet' }[
                            kind
                          ]
                        }
                      </small>
                    </button>
                  );
                })}
              </div>
            )}
            <div className="lab-form">
              <label className="field">
                数据源名称
                <input
                  placeholder="如 成交明细"
                  value={draft.name}
                  onChange={(e) => patch({ name: e.target.value })}
                />
              </label>
              <label className="field">
                数据源标识
                <input
                  placeholder="如 trades，字母开头"
                  disabled={!!initial.parent}
                  value={draft.key}
                  onChange={(e) => patch({ key: e.target.value })}
                />
              </label>
              {draft.kind !== 'file' && (
                <label className="field">
                  输入格式
                  <select
                    value={draft.format}
                    onChange={(e) =>
                      patch({ format: e.target.value as Draft['format'], fields: stream ? draft.fields : [] })
                    }
                  >
                    <option value="csv">CSV</option>
                    <option value="json">JSON</option>
                    {stream && <option value="parquet">Parquet</option>}
                  </select>
                </label>
              )}
            </div>
            {stream ? (
              <div className="lab-form">
                <label className="field">
                  服务端文件或目录
                  <input
                    placeholder=".calc-flow-input/trades.csv"
                    value={draft.origin}
                    onChange={(e) => patch({ origin: e.target.value })}
                  />
                </label>
              </div>
            ) : draft.kind === 'file' ? (
              <label className="lab-upload">
                <Upload />
                {draft.origin || '选择文件'}
                <input
                  type="file"
                  accept=".csv,.json,.jsonl,.ndjson,.parquet"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void load(f);
                    e.target.value = '';
                  }}
                />
              </label>
            ) : (
              <label className="field">
                表数据
                <textarea
                  rows={5}
                  value={draft.content}
                  placeholder={
                    draft.format === 'csv' ? '第一行为字段名，每行一条记录' : '输入 JSON 数组或逐行 JSON'
                  }
                  onChange={(e) => patch({ content: e.target.value, fields: [] })}
                />
              </label>
            )}
          </>
        )}
        {step === 2 && (
          <>
            <div className="lab-bar">
              <h2 className="lab-grow">
                字段定义 <small>共 {draft.fields.length}</small>
              </h2>
              {stream ? (
                <button onClick={() => patch({ fields: [...draft.fields, blankField()] })}>
                  <Plus />
                  添加字段
                </button>
              ) : (
                <button disabled={!draft.content} onClick={() => void inspect(true)}>
                  <WandSparkles />
                  推断字段
                </button>
              )}
            </div>
            {draft.fields.length > 0 ? (
              <div className="lab-fields">
                {draft.fields.map((f, i) => (
                  <div key={i}>
                    <input
                      aria-label={'字段名 ' + (i + 1)}
                      placeholder="字段名"
                      value={f.name}
                      onChange={(e) => updateField(i, { name: e.target.value })}
                    />
                    <select
                      aria-label={'数据类型 ' + (i + 1)}
                      value={f.data_type}
                      onChange={(e) => updateField(i, { data_type: e.target.value })}
                    >
                      {types.map((t) => (
                        <option key={t}>{t}</option>
                      ))}
                    </select>
                    <select
                      aria-label={'字段角色 ' + (i + 1)}
                      value={f.role}
                      onChange={(e) => updateField(i, { role: e.target.value as Field['role'] })}
                    >
                      {Object.entries(roles).map(([k, v]) => (
                        <option value={k} key={k}>
                          {v}
                        </option>
                      ))}
                    </select>
                    <label className="field">
                      <input
                        type="checkbox"
                        checked={f.nullable}
                        onChange={(e) => updateField(i, { nullable: e.target.checked })}
                      />
                      可空
                    </label>
                    <input
                      placeholder="字段描述"
                      aria-label={'描述 ' + (i + 1)}
                      value={f.description}
                      onChange={(e) => updateField(i, { description: e.target.value })}
                    />
                    {stream && (
                      <button
                        aria-label="删除字段"
                        onClick={() => patch({ fields: draft.fields.filter((_, j) => i !== j) })}
                      >
                        <Trash2 />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            ) : (
              <p className="lab-empty">填写名称和标识，提供数据后点击「推断字段」。</p>
            )}
            {stream && draft.fields.some((f) => f.role === 'event_time') && (
              <label className="field">
                事件时间水位线延迟（毫秒）
                <input
                  type="number"
                  min="0"
                  value={draft.delay_ms}
                  onChange={(e) => patch({ delay_ms: Number(e.target.value) })}
                />
              </label>
            )}
          </>
        )}
        {step === 3 && sample && (
          <>
            <div className="flex">
              <h2>{draft.name}</h2>
              <code>{draft.key}</code>
              <span className="tag">{kinds[draft.kind]}</span>
              <span className="num">{draft.fields.length} 个字段</span>
            </div>
            {!!initial.parent && (
              <p className="lab-note">
                {changed.length ? '可能影响下游 · ' + changed.join('、') + '。' : ''}
                已绑定指标继续使用原版本。
                {!!downstream.length && (
                  <span className="impact-list">
                    下游引用（{downstream.length}） · {downstream.map((c) => projectName(c.name) + ' · ' + c.port).join('、')}
                  </span>
                )}
              </p>
            )}
            <p className="lab-good">
              校验通过{' '}
              {sample.total != null && ' · 共 ' + sample.total + ' 行，预览 ' + sample.rows.length + ' 行'}
            </p>
            {!!draft.parent && !stream && !minimized && (
              <SourceTrial draft={draft} sample={sample} downstream={downstream} catalog={catalog} />
            )}
            {!stream && (
              <Rows
                rows={sample.rows}
                columns={sample.fields.map((f) => ({ name: f.name, type: f.data_type }))}
                name={draft.key}
              />
            )}
          </>
        )}
      </fieldset>
    </Modal>
  );
}
