import type { OutputPreview } from '../types';

interface OutputPreviewCardProps {
  name: string;
  output: OutputPreview;
  mode: 'Batch' | 'Stream';
}

const displayValue = (value: unknown): string =>
  value === undefined || value === null ? 'null'
    : typeof value === 'string' ? value : JSON.stringify(value);

export function OutputPreviewCard({ name, output, mode }: OutputPreviewCardProps) {
  return (
    <section className="output-card" aria-label={`${mode==='Batch'?'批处理':'流处理'}输出 ${name}`}>
      <header>
        <h3>{name}</h3>
        <span>{output.total_rows.toLocaleString()} 行{output.truncated ? ' · 预览已截断' : ''}{output.kind === 'table' && output.rows.length > 10 ? ' · 前 10 行' : ''}</span>
      </header>
      {output.kind === 'table' ? (
        <div className="table-wrap">
          <table aria-label={`${name} 行`}>
            <thead><tr>{output.schema.map((field) => <th key={field.name} scope="col">{field.name}<small>{field.type}</small></th>)}</tr></thead>
            <tbody>{output.rows.slice(0, 10).map((row, index) => (
              <tr key={index}>{output.schema.map((field) => <td key={field.name}>{displayValue(row[field.name])}</td>)}</tr>
            ))}</tbody>
          </table>
        </div>
      ) : <pre>{JSON.stringify(output.data, null, 2)}</pre>}
    </section>
  );
}
