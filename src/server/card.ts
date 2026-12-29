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

/** How a product words its chat steps; every part is optional. */
export interface StepLabels {
  /** A skill's title by its name (from its SKILL.md), for recipe reads; the name when it has none. */
  skillTitle?: (name: string) => string | undefined;
  /** How a recipe read reads; default `Reading a recipe: <title>`. */
  skill?: (title: string) => string;
  /** Labels for programs over the defaults (`git push`: `Saving the design`); an empty label leaves a program out. */
  programs?: Record<string, string>;
  /** When nothing says what the command does. */
  idle?: string;
}

/** What common programs do, in plain words; an empty label says nothing (plumbing such as `jq` or `echo`). */
const PROGRAM_LABELS: Record<string, string> = {
  'git clone': 'Getting the files', 'git fetch': 'Getting the latest files', 'git pull': 'Getting the latest files',
  'git checkout': 'Switching versions', 'git switch': 'Switching versions', 'git add': 'Saving changes', 'git commit': 'Saving changes',
  'git push': 'Sharing changes', 'git status': 'Reviewing changes', 'git diff': 'Reviewing changes', 'git log': 'Reviewing changes',
  'npm ci': 'Installing packages', 'npm install': 'Installing packages', 'npm run build': 'Building', 'npm run typecheck': 'Checking for mistakes',
  'npm run lint': 'Checking for mistakes', 'npm test': 'Testing', 'npm run test': 'Testing', view: 'Looking at pictures', curl: 'Reading a web page',
  wget: 'Reading a web page', sed: 'Editing files', cp: 'Copying files', mv: 'Moving files', rm: 'Removing files',
  python: 'Running a script', python3: 'Running a script', node: 'Running a script',
  cat: 'Reading files', head: 'Reading files', tail: 'Reading files', less: 'Reading files', rg: 'Searching files', grep: 'Searching files',
  find: 'Searching files', ls: 'Looking at files', jq: '', echo: '', printf: '', mkdir: '', cd: '', true: '', test: '', sleep: '',
  wc: '', sort: '', uniq: '', tr: '', cut: '', tee: '', xargs: '', date: '',
};
/** Labels too general to show when anything more specific says what happened. */
const GENERAL = new Set(['Reading files', 'Searching files', 'Looking at files']);

const nounList = (nouns: string[]) => (nouns.length < 2 ? nouns.join('') : `${nouns.slice(0, -1).join(', ')} and ${nouns[nouns.length - 1]}`);

/**
 * A short label for the chat step, in the person's words: "Reading a recipe: Build a storefront · Looking up
 * collections and products · Installing packages". Calls with the same verb share it; the tool's own name and raw
 * file paths never show.
 */
export function stepLabel(analysis: Analysis, labels: StepLabels = {}): string {
  const parts: string[] = [];
  const add = (part: string) => {
    if (part && !parts.includes(part)) parts.push(part);
  };
  for (const name of analysis.skills) add((labels.skill ?? (title => `Reading a recipe: ${title}`))(labels.skillTitle?.(name) ?? name.replace(/-/g, ' ')));
  // Calls grouped by what they do, in order: "Looking up collections and products".
  const byVerb = new Map<string, string[]>();
  for (const item of analysis.invocations) {
    let ing: string;
    let noun: string;
    if (item.command.group === 'api') {
      ing = item.command.effect === 'change' ? 'Making changes' : 'Looking up information';
      noun = '';
    } else {
      const verb = item.command.path.length > 1 ? item.command.path[item.command.path.length - 1].split('-')[0] : '';
      ing = VERB_ING[verb] ?? (item.command.effect === 'change' ? 'Changing' : 'Looking up');
      noun = item.command.group.replace(/-/g, ' ');
    }
    const nouns = byVerb.get(ing) ?? [];
    if (noun && !nouns.includes(noun)) nouns.push(noun);
    byVerb.set(ing, nouns);
  }
  for (const [ing, nouns] of byVerb) add(nouns.length ? `${ing} ${nounList(nouns)}` : ing);
  const programLabels = (analysis.programs ?? []).map(program => labels.programs?.[program] ?? PROGRAM_LABELS[program] ?? PROGRAM_LABELS[program.split(' ')[0]] ?? '');
  for (const label of programLabels) if (label && !GENERAL.has(label)) add(label);
  if (!parts.length) for (const label of programLabels) if (label) add(label);
  return parts.slice(0, 3).join(' · ') || labels.idle || 'Working on it';
}
