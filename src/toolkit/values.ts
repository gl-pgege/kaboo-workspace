import { readFileSync } from 'node:fs';
import { EXIT, ToolkitError } from './config';

/**
 * A flag's text turned into the value its GraphQL type expects. Scalars are parsed by type; lists and input objects
 * take JSON, inline or from a file with `@path`. `--tags a --tags b` collects a list.
 */
export function parseValue(type: string, raw: string | string[], flag: string): unknown {
  const named = type.replace(/[[\]!]/g, '');
  const isList = type.replace(/!$/, '').startsWith('[');
  if (Array.isArray(raw)) {
    if (!isList) throw new ToolkitError(`--${flag} was given more than once`, EXIT.usage);
    return raw.flatMap(item => asArray(parseValue(type, item, flag)));
  }
  const text = raw.startsWith('@') ? readFileSync(raw.slice(1), 'utf8').trim() : raw;
  if (isList) {
    const trimmed = text.trim();
    if (trimmed.startsWith('[')) return json(trimmed, flag);
    return [scalar(named, trimmed, flag)];
  }
  return scalar(named, text, flag);
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [value];
}

function scalar(named: string, text: string, flag: string): unknown {
  switch (named) {
    case 'Int': {
      const value = Number(text);
      if (!Number.isInteger(value)) throw new ToolkitError(`--${flag} needs a whole number, not "${text}"`, EXIT.usage);
      return value;
    }
    case 'Float': {
      const value = Number(text);
      if (Number.isNaN(value)) throw new ToolkitError(`--${flag} needs a number, not "${text}"`, EXIT.usage);
      return value;
    }
    case 'Boolean':
      if (text === 'true' || text === '') return true;
      if (text === 'false') return false;
      throw new ToolkitError(`--${flag} is true or false, not "${text}"`, EXIT.usage);
    case 'String':
    case 'ID':
    case 'Upload':
      return text;
    default:
      // Input objects, JSON and custom scalars take JSON; an enum or custom string scalar can be given bare.
      return /^[[{"]|^-?\d|^(true|false|null)$/.test(text.trim()) ? json(text, flag) : text;
  }
}

function json(text: string, flag: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new ToolkitError(`--${flag} needs JSON (or @file.json): ${text.slice(0, 80)}`, EXIT.usage);
  }
}

/** Reads `--from` input: JSON Lines, a JSON array, or CSV with a header row. */
export function readRecords(path: string): unknown[] {
  const text = (path === '-' ? readFileSync(0, 'utf8') : readFileSync(path, 'utf8')).trim();
  if (!text) return [];
  if (text.startsWith('[')) return JSON.parse(text) as unknown[];
  if (path.endsWith('.csv')) return csv(text);
  return text.split('\n').filter(line => line.trim()).map((line, index) => {
    try {
      return JSON.parse(line) as unknown;
    } catch {
      throw new ToolkitError(`${path} line ${index + 1} isn't JSON`, EXIT.usage);
    }
  });
}

/**
 * CSV cells are text; a cell that reads as a number or true/false is sent as one, so `price` 700 arrives as 700.
 * Numbers with leading zeros (postcodes, codes) stay text, and empty cells are left out.
 */
function csv(text: string): Array<Record<string, unknown>> {
  const rows = text.split(/\r?\n/).map(splitCsvLine);
  const [header, ...body] = rows;
  return body.map(cells => Object.fromEntries(header.map((name, index) => [name, cell(cells[index] ?? '')]).filter(([, value]) => value !== undefined)));
}

function cell(text: string): unknown {
  if (text === '') return undefined;
  if (text === 'true' || text === 'false') return text === 'true';
  if (/^-?(0|[1-9]\d*)(\.\d+)?$/.test(text)) return Number(text);
  return text;
}

function splitCsvLine(line: string): string[] {
  const cells: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (quoted) {
      if (char === '"' && line[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (char === '"') quoted = false;
      else cell += char;
    } else if (char === '"') quoted = true;
    else if (char === ',') {
      cells.push(cell);
      cell = '';
    } else cell += char;
  }
  cells.push(cell);
  return cells;
}
