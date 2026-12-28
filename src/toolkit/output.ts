/** How results are printed: short tables by default (few tokens for a model), JSON or JSON Lines for pipes. */

export type Format = 'table' | 'json' | 'jsonl';

const MAX_CELL = 48;

export function render(value: unknown, format: Format): string {
  if (format === 'json') return JSON.stringify(value, null, 2);
  if (format === 'jsonl') return (Array.isArray(value) ? value : [value]).map(item => JSON.stringify(item)).join('\n');
  if (Array.isArray(value)) return table(value);
  if (value && typeof value === 'object') return fields(value as Record<string, unknown>);
  return value === null || value === undefined ? '' : String(value);
}

function cell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
  const flat = text.replace(/\s+/g, ' ');
  return flat.length > MAX_CELL ? `${flat.slice(0, MAX_CELL - 1)}…` : flat;
}

function table(rows: unknown[]): string {
  if (!rows.length) return '(none)';
  if (rows.some(row => !row || typeof row !== 'object')) return rows.map(cell).join('\n');
  const columns = [...new Set(rows.flatMap(row => Object.keys(row as object)))];
  const cells = rows.map(row => columns.map(column => cell((row as Record<string, unknown>)[column])));
  const widths = columns.map((column, index) => Math.max(column.length, ...cells.map(line => line[index].length)));
  const line = (values: string[]) => values.map((value, index) => value.padEnd(widths[index])).join('  ').trimEnd();
  return [line(columns), ...cells.map(line)].join('\n');
}

function fields(object: Record<string, unknown>): string {
  const width = Math.max(...Object.keys(object).map(key => key.length));
  return Object.entries(object)
    .map(([key, value]) => `${`${key}:`.padEnd(width + 1)} ${value && typeof value === 'object' ? JSON.stringify(value) : value ?? ''}`)
    .join('\n');
}
