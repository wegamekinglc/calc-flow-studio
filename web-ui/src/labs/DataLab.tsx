import { SourceMonitor } from './SourceMonitor';
import { useEffect, useState } from 'react';
import {
  ArrowRight,
  ChartNoAxesCombined,
  ChevronRight,
  Copy,
  Database,
  Pencil,
  Plus,
  RefreshCw,
  Workflow,
  Clock3,
  KeyRound,
  Hash,
  History,
} from 'lucide-react';
import { projectName } from './labels';
import { api } from '../api/client';
import type { ProjectDocument } from '../types';
import { ActionDialog } from '../components/ActionDialog';
import { icons, Rows, SearchBox, Group, CopyKey, FieldType } from './Common';
import { SourceEditor } from './SourceEditor';
import {
  dateLabel,
  display,
  externalInputs,
  findSource,
  kinds,
  newDraft,
  problem,
  roles,
  sourceVersion,
  type Draft,
  type Header,
  type Source,
} from './model';

interface Props {
  project: ProjectDocument;
  editing?: Draft;
  setEditing: (draft: Draft | undefined) => void;
  types: readonly string[];
  disabled: boolean;
  focus?: Header | 'samples';
  onExample: (mode: ProjectDocument['runtime']['mode']) => void;
  onUse: (source: Source, port?: string) => void;
  onOpen: (id: string) => void;
  onCopy: (i: number) => Draft | null;
}

