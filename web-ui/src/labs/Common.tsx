import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  BookOpen,
  ChartSpline,
  Database,
  Download,
  FileText,
  GitFork,
  Radio,
  Search,
  Table2,
  Workflow,
  X,
  Hash,
  Clock3,
  Type,
  ChevronDown,
  ChevronRight,
  Copy,
  Check,
} from 'lucide-react';
import { display, type Lab, type Row } from './model';

export const icons = { table: Table2, stream: Radio, file: FileText };
export const nav = [
  { key: 'data', Icon: Database, title: '数据' },
  { key: 'metric', Icon: Workflow, title: '计算' },
  { key: 'results', Icon: ChartSpline, title: '输出' },
] as const;

export function Modal({
  title,
  children,
  onClose,
  minimized = false,
  className = '',
  actions,
}: {
  minimized?: boolean;
  title: string;
  children: ReactNode;
  onClose: () => void;
  className?: string;
  actions?: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    if (minimized) return;
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.open = true;
    return () => {
      if (typeof dialog.close === 'function') dialog.close();
      else dialog.open = false;
    };
  }, [minimized]);
  return (
    <dialog
      className={'studio-modal ' + className}
      aria-label={title}
      ref={ref}
      onCancel={(e) => {
        if (e.target !== e.currentTarget) return;
        e.preventDefault();
        onClose();
      }}
    >
      <header className="spread">
        <h2>{title}</h2>
        <button className="icon" aria-label="关闭" onClick={onClose}>
          <X />
        </button>
      </header>
      <div className="modalbody scroll">{children}</div>
      {actions && <footer className="actions">{actions}</footer>}
    </dialog>
  );
}
export function StudioNav({ lab, onSelect }: { lab: Lab; onSelect: (lab: Lab) => void }) {
  const [guide, open] = useState(false);
  useEffect(() => {
    const current = nav.find((item) => item.key === lab);
    if (current) document.title = current.title + ' · Calc Flow Studio';
  }, [lab]);
  return (
    <header className="lab-nav">
      <div className="brand">
        <div className="brand-mark">
          <span />
          <span />
          <span />
        </div>
        <div>
          Calc Flow <span className="studio">Studio</span>
        </div>
      </div>
      <span className="rule" />
      <nav aria-label="主导航">
        {nav.map(({ key, Icon, title }) => (
          <button
            key={key}
            className={lab === key ? 'on' : ''}
            aria-current={lab === key ? 'page' : undefined}
            onClick={() => onSelect(key)}
          >
            <Icon size={17} />
            {title}
          </button>
        ))}
      </nav>
      <div className="tools flex">
        <span className="row">
          <i className="dot" />
          本地工作区
        </span>
        <span className="rule" />
        <button className="bare" onClick={() => open(true)} aria-label="使用指南">
          <BookOpen />
          <span>使用指南</span>
        </button>
      </div>
      {guide && (
        <Modal title="使用指南" onClose={() => open(false)}>
          <div className="guide stack">
            <p>
              <strong>从样例开始</strong>
              在「数据」的「内置样例」中选择「分时行情」，点击「新建指标」并运行批处理，即可在「输出」中查看价格、成交量和成交额。选择「合约行情回放」还可打开策略市值示例，体验流处理。
            </p>
            <p>
              <strong>接入数据</strong>
              在「数据」中选择「接入数据源」，录入表数据、上传文件或配置文件流。确认字段结构后发布版本，再新建指标或绑定当前指标。
            </p>
            <p>
              <strong>定义指标</strong>
              在「计算」中点击左上角的指标名称，可以新建、导入或加载「策略市值」示例。选择计算节点编辑表达式或
              SQL，也可切换至 Python。运行配置中可以调整项目输入和输出。
            </p>
            <p>
              <strong>查看结果</strong>
              运行后从「指标输出」进入「输出」。选择输出和运行批次，在时序图上点击数据点，再查看明细或追溯血缘。
            </p>
            <p>
              <strong>存储范围</strong>项目和数据源保存在本地。服务重启会清空运行记录，重要结果可导出
              CSV。流式预览取自文件输出最近 16 个已提交批次。
            </p>
          </div>
        </Modal>
      )}
    </header>
  );
}
export function Group({ title, count, children }: { title: string; count: number; children: ReactNode }) {
  const [open, toggle] = useState(true);
  return (
    <section className="group">
      <button className="grouphead" aria-expanded={open} onClick={() => toggle(!open)}>
        {open ? <ChevronDown /> : <ChevronRight />}
        {title}
        <span className="num">{count}</span>
      </button>
      {open && children}
    </section>
  );
}
export function FieldType({ type, compact }: { type: string; compact?: boolean }) {
  const time = /time|date/i.test(type),
    text = /string|utf/i.test(type);
  const Icon = time ? Clock3 : text ? Type : Hash;
  return (
    <span title={type} className={'ftype ' + (time ? 'gold' : text ? 'blue' : 'mint')}>
      <Icon size={15} />
      {!compact && type}
    </span>
  );
}
export function CopyKey({ value }: { value: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      className="icon"
      title="复制标识"
      aria-label="复制标识"
      onClick={() =>
        void navigator.clipboard
          .writeText(value)
          .then(() => {
            setDone(true);
            setTimeout(() => setDone(false), 1600);
          })
          .catch(() => setDone(false))
      }
    >
      {done ? <Check /> : <Copy />}
    </button>
  );
}
export function SearchBox({
  value,
  set,
  placeholder,
  shortcut = false,
}: {
  value: string;
  set: (v: string) => void;
  placeholder: string;
  shortcut?: boolean;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!shortcut) return;
    const focus = (e: KeyboardEvent) => {
      if (
        e.key === '/' &&
        !(e.target as Element).closest('input,textarea,select,[contenteditable],dialog') &&
        ref.current?.offsetWidth
      ) {
        e.preventDefault();
        ref.current.focus();
      }
    };
    window.addEventListener('keydown', focus);
    return () => window.removeEventListener('keydown', focus);
  }, [shortcut]);
  return (
    <label className="search">
      <Search />
      <input
        ref={ref}
        type="search"
        aria-label={placeholder}
        placeholder={placeholder}
        value={value}
        onChange={(e) => set(e.target.value)}
      />
      {shortcut && <kbd>/</kbd>}
    </label>
  );
}

