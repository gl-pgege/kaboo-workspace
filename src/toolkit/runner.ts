import { readFileSync } from 'node:fs';
import type { Manifest, ManifestArgument, ManifestCommand } from '../manifest/types';
import { EXIT, ToolkitError, type ToolkitConfig } from './config';
import { download, savePath, size } from './files';
import { documentFor, send } from './graphql';
import { commandHelp, groupHelp, overview, search } from './help';
import { render, type Format } from './output';
import { parseValue, readRecords } from './values';

/** Flags every command understands, besides its own arguments. */
const OWN = new Set(['json', 'jsonl', 'all', 'limit', 'fields', 'out', 'from', 'q', 'quiet', 'help', 'vars', 'f']);
const BOOLEAN = new Set(['json', 'jsonl', 'all', 'q', 'quiet', 'help']);
/** The toolkit's short flags, which never read as another flag's value. */
const SHORT = new Set(['-q', '-f']);
const PAGE = 100;

interface Parsed {
  words: string[];
  flags: Map<string, string[]>;
}

export function parse(argv: string[]): Parsed {
  const words: string[] = [];
  const flags = new Map<string, string[]>();
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '-q') {
      flags.set('q', ['true']);
      continue;
    }
    if (token === '-f') {
      flags.set('f', [argv[++i] ?? '']);
      continue;
    }
    if (!token.startsWith('--')) {
      words.push(token);
      continue;
    }
    const eq = token.indexOf('=');
    const name = token.slice(2, eq === -1 ? undefined : eq);
    let value: string;
    if (eq !== -1) value = token.slice(eq + 1);
    // A flag followed by another flag (`--full-page -q`) has no value of its own: it's true, as a bare flag at the end is.
    else if (BOOLEAN.has(name) || argv[i + 1] === undefined || argv[i + 1].startsWith('--') || SHORT.has(argv[i + 1])) value = 'true';
    else value = argv[++i];
    flags.set(name, [...(flags.get(name) ?? []), value]);
  }
  return { words, flags };
}

function one(flags: Map<string, string[]>, name: string): string | undefined {
  return flags.get(name)?.at(-1);
}

/** Runs the product's tool. Returns the exit code; prints results to stdout and problems to stderr. */
export async function run(manifest: Manifest, config: ToolkitConfig, argv: string[], out: (text: string) => void = text => process.stdout.write(`${text}\n`)): Promise<number> {
  const { words, flags } = parse(argv);
  const help = flags.has('help');
  if (!words.length || words[0] === 'help') {
    out(overview(manifest));
    return EXIT.ok;
  }
  if (words[0] === 'version') {
    out(process.env.KABOO_WORKSPACE_VERSION ?? 'dev');
    return EXIT.ok;
  }
  if (words[0] === 'search') {
    out(search(manifest, words.slice(1)));
    return EXIT.ok;
  }
  if (words[0] === 'api') {
    if (manifest.rawApi === false) {
      throw new ToolkitError(`${manifest.tool} runs commands, not raw GraphQL. Use the command for this: \`${manifest.tool} search <words>\` finds it, and \`${manifest.tool} <group> <verb> --help\` shows its flags.`, EXIT.usage);
    }
    return api(config, words.slice(1), flags, out);
  }

  const command = find(manifest, words);
  if (!command) {
    if (manifest.commands.some(item => item.group === words[0]) && words.length === 1) {
      out(groupHelp(manifest, words[0]));
      return EXIT.ok;
    }
    throw new ToolkitError(`No command "${words.join(' ')}". Try: ${manifest.tool} search ${words.join(' ')}`, EXIT.usage);
  }
  if (help) {
    out(commandHelp(manifest, command));
    return EXIT.ok;
  }
  const extra = words.slice(command.path.length);
  if (extra.length) throw new ToolkitError(`Unexpected "${extra.join(' ')}" after "${command.path.join(' ')}". Flags start with --.`, EXIT.usage);

  const values = argumentValues(command, flags);
  const uploads = command.args.filter(arg => (arg.upload || arg.type.replace(/[[\]!]/g, '') === 'Upload') && values[arg.name] !== undefined).map(arg => arg.name);
  const fieldsFlag = one(flags, 'fields');
  const selection = fieldsFlag ? chosenFields(command, fieldsFlag) : command.selection;
  const format: Format = flags.has('jsonl') ? 'jsonl' : flags.has('json') ? 'json' : 'table';
  const quiet = flags.has('q') || flags.has('quiet');

  let result: unknown;
  if (flags.has('all') && command.paginated) {
    result = await allPages(config, command, values, selection, Number(one(flags, 'limit') ?? Infinity));
  } else {
    const response = await send(config, documentFor(command, Object.keys(values), selection), values, uploads);
    result = response.data?.[command.operation];
  }

  const failure = errorResult(command, result);
  if (failure) {
    process.stderr.write(`${failure}\n`);
    return EXIT.failed;
  }
  if (command.download) return saveDownloads(config, command, result, values, one(flags, 'out'), quiet, out);

  const shown = command.paginated && result && typeof result === 'object' && !Array.isArray(result) && format !== 'json' ? (result as Record<string, unknown>)[command.paginated.items] : result;
  if (quiet) {
    const items = Array.isArray(shown) ? shown : [shown];
    out(items.map(item => (item && typeof item === 'object' && 'id' in item ? String((item as { id: unknown }).id) : render(item, 'jsonl'))).join('\n'));
    return EXIT.ok;
  }
  out(render(shown, format));
  if (format === 'table' && command.paginated && result && typeof result === 'object') {
    const total = (result as Record<string, unknown>)[command.paginated.total];
    const count = Array.isArray(shown) ? shown.length : 0;
    if (typeof total === 'number' && total > count) out(`(${count} of ${total}; --all for every page)`);
  }
  return EXIT.ok;
}