function consumers(
  refs: Awaited<ReturnType<typeof api.sourceReferences>>,
  catalog: Header[],
  key: string,
  version: number,
) {
  return refs.flatMap((p) =>
    p.inputs.flatMap((input) => {
      const match = findSource(catalog, input);
      return match?.key === key && match.version === version
        ? [{ id: p.id, name: p.name, port: input.port }]
        : [];
    }),
  );
}
export function DataLab(props: Props) {
  const [catalog, setCatalog] = useState<Header[]>([]);
  const [refs, setRefs] = useState<Awaited<ReturnType<typeof api.sourceReferences>>>([]);
  const [selection, setSelection] = useState<Header>();
  const { editing, setEditing } = props;
  const [minimized, minimize] = useState(false);
  const [schemaEdit, setSchemaEdit] = useState(false);
  const [search, setSearch] = useState('');
  const [refresh, reload] = useState(0);
  const [error, setError] = useState('');
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const ctrl = new AbortController();
    void Promise.all([api.sources(ctrl.signal), api.sourceReferences(ctrl.signal)])
      .then(([items, projects]) => {
        if (ctrl.signal.aborted) return;
        setCatalog(items);
        setRefs(projects);
        setReady(true);
        setError('');
      })
      .catch((e) => {
        if (!ctrl.signal.aborted) setError(problem(e));
      });
    return () => ctrl.abort();
  }, [refresh]);
  const samples = catalog.filter((h) => h.version === 0);
  const seen = new Set<string>();
  const sources = catalog.filter((v) => {
    if (v.version === 0 || seen.has(v.key)) return false;
    seen.add(v.key);
    return true;
  });
  const focus = props.focus === 'samples' ? samples[0] : props.focus;
  const selected = selection ?? focus ?? sources[0] ?? samples[0];
  const count = sources.length + samples.length;
  const ownGroups = (Object.keys(kinds) as Draft['kind'][]).map((kind) => ({
    title: kinds[kind],
    items: sources.filter((h) => h.kind === kind),
  }));
  const sampleGroup = { title: '内置样例', items: samples };
  const groups = (props.focus === 'samples' ? [sampleGroup, ...ownGroups] : [...ownGroups, sampleGroup])
    .map(({ title, items }) => ({
      title,
      items: items.filter((h) =>
        [h.name, h.key, title, kinds[h.kind]].join(' ').toLowerCase().includes(search.trim().toLowerCase()),
      ),
    }))
    .filter((g) => g.items.length);
  const show = (header: Header) => {
    setSelection(header);
  };
  const add = () => {
    setSchemaEdit(false);
    setEditing(newDraft());
  };
  return (
    <main className="layout">
      <aside className="side">
        <div className="sidehead">
          <div className="spread">
            <h2 className="row">
              数据源 <span className="num">{count}</span>
            </h2>
            <button className="btn small" onClick={minimized ? () => minimize(false) : add}>
              <Plus />
              {minimized ? '继续编辑' : '接入数据源'}
            </button>
          </div>
          <SearchBox value={search} set={setSearch} placeholder="搜索数据源" shortcut />
        </div>
        <div className="tree scroll">
          {groups.map(({ title, items }) => (
            <Group key={title} title={title} count={items.length}>
              {items.map((h) => {
                const Icon = icons[h.kind];
                const active = selected?.key === h.key && (selected.version === 0) === (h.version === 0);
                return (
                  <button
                    key={h.key}
                    title={h.key}
                    aria-current={active}
                    className={'item ' + (active ? 'on' : '')}
                    onClick={() => show(h)}
                  >
                    <Icon className={h.kind} />
                    <span className="fill truncate">{h.name}</span>
                    <small className="dim">
                      {h.version === 0 ? kinds[h.kind] : sourceVersion(h.version)}
                    </small>
                  </button>
                );
              })}
            </Group>
          ))}
          {ready && search && !groups.length && <p className="lab-empty">未找到数据源</p>}
          {!!props.project.data_sources.length && !search && (
            <Group title="从当前指标接入" count={props.project.data_sources.length}>
              {props.project.data_sources.map((s, i) => (
                <button
                  key={i}
                  className="item"
                  disabled={props.disabled || minimized}
                  onClick={() => {
                    const d = props.onCopy(i);
                    if (d) {
                      minimize(false);
                      setSchemaEdit(false);
                      setEditing(d);
                    }
                  }}
                >
                  <Plus />
                  <span className="truncate">{s.input}</span>
                </button>
              ))}
            </Group>
          )}
        </div>
        <div className="sidefoot">
          <button className="bare muted" onClick={() => reload(refresh + 1)}>
            刷新数据源
            <RefreshCw />
          </button>
        </div>
      </aside>
      {editing && (
        <SourceEditor
          key={'editor:' + editing.key + ':' + editing.parent}
          downstream={consumers(refs, catalog, editing.key, editing.parent).map(
            (c) => projectName(c.name) + ' · ' + c.port,
          )}
          minimized={minimized}
          minimize={() => minimize(true)}
          startSchema={schemaEdit}
          initial={editing}
          types={[...props.types]}
          onClose={() => setEditing(undefined)}
          onSave={(v) => {
            setSearch('');
            setEditing(undefined);
            reload(refresh + 1);
            const { key, name, kind } = v.definition;
            setSelection({ key, name, kind, version: v.version, published: v.published, signature: '' });
          }}
        />
      )}
      {error ? (
        <div className="lab-error">{error}</div>
      ) : selected ? (
        <SourceDetails
          {...props}
          key={selected.key + ':' + selected.version}
          selected={catalog.find((h) => h.key === selected.key && h.version === selected.version) ?? selected}
          versions={catalog.filter((s) => s.key === selected.key && s.version !== 0)}
          catalog={catalog}
          refs={refs}
          onSelect={show}
          onEdit={(v, schema) => {
            if (minimized && !window.confirm('放弃暂存的草稿并编辑此数据源吗？')) return;
            minimize(false);
            setSchemaEdit(schema);
            setEditing(v);
          }}
        />
      ) : (
        <section className="lab-welcome">
          <Database />
          <h1>{ready ? '接入第一个数据源' : '读取数据源…'}</h1>
          {ready && (
            <>
              <p>定义字段和时间语义，发布版本后即可在多个指标中复用。</p>
              <button className="btn primary" onClick={minimized ? () => minimize(false) : add}>
                <Plus />
                {minimized ? '恢复草稿' : '开始接入'}
              </button>
            </>
          )}
        </section>
      )}
    </main>
  );
}

