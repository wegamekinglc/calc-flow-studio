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
    <section className="output-card" aria-label={`${mode} output ${name}`}>
      <header>
        <h3>{name}</h3>
        <span>{output.total_rows.toLocaleString()} rows{output.truncated ? ' · preview truncated' : ''}</span>
      </header>
      {output.kind === 'table' ? (
        <div className="table-wrap">
          <table aria-label={`${name} rows`}>
            <thead><tr>{output.schema.map((field) => <th key={field.name} scope="col">{field.name}<small>{field.type}</small></th>)}</tr></thead>
            <tbody>{output.rows.map((row, index) => (
              <tr key={index}>{output.schema.map((field) => <td key={field.name}>{displayValue(row[field.name])}</td>)}</tr>
            ))}</tbody>
          </table>
        </div>
      ) : <pre>{JSON.stringify(output.data, null, 2)}</pre>}
    </section>
  );
}