/** `--fields "id name"` on a paged list means the items' fields: they go inside `items { … }`, with the total. */
/** Bare object fields in --fields ("product") get their own fields; nested selections are left as written. */
function expandObjects(command: ManifestCommand, fields: string): string {
  const objects = command.objects ?? {};
  const tokens = fields.match(/\{|\}|[^\s{}]+/g) ?? [];
  const out: string[] = [];
  let depth = 0;
  tokens.forEach((token, index) => {
    if (token === '{') depth++;
    if (token === '}') depth--;
    out.push(token);
    if (depth === 0 && objects[token] && tokens[index + 1] !== '{') out.push(objects[token]);
  });
  return out.join(' ');
}

function chosenFields(command: ManifestCommand, flag: string): string {
  const fields = expandObjects(command, flag.replace(/,/g, ' ').trim());
  if (command.members) {
    // A union result: the chosen fields on the members that have them, and errors always in full.
    return `__typename ${command.members
      .map(member => (member.error ? `... on ${member.type} { ${member.fields.join(' ')} }` : `... on ${member.type} { ${fields} }`))
      .join(' ')}`;
  }
  if (!command.paginated || new RegExp(`\\b${command.paginated.items}\\b`).test(fields)) return fields;
  return `${command.paginated.items} { ${fields} } ${command.paginated.total}`;
}

/** The longest command whose words start the arguments. */
function find(manifest: Manifest, words: string[]): ManifestCommand | undefined {
  return manifest.commands
    .filter(command => command.path.every((word, index) => words[index] === word))
    .sort((a, b) => b.path.length - a.path.length)[0];
}

/** An errors-as-data result (a union member with errorCode and message): what to print, or null. */
function errorResult(command: ManifestCommand, result: unknown): string | null {
  if (!command.members || !result || typeof result !== 'object' || Array.isArray(result)) return null;
  const typed = result as Record<string, unknown>;
  const member = command.members.find(item => item.type === typed.__typename);
  if (!member?.error) return null;
  return `${String(typed.errorCode ?? member.type)}: ${String(typed.message ?? '')}`;
}

/** Shortcuts folded into a list's `options` input (Vendure's lists): --take 20 --skip 40 --sort name:asc --filter '{…}'. */
const LIST_SHORTCUTS = new Set(['take', 'skip', 'sort', 'filter']);