function SourceDetails({
  selected,
  versions,
  catalog,
  refs,
  onSelect,
  onEdit,
  project,
  onUse,
  onOpen,
  onExample,
  disabled,
}: Props & {
  selected: Header;
  versions: Header[];
  catalog: Header[];
  refs: Awaited<ReturnType<typeof api.sourceReferences>>;
  onSelect: (v: Header) => void;
  onEdit: (v: Draft, schema: boolean) => void;
}) {
  const [source, setSource] = useState<Source>();
  const [error, setError] = useState('');
  const [tab, setTab] = useState('概览');
  const builtin = selected.version === 0;
  const [preview, setPreview] = useState(builtin);
  const [confirm, setConfirm] = useState<'use' | 'create' | string>();
  const [port, setPort] = useState('');
  const { key, version, kind } = selected;
  useEffect(() => {
    const ctrl = new AbortController();
    void api
      .source(key, version, ctrl.signal)
      .then(setSource)
      .catch((e) => {
        if (!ctrl.signal.aborted) setError(problem(e));
      });
    return () => ctrl.abort();
  }, [key, version]);
  if (!source) return <section className="lab-content">{error || '读取版本…'}</section>;
  const { definition: d, sample } = source;
  const stream = kind === 'stream';
  const Icon = icons[d.kind];
  const downstream = consumers(refs, catalog, key, version);
  const ports = externalInputs(project.graph);
  const compatible = (project.runtime.mode === 'stream') === stream && ports.length > 0;
  const target = port || ports[0]?.binding;
  const edit = (schema: boolean) => onEdit({ ...d, parent: version }, schema);
  const latest = !builtin && versions[0]?.version === version;
  const intraday = key === 'intraday_quotes';
  const copy = () => {
    let key = d.key + '_copy';
    for (let i = 2; catalog.some((s) => s.key === key); i++) key = d.key + '_copy' + i;
    onEdit({ ...d, key, name: d.name + ' · 副本', parent: 0 }, false);
  };
  const format = d.format === 'arrow_ipc' ? 'Parquet · Arrow IPC' : d.format.toUpperCase();
  const metadata = [
    ['接入方式', kinds[kind] + ' · ' + format],
    ['数据位置', d.origin || '内嵌表'],
    ...(stream
      ? [
          ['事件时间', d.fields.find((f) => f.role === 'event_time')?.name ?? '未设置'],
          ['水位线延迟', d.delay_ms + ' ms'],
        ]
      : [['记录数', sample.total?.toLocaleString() ?? '—']]),
    ...(source.published ? [['发布时间', dateLabel(source.published)]] : []),
  ];
  return (
    <section className="detail scroll">
      <div className="detail-inner">
        <div className="spread detail-header">
          <div className="identity">
            <div className={'tile ' + kind}>
              <Icon size={26} />
            </div>
            <div>
              <div className="flex">
                <h1>{d.name}</h1>
                <span className="chip">
                  <i className="dot" />
                  {builtin ? '内置样例' : '已发布'}
                </span>
                {!builtin && <span className="tag">v{version}</span>}
              </div>
              <div className="row">
                <code>{key}</code>
                <CopyKey value={key} />
              </div>
            </div>
          </div>
          <div className="actions">
            {builtin && (
              <button className="btn" onClick={copy}>
                <Copy />
                复制为数据源
              </button>
            )}
            {latest && (
              <button className="btn" onClick={() => edit(false)}>
                <Pencil />
                编辑配置
              </button>
            )}
            {compatible && (
              <button disabled={disabled} className="btn" onClick={() => setConfirm('use')}>
                绑定当前指标
                <ArrowRight />
              </button>
            )}
            <button className="btn primary" disabled={disabled} onClick={() => setConfirm('create')}>
              <Plus />
              新建指标
            </button>
          </div>
        </div>
        <div className="tabs">
          {['概览', '接入配置', '下游指标', ...(builtin ? [] : ['版本记录'])].map((t) => (
            <button key={t} className={tab === t ? 'on' : ''} onClick={() => setTab(t)}>
              {t}
              {t === '下游指标' && <span className="num">{downstream.length}</span>}
            </button>
          ))}
        </div>
        {tab === '概览' && (
          <>
            {builtin && (
              <div className="sample-guide card flex">
                <ChartNoAxesCombined className="mint" />
                <div className="fill">
                  <h3>
                    {intraday
                      ? '用 60 分钟的模拟行情计算成交额'
                      : '策略市值 · ' + (stream ? '流处理' : '批处理')}
                  </h3>
                  <p>
                    {intraday
                      ? '点击「新建指标」，运行预填的 SQL，再到「输出」查看价格、成交量和成交额曲线。'
                      : (stream ? '按事件时间回放内置文件，读完后任务结束。' : '') +
                        '可单独新建指标，也可结合行情、成交和期初持仓计算策略市值。'}
                  </p>
                </div>
                {!intraday && (
                  <button className="btn small" disabled={disabled} onClick={() => setConfirm('example')}>
                    打开样例指标 <ArrowRight />
                  </button>
                )}
              </div>
            )}
            {stream ? (
              <SourceMonitor source={source} header={selected} catalog={catalog} />
            ) : (
              <div className="card staticmeta">
                {metadata.map(([k, v]) => (
                  <div key={k} className="stack">
                    <small className="muted">{k}</small>
                    <b>{v}</b>
                  </div>
                ))}
              </div>
            )}
            <div className="spread schema-head">
              <div className="tabs">
                <button className={preview ? '' : 'on'} onClick={() => setPreview(false)}>
                  字段结构<span className="num">{d.fields.length}</span>
                </button>
                <button className={preview ? 'on' : ''} onClick={() => setPreview(true)}>
                  样例数据
                </button>
              </div>
              {latest && (
                <button className="btn small" onClick={() => edit(true)}>
                  <Pencil />
                  编辑字段
                </button>
              )}
            </div>
            {!preview ? (
              <div className="card scroll">
                <table className="fields">
                  <thead>
                    <tr>
                      {['#', '字段名', '数据类型', '可空', '字段角色', '样例值', '说明'].map((n) => (
                        <th key={n}>{n}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {d.fields.map((f, i) => (
                      <tr key={f.name}>
                        <td>{i + 1}</td>
                        <td>
                          <code>{f.name}</code>
                        </td>
                        <td>
                          <FieldType type={f.data_type} />
                        </td>
                        <td className="muted">{f.nullable ? '是' : '否'}</td>
                        <td>
                          {f.role === 'value' ? (
                            <span className="dim">—</span>
                          ) : (
                            <span
                              className={
                                'role ' +
                                (f.role === 'event_time'
                                  ? 'gold'
                                  : f.role === 'dimension'
                                    ? 'violet'
                                    : 'blue')
                              }
                            >
                              {f.role === 'event_time' ? (
                                <Clock3 />
                              ) : f.role === 'dimension' ? (
                                <KeyRound />
                              ) : (
                                <Hash />
                              )}
                              {roles[f.role]}
                            </span>
                          )}
                        </td>
                        <td>
                          <code>{sample.rows.length ? display(sample.rows[0]?.[f.name]) : '—'}</code>
                        </td>
                        <td className="muted">{f.description || '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : stream && !builtin ? (
              <p className="lab-empty card">
                当前仅保存文件流的接入配置。启动任务后，可在「输出」中查看已提交的数据。
              </p>
            ) : (
              <Rows
                rows={sample.rows}
                columns={d.fields.map((f) => ({ name: f.name, type: f.data_type }))}
                name={key}
              />
            )}
          </>
        )}
        {tab === '接入配置' && (
          <section className="card settings-list">
            {[...metadata, ['数据源标识', key], ['版本', sourceVersion(version)]].map(([k, v]) => (
              <div className="flex" key={k}>
                <span className="muted">{k}</span>
                {v}
              </div>
            ))}
          </section>
        )}
        {tab === '版本记录' &&
          versions.map((h, i) => (
            <button className="dialog-row" onClick={() => onSelect(h)} key={h.version}>
              <History />v{h.version} {i === 0 && <span className="chip">最新</span>}
              <span className="fill">{h.name}</span>
              {h.published && dateLabel(h.published)}
              <ChevronRight />
            </button>
          ))}
        {tab === '下游指标' &&
          (!downstream.length ? (
            <p className="lab-empty card">尚无已保存的指标引用此版本</p>
          ) : (
            downstream.map((item) => (
              <button
                className="dialog-row"
                disabled={disabled}
                key={item.id + ':' + item.port}
                onClick={() => setConfirm('open:' + item.id)}
              >
                <Workflow />
                <span className="fill">{projectName(item.name)}</span>
                <code>{item.port}</code>
                <ChevronRight />
              </button>
            ))
          ))}
      </div>
      {confirm && (
        <ActionDialog
          title={
            confirm === 'use'
              ? '绑定到 ' + projectName(project.name)
              : confirm === 'create'
                ? builtin
                  ? '使用「' + d.name + '」新建指标'
                  : '使用此版本新建指标'
                : confirm === 'example'
                  ? '打开策略市值样例'
                  : '打开下游指标'
          }
          onClose={() => setConfirm(undefined)}
          actions={
            <>
              <button onClick={() => setConfirm(undefined)}>取消</button>
              <button
                className="lab-primary"
                disabled={disabled}
                onClick={() => {
                  if (confirm.startsWith('open:')) onOpen(confirm.slice(5));
                  else if (confirm === 'example') onExample(stream ? 'stream' : 'batch');
                  else onUse(source, confirm === 'use' ? target : undefined);
                  setConfirm(undefined);
                }}
              >
                确认
              </button>
            </>
          }
        >
          {confirm === 'use' ? (
            <>
              <label>
                输入端口
                <select value={target} onChange={(e) => setPort(e.target.value)}>
                  {ports.map((p) => (
                    <option key={p.binding}>{p.binding}</option>
                  ))}
                </select>
              </label>
              <p>
                使用 {d.key} · {sourceVersion(version)}{' '}
                替换此端口的数据和字段定义，保留计算逻辑。保存指标后生效。
              </p>
            </>
          ) : (
            <p>这将切换指标。当前指标中尚未保存的修改会丢失。</p>
          )}
        </ActionDialog>
      )}
    </section>
  );
}
