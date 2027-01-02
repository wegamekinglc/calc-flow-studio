import { useState, type ReactNode } from 'react';
import {
  ArrowUpRight,
  ChartSpline,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  CodeXml,
  Database,
  FileInput,
  GitMerge,
  Plus,
  Radio,
  Search,
  SquareFunction,
  Table2,
  X,
} from 'lucide-react';
import type { ProjectDocument, RunResponse, JobResponse, ValidationIssue, ValidationReport } from '../types';
import { externalOutputs } from '../portNamesModel';
import { FieldType } from './Common';
import { outputKey, outputName, statusName } from './labels';
import type { MetricInput } from './metricGraph';

const catalog = [
  { kind: 'expression', name: '表达式', Icon: SquareFunction, color: 'mint' },
  { kind: 'sql', name: 'DataFusion SQL', Icon: CodeXml, color: 'violet' },
  { kind: 'stream_join', name: '时序关联', Icon: GitMerge, color: 'blue' },
  { kind: 'snapshot_sql', name: '快照 SQL', Icon: Table2, color: 'gold' },
] as const;

function Binding({
  input,
  locate,
  initial,
}: {
  input: MetricInput;
  locate: (id: string) => void;
  initial: boolean;
}) {
  const [open, setOpen] = useState(initial);
  const Icon = input.role === 'stream' ? Radio : input.role === 'file' ? FileInput : Table2;
  return (
    <>
      <button
        className="binding"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        title={input.name + ' → ' + input.binding}
      >
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        <Icon className={input.role} size={15} />
        <span className="fill truncate">{input.title}</span>
        <span className="version">{input.version}</span>
      </button>
      {open && (
        <div className="fieldlist">
          {input.fields.length ? (
            input.fields.map((f) => (
              <button
                key={f.name}
                title={f.name + ' · ' + f.data_type}
                disabled={!input.target}
                onClick={() => locate(input.target)}
              >
                <FieldType type={f.data_type} compact />
                <span className="truncate">{f.name}</span>
              </button>
            ))
          ) : (
            <small className="muted">{input.target ? '字段由运行时推断' : '尚未绑定端口'}</small>
          )}
        </div>
      )}
    </>
  );
}

export function MetricSide({
  inputs,
  stream,
  python,
  locate,
  add,
  manage,
  samples,
  settings,
}: {
  inputs: MetricInput[];
  stream: boolean;
  python: boolean;
  locate: (id: string) => void;
  add: (kind: (typeof catalog)[number]['kind']) => void;
  manage: () => void;
  samples: () => void;
  settings: () => void;
}) {
  const [search, toggle] = useState(false);
  const [query, setQuery] = useState('');
  return (
    <aside className="side">
      <div className="metricside scroll fill">
        <section className="sourceGroup lab-inputs">
          <div className="sidetitle">
            <h3 className="row">
              输入数据 <span className="num">{inputs.length}</span>
            </h3>
            <button className="icon" onClick={manage} title="从「数据」添加输入" aria-label="绑定数据源">
              <Plus />
            </button>
          </div>
          {inputs.map((s, i) => (
            <Binding key={s.binding + ':' + i} input={s} initial={i === 0} locate={locate} />
          ))}
          {!inputs.length && (
            <button className="bare muted" onClick={settings}>
              配置输入
            </button>
          )}
        </section>
        {!python && (
          <section className="library">
            <div className="sidetitle">
              <h3>算子库</h3>
              <button
                className="icon"
                aria-label="搜索算子"
                onClick={() => {
                  toggle(!search);
                  setQuery('');
                }}
              >
                {search ? <X /> : <Search />}
              </button>
            </div>
            {search && (
              <input
                aria-label="算子名称"
                placeholder="搜索算子"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            )}
            {catalog
              .filter(
                (c) =>
                  (stream || c.kind === 'expression' || c.kind === 'sql') &&
                  c.name.toLowerCase().includes(query.toLowerCase()),
              )
              .map(({ Icon, kind, color, name }) => (
                <button className={'item ' + kind} key={kind} onClick={() => add(kind)}>
                  <span className={'tile ' + color}>
                    <Icon />
                  </span>
                  {name}
                  <Plus />
                </button>
              ))}
          </section>
        )}
      </div>
      <div className="sidefoot input-links">
        <button className="bare" onClick={samples}>
          <Table2 />
          浏览样例数据
          <ArrowUpRight />
        </button>
        <button className="bare" onClick={manage}>
          <Database />
          管理数据源
          <ArrowUpRight />
        </button>
      </div>
    </aside>
  );
}