function listOptions(command: ManifestCommand, flags: Map<string, string[]>): Record<string, unknown> | undefined {
  const options = command.args.find(arg => arg.name === 'options');
  if (!options || command.args.some(arg => LIST_SHORTCUTS.has(arg.name))) return undefined;
  const out: Record<string, unknown> = {};
  for (const name of ['take', 'skip']) {
    const raw = one(flags, name);
    if (raw === undefined) continue;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < 0) throw new ToolkitError(`--${name} needs a whole number, not "${raw}"`, EXIT.usage);
    out[name] = value;
  }
  const sorts = flags.get('sort');
  if (sorts) {
    out.sort = Object.fromEntries(
      sorts.flatMap(item => item.split(',')).map(item => {
        const [field, direction = 'asc'] = item.split(':');
        if (!field || !/^(asc|desc)$/i.test(direction)) throw new ToolkitError(`--sort takes field:asc or field:desc, not "${item}"`, EXIT.usage);
        return [field, direction.toUpperCase()];
      }),
    );
  }
  const filter = one(flags, 'filter');
  if (filter !== undefined) out.filter = parseValue('JSON', filter, 'filter');
  return Object.keys(out).length ? out : undefined;
}

function argumentValues(command: ManifestCommand, flags: Map<string, string[]>): Record<string, unknown> {
  const byFlag = new Map<string, ManifestArgument>();
  for (const arg of command.args) {
    byFlag.set(arg.flag, arg);
    byFlag.set(arg.name, arg);
  }
  const shortcuts = command.args.some(arg => arg.name === 'options') && !command.args.some(arg => LIST_SHORTCUTS.has(arg.name));
  for (const name of flags.keys()) {
    if (!OWN.has(name) && !byFlag.has(name) && !(shortcuts && LIST_SHORTCUTS.has(name))) {
      const known = [...command.args.map(arg => `--${arg.flag}`), ...(shortcuts ? ['--take', '--skip', '--sort', '--filter'] : [])];
      throw new ToolkitError(`Unknown flag --${name}. Flags: ${known.join(' ') || '(none)'}`, EXIT.usage);
    }
  }
  const values: Record<string, unknown> = {};
  for (const arg of command.args) {
    const raw = flags.get(arg.flag) ?? flags.get(arg.name);
    if (raw) values[arg.name] = parseValue(arg.type, raw.length === 1 ? raw[0] : raw, arg.flag);
  }
  const fromShortcuts = listOptions(command, flags);
  if (fromShortcuts) values.options = { ...((values.options as object) ?? {}), ...fromShortcuts };
  const from = one(flags, 'from');
  if (from) {
    const lists = command.args.filter(arg => arg.type.replace(/!$/, '').startsWith('['));
    const target = lists.find(arg => arg.required) ?? lists[0];
    if (!target) throw new ToolkitError(`${command.path.join(' ')} takes no list, so --from can't fill it. Look for a "-many" command.`, EXIT.usage);
    values[target.name] = readRecords(from);
  }
  const missing = command.args.filter(arg => arg.required && values[arg.name] === undefined);
  if (missing.length) throw new ToolkitError(`Missing ${missing.map(arg => `--${arg.flag} <${arg.type.replace(/!/g, '')}>`).join(' ')}`, EXIT.usage);
  return values;
}

/** Every page of a list: by top-level take and skip, or by an `options` input that has them (Vendure's lists). */
async function allPages(config: ToolkitConfig, command: ManifestCommand, values: Record<string, unknown>, selection: string, limit: number): Promise<unknown> {
  const page = command.paginated!;
  const topLevel = command.args.some(arg => arg.name === 'take') && command.args.some(arg => arg.name === 'skip');
  const options = command.args.find(arg => arg.name === 'options');
  if (!topLevel && !options) throw new ToolkitError(`${command.path.join(' ')} has no take/skip, so --all can't page it`, EXIT.usage);
  const items: unknown[] = [];
  let total = Infinity;
  for (let skip = 0; skip < total && items.length < limit; skip += PAGE) {
    const take = Math.min(PAGE, limit - items.length);
    const pageValues = topLevel ? { ...values, take, skip } : { ...values, options: { ...((values.options as object) ?? {}), take, skip } };
    const response = await send(config, documentFor(command, Object.keys(pageValues), selection), pageValues);
    const result = (response.data?.[command.operation] ?? {}) as Record<string, unknown>;
    const batch = (result[page.items] as unknown[]) ?? [];
    total = typeof result[page.total] === 'number' ? (result[page.total] as number) : skip + batch.length;
    items.push(...batch);
    if (!batch.length) break;
  }
  return { [page.items]: items, [page.total]: Number.isFinite(total) ? total : items.length };
}

