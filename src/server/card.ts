import type { Analysis } from './analyse';

/** What a script card shows: what the command will change and read, its inputs, and the script itself. */
export interface ScriptCard {
  title: string;
  changes: Array<{
    command: string;
    operation: string;
    description?: string;
    /** Flags written literally (long JSON shortened), for "refund order 1042, 12.50". */
    flags: Record<string, string>;
    repeated: boolean;
    source: string;
    /** A data file it applies (`--from`), when it already exists. */
    input?: { path: string; rows: number; preview: string[] };
  }>;
  reads: string[];
  /** The command, and the scripts it runs (path → text). */
  command: string;
  scripts: Record<string, string>;
}

const MAX_FLAG = 80;

export function scriptCard(analysis: Analysis, command: string, title = 'Run a command that changes things'): ScriptCard {
  const changes = analysis.invocations
    .filter(item => item.command.effect === 'change')
    .map(item => ({
      command: item.command.path.join(' '),
      operation: item.command.operation,
      ...(item.command.description ? { description: item.command.description.split('\n')[0] } : {}),
      flags: Object.fromEntries(Object.entries(item.flags).map(([name, value]) => [name, value.length > MAX_FLAG ? `${value.slice(0, MAX_FLAG - 1)}…` : value])),
      repeated: item.repeated,
      source: item.source,
    }));
  const reads = [...new Set(analysis.invocations.filter(item => item.command.effect === 'read').map(item => item.command.path.join(' ')))];
  return { title, changes, reads, command, scripts: analysis.scripts };
}

const VERB_ING: Record<string, string> = {
  list: 'Looking up', get: 'Looking up', search: 'Searching', create: 'Creating', update: 'Changing', delete: 'Deleting',
  remove: 'Removing', add: 'Adding', set: 'Setting', assign: 'Assigning', cancel: 'Cancelling', refund: 'Refunding',
  publish: 'Publishing', import: 'Importing', export: 'Exporting', upload: 'Uploading', download: 'Downloading',
  generate: 'Making', make: 'Making', edit: 'Editing', merge: 'Merging', deploy: 'Deploying', promote: 'Promoting',
};

/** A short label for the chat step, from what the command does: "Reading a recipe · Looking up products · Changing products". */
export function stepLabel(analysis: Analysis): string {
  const parts: string[] = [];
  if (analysis.skills.length) parts.push(`Reading a recipe: ${analysis.skills.join(', ')}`);
  for (const item of analysis.invocations) {
    const verb = item.command.path.length > 1 ? item.command.path[item.command.path.length - 1].split('-')[0] : '';
    const ing = VERB_ING[verb] ?? (item.command.effect === 'change' ? 'Changing' : 'Looking up');
    const noun = item.command.group.replace(/-/g, ' ');
    const part = `${ing} ${noun}`;
    if (!parts.includes(part)) parts.push(part);
  }
  return parts.slice(0, 4).join(' · ') || 'Working in the computer';
}
