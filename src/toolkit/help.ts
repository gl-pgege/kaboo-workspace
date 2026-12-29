import type { Manifest, ManifestCommand } from '../manifest/types';

/** Help text, all from the manifest: improving help means improving the schema's descriptions or the overlay. */

export function overview(manifest: Manifest): string {
  const groups = new Map<string, number>();
  for (const command of manifest.commands) groups.set(command.group, (groups.get(command.group) ?? 0) + 1);
  const list = [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([group, count]) => `  ${group} (${count})`);
  return [
    `${manifest.tool}: ${manifest.commands.length} commands in ${groups.size} groups.`,
    '',
    `  ${manifest.tool} search <words>          find a command`,
    `  ${manifest.tool} <group>                 the commands in a group`,
    `  ${manifest.tool} <group> <verb> --help   one command's flags and examples`,
    ...(manifest.rawApi === false ? [] : [`  ${manifest.tool} api query|mutation      any GraphQL operation (-f file, --vars JSON)`]),
    '',
    'Output: tables by default; --json or --jsonl for pipes; --fields "a b" to choose; --all for every page; -q for paths only.',
    '',
    'Groups:',
    ...list,
  ].join('\n');
}

export function groupHelp(manifest: Manifest, group: string): string {
  const commands = manifest.commands.filter(command => command.group === group);
  const width = Math.max(...commands.map(command => command.path.join(' ').length));
  return [
    `${manifest.tool} ${group}:`,
    ...commands.map(command => `  ${marker(command)} ${command.path.join(' ').padEnd(width)}  ${firstLine(command.description)}`),
    '',
    '✎ changes something; the others only read.',
  ].join('\n');
}

export function commandHelp(manifest: Manifest, command: ManifestCommand): string {
  const lines = [`${manifest.tool} ${command.path.join(' ')}`, '', command.description ?? '(no description)', '', command.effect === 'change' ? 'Changes something.' : 'Only reads.'];
  if (command.args.length) {
    lines.push('', 'Flags:');
    for (const arg of command.args) {
      const notes = [arg.type, arg.required ? 'required' : arg.defaultValue !== undefined ? `default ${arg.defaultValue}` : 'optional', arg.upload ? 'a local file to upload' : ''].filter(Boolean).join(', ');
      lines.push(`  --${arg.flag}  (${notes})${arg.description ? `  ${arg.description}` : ''}`);
    }
  }
  const list = command.args.find(arg => arg.type.replace(/!$/, '').startsWith('['));
  lines.push('', 'Also:', `  --fields "a b c"  choose what to show (default: ${command.selection || 'nothing to choose'})`, '  --json / --jsonl  for pipes');
  if (command.paginated) lines.push('  --all [--limit N]  every page');
  if (command.args.some(arg => arg.name === 'options') && !command.args.some(arg => ['take', 'skip', 'sort', 'filter'].includes(arg.name))) {
    lines.push('  --take N --skip N --sort field:asc|desc --filter \'{"name":{"contains":"tote"}}\'  shortcuts for --options');
  }
  if (list) lines.push(`  --from <file>  fill --${list.flag} from JSON Lines, a JSON array or CSV, in one call`);
  if (command.download) lines.push('  saves the file it returns and prints its path (-q: only the path; --out <path> to choose)');
  lines.push('', 'Examples:', ...command.examples.map(example => `  ${example}`));
  return lines.join('\n');
}

export function search(manifest: Manifest, words: string[]): string {
  const terms = words.map(word => word.toLowerCase());
  const scored = manifest.commands
    .map(command => {
      const name = command.path.join(' ').toLowerCase();
      const text = `${name} ${command.operation.toLowerCase()} ${(command.description ?? '').toLowerCase()}`;
      const score = terms.reduce((total, term) => total + (name.includes(term) ? 3 : 0) + (text.includes(term) ? 1 : 0), 0);
      return { command, score, all: terms.every(term => text.includes(term)) };
    })
    .filter(entry => entry.score > 0)
    .sort((a, b) => Number(b.all) - Number(a.all) || b.score - a.score)
    .slice(0, 15);
  if (!scored.length) return `No commands match "${words.join(' ')}". Try fewer words, or ${manifest.tool} api with any GraphQL operation.`;
  return scored.map(({ command }) => `  ${marker(command)} ${manifest.tool} ${command.path.join(' ')}  ${firstLine(command.description)}`).join('\n');
}

function marker(command: ManifestCommand): string {
  return command.effect === 'change' ? '✎' : ' ';
}

function firstLine(text?: string): string {
  return (text ?? '').split('\n')[0].slice(0, 100);
}