async function saveDownloads(config: ToolkitConfig, command: ManifestCommand, result: unknown, values: Record<string, unknown>, outFlag: string | undefined, quiet: boolean, out: (text: string) => void): Promise<number> {
  // A nested address (`screenshots.url`): the files are in a list on the result, and the rest of the result (a page's
  // outline, say) is shown too.
  const [listKey, nestedField] = command.download!.includes('.') ? command.download!.split('.', 2) : [null, command.download!];
  if (listKey && result && typeof result === 'object' && !Array.isArray(result)) {
    const { [listKey]: nested, ...rest } = result as Record<string, unknown>;
    if (!quiet) out(render(rest, 'table'));
    const files = Array.isArray(nested) ? nested : [];
    if (!files.length) return EXIT.ok;
    return saveDownloads(config, { ...command, download: nestedField }, files, values, outFlag, quiet, out);
  }
  const items = (Array.isArray(result) ? result : [result]).filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'));
  const field = nestedField;
  let saved = 0;
  for (const item of items) {
    const url = item[field];
    if (typeof url !== 'string' || !url) continue;
    const ownFile = item.id !== undefined && typeof item.name === 'string';
    const target = (extension: string) => {
      if (!outFlag) return savePath(config, command, item, values, extension);
      if (outFlag.endsWith('/') || items.length > 1) return `${outFlag.replace(/\/?$/, '/')}${savePath(config, command, item, values, extension).split('/').pop()}`;
      return outFlag;
    };
    const file = await download(config, url, target, ownFile && !outFlag);
    saved++;
    const details = Object.entries(item)
      .filter(([key, value]) => key !== field && key !== 'id' && key !== 'name' && (typeof value === 'string' || typeof value === 'number'))
      .map(([key, value]) => `${key} ${value}`)
      .join(', ');
    out(quiet ? file.path : `saved ${file.path}  (${[size(file.bytes), details].filter(Boolean).join(', ')})`);
  }
  if (!saved) throw new ToolkitError(`${command.path.join(' ')} returned no file to save`);
  return EXIT.ok;
}

/** `api query|mutation`: any GraphQL operation, for what no command covers. */
async function api(config: ToolkitConfig, words: string[], flags: Map<string, string[]>, out: (text: string) => void): Promise<number> {
  const [kind, inline] = words;
  if (kind !== 'query' && kind !== 'mutation') throw new ToolkitError('Usage: api query|mutation "<document>" | -f file.graphql [--vars JSON|@file.json]', EXIT.usage);
  const file = one(flags, 'f');
  let document = file ? readFileSync(file, 'utf8') : inline;
  if (!document) throw new ToolkitError('Give the document inline or with -f file.graphql', EXIT.usage);
  if (!/^\s*(query|mutation)\b/.test(document)) document = `${kind} ${document}`;
  const actual = /^\s*(query|mutation)\b/.exec(document)?.[1];
  if (actual !== kind) throw new ToolkitError(`The document is a ${actual}; use api ${actual}`, EXIT.usage);
  const varsText = one(flags, 'vars');
  const variables = varsText ? (JSON.parse(varsText.startsWith('@') ? readFileSync(varsText.slice(1), 'utf8') : varsText) as Record<string, unknown>) : {};
  const response = await send(config, document, variables);
  out(JSON.stringify(response.data, null, 2));
  return EXIT.ok;
}