interface Column {
  name: string;
  type: string;
}

export function exportRows(name: string, columns: readonly Column[], rows: readonly Row[]) {
  const cell = (value: unknown, type = '') => {
    let raw = value == null ? '' : display(value);
    // The preview encodes large integers as decimal strings to preserve precision.
    const negativeInteger = /^int(?:8|16|32|64)$/.test(type) && /^-[1-9]\d*$/.test(raw);
    if (typeof value === 'string' && /^\s*[=+@-]/.test(raw) && !negativeInteger) raw = "'" + raw;
    return '"' + raw.replaceAll('"', '""') + '"';
  };
  const content = [
    columns.map((column) => cell(column.name)).join(','),
    ...rows.map((row) => columns.map((column) => cell(row[column.name], column.type)).join(',')),
  ].join('\r\n');
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob(['\ufeff' + content], { type: 'text/csv;charset=utf-8' }));
  link.download = name + '.csv';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

export function Rows({
  rows,
  columns,
  name,
  selected,
  onPin,
  onTrace,
}: {
  rows: Row[];
  columns: Column[];
  name: string;
  selected?: Row;
  onPin?: (row: Row) => void;
  onTrace?: (row: Row) => void;
}) {
  const [query, setQuery] = useState('');
  const [only, setOnly] = useState(!!selected);
  const names = columns.map((c) => c.name);
  const shown = (only && selected ? [selected] : rows).filter(
    (r) => !query || names.some((n) => display(r[n]).toLowerCase().includes(query.toLowerCase())),
  );
  return (
    <>
      <div className="lab-bar flex">
        <SearchBox value={query} set={setQuery} placeholder="筛选当前数据" />
        {selected && <button onClick={() => setOnly(!only)}>{only ? '显示全部' : '仅看选中记录'}</button>}
        <span className="lab-grow">{shown.length.toLocaleString()} 行</span>
        <button className="btn small" disabled={!shown.length} onClick={() => exportRows(name, columns, shown)}>
          <Download />
          导出 CSV
        </button>
      </div>
      <div className="lab-scroll card scroll">
        <table aria-label={name + ' 数据'}>
          <thead>
            <tr>
              <th>#</th>
              {columns.map((c) => (
                <th key={c.name}>
                  {c.name}
                  <small>{c.type}</small>
                </th>
              ))}
              {onTrace && <th>追踪</th>}
            </tr>
          </thead>
          <tbody>
            {shown.map((row, i) => (
              <tr key={i} className={selected === row ? 'picked' : ''} onClick={() => onPin?.(row)}>
                <td>{i + 1}</td>
                {names.map((n) => (
                  <td key={n} title={display(row[n])}>
                    {display(row[n])}
                  </td>
                ))}
                {onTrace && (
                  <td>
                    <button className="lab-link bare mint" onClick={() => onTrace(row)}>
                      <GitFork />
                      血缘
                    </button>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
        {!shown.length && <p className="lab-empty">暂无符合条件的记录</p>}
      </div>
    </>
  );
}