function issueNode(issue: ValidationIssue, ids: readonly string[] | undefined) {
  if (!ids) return;
  // A native stream compile error may put its path in the project diagnostic.
  const path = issue.path === 'project' && issue.code === 'stream_compile'
    ? /^stored document is invalid: (graph\.nodes\[\d+\]\S*) \[\w+\]:/.exec(issue.message)?.[1]
    : issue.path;
  const index = /^(?:project\.)?graph\.nodes\[(0|[1-9]\d*)\](?:\.|$)/.exec(path ?? '')?.[1];
  const id = index === undefined ? undefined : ids[Number(index)];
  if (id && ids.indexOf(id) === ids.lastIndexOf(id)) return id;
}

export type DockTab = 'output' | 'validation' | 'monitor';
export function OutputDock({
  tab,
  select,
  report,
  nodeIds,
  outdated,
  locate,
  project,
  run,
  open,
  children,
}: {
  tab: DockTab;
  select: (tab: DockTab) => void;
  report: ValidationReport | null;
  nodeIds?: readonly string[];
  outdated: boolean;
  locate?: (id: string) => void;
  project: ProjectDocument;
  run: RunResponse | JobResponse | null;
  open: (name: string) => void;
  children: ReactNode;
}) {
  const [folded, setFolded] = useState<{ report: ValidationReport | null }>();
  const fold = folded !== undefined && (tab !== 'validation' || folded.report === report);
  const table = run && 'result' in run ? run.result?.outputs : undefined;
  const names = table ? Object.keys(table) : externalOutputs(project.graph).map((o) => o.binding);
  const tabs = [
    ['output', '指标输出'],
    ['validation', '校验信息'],
    ['monitor', '任务监控'],
  ] as const;
  return (
    <section className={'resultbox lab-console' + (fold ? ' folded' : '')}>
      <div className="spread resulthead">
        <div className="tabs">
          {tabs.map(([key, label]) => (
            <button
              key={key}
              className={tab === key ? 'on' : ''}
              onClick={() => {
                select(key);
                setFolded(undefined);
              }}
            >
              {label}
              {key === 'output' && <span className="num">{names.length}</span>}
              {key === 'validation' && report && !report.valid && (
                <span className="num error">{report.issues.length}</span>
              )}
            </button>
          ))}
        </div>
        <button
          className="row muted sm"
          onClick={() => setFolded(fold ? undefined : { report })}
          aria-label={fold ? '展开输出' : '收起输出'}
        >
          {tab !== 'monitor' && <span>{run ? statusName(run.status) : '尚未运行'}</span>}
          {fold ? <ChevronUp /> : <ChevronDown />}
        </button>
      </div>
      {!fold && (
        <div className="scroll dock-content">
          {tab === 'output' && (
            <div className="output-list">
              {names.map((name) => (
                <button
                  key={name}
                  className="open-output"
                  title={name}
                  disabled={!run}
                  onClick={() => open(name)}
                >
                  <span className="tile mint">
                    <ChartSpline size={18} />
                  </span>
                  <span className="stack fill">
                    <strong className="truncate">{outputName(name)}</strong>
                    <code className="muted truncate">{outputKey(name)}</code>
                  </span>
                  <span className="row mint sm">
                    {run ? '查看结果' : '待运行'}
                    {run && <ArrowUpRight size={14} />}
                  </span>
                </button>
              ))}
              {!names.length && <span className="muted">连接计算节点后，未连接的输出端口将显示在这里。</span>}
            </div>
          )}
          {tab === 'validation' && (
            <div className="pad">
              {outdated && <p className="muted">草稿已修改，请重新校验。</p>}
              {!report ? (
                <p className="muted">点击上方「校验」检查计算逻辑。</p>
              ) : report.valid ? (
                <p className="mint">校验通过</p>
              ) : (
                report.issues.map((issue, i) => {
                  const id = issueNode(issue, nodeIds);
                  return (
                    <p key={i} className="error">
                      <span>{issue.path} · {issue.message}</span>
                      {id && (
                        <button className="bare mint" disabled={outdated || !locate}
                          onClick={() => locate?.(id)}>定位 {id}</button>
                      )}
                    </p>
                  );
                })
              )}
            </div>
          )}
          {tab === 'monitor' && children}
        </div>
      )}
    </section>
  );
}
