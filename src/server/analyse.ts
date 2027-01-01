import { posix } from 'node:path';
import type { Manifest, ManifestCommand } from '../manifest/types';
import { parseShell, type SimpleCommand } from './shell';

/** One call of the product's tool found in a command or a script it runs. */
export interface Invocation {
  command: ManifestCommand;
  /** Flags written literally, by flag name (`--from` included), for the card. */
  flags: Record<string, string>;
  /** Inside a loop, so it may run many times. */
  repeated: boolean;
  /** Where it was found: `command`, or a script's path. */
  source: string;
}

export interface Analysis {
  invocations: Invocation[];
  /** Calls whose command words aren't written literally, or programs that can't be read: the run is refused. */
  unresolved: string[];
  /** Skill names whose SKILL.md the command reads. */
  skills: string[];
  /** The other programs it runs, with their subcommand where they have one (`git push`, `npm run build`, `curl`), for labels. */
  programs: string[];
  /** The scripts it runs, path → text, for the card and the script hash. */
  scripts: Record<string, string>;
}

export interface AnalyseOptions {
  manifest: Manifest;
  /** The product's tool name and any other names it's installed under. */
  tools: string[];
  /** Reads a file in the computer (relative paths resolve from `cwd`); null when it doesn't exist. */
  readFile: (path: string) => Promise<string | null>;
  /** Runs the Python analyser on source code in the computer; see PYTHON_ANALYSER. */
  analysePython: (source: string) => Promise<PythonFinding[]>;
  cwd: string;
}

/** What the Python analyser reports: a call that runs a program, with its words or a shell string. */
export type PythonFinding = { kind: 'argv'; words: Array<string | null>; loop: boolean } | { kind: 'shell'; command: string | null; loop: boolean };

const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash']);
/** Interpreters whose scripts can't be read: a script of theirs that mentions the tool is refused, never guessed. */
const OTHER_INTERPRETERS = new Set(['node', 'deno', 'bun', 'tsx', 'ts-node', 'ruby', 'perl', 'php', 'Rscript', 'lua', 'awk', 'make']);
const PYTHONS = /^python(3(\.\d+)?)?$/;
const MAX_DEPTH = 4;

/**
 * Finds every call of the product's tool a command will make, reading the scripts it runs. Anything it can't read
 * for certain is reported as unresolved, so the card never understates what a script can do.
 */
export async function analyse(source: string, options: AnalyseOptions): Promise<Analysis> {
  const analysis: Analysis = { invocations: [], unresolved: [], skills: [], programs: [], scripts: {} };
  await shell(source, 'command', false, 0, options, analysis);
  analysis.skills = [...new Set(analysis.skills)];
  return analysis;
}

async function shell(source: string, origin: string, loop: boolean, depth: number, options: AnalyseOptions, out: Analysis): Promise<void> {
  if (depth > MAX_DEPTH) {
    out.unresolved.push(`${origin}: scripts nested too deeply to read`);
    return;
  }
  for (const skill of source.matchAll(/skills\/([A-Za-z0-9_.-]+)\/SKILL\.md/g)) out.skills.push(skill[1]);
  for (const command of parseShell(source)) {
    for (const inner of command.nested) await shell(inner, origin, loop || command.inLoop, depth + 1, options, out);
    await simple(command, origin, loop || command.inLoop, depth, options, out);
  }
}

async function simple(command: SimpleCommand, origin: string, loop: boolean, depth: number, options: AnalyseOptions, out: Analysis): Promise<void> {
  let words = command.words;
  // Prefixes that run the rest as a command. `tasks start [--label <text>] -- <command>` runs it in the background, so
  // what it runs is checked like anything else.
  while (words.length && (['sudo', 'env', 'nohup', 'exec', 'command', 'nice', 'timeout', 'xargs', 'watch'].includes(words[0].text) || (words[0].text === 'tasks' && words[1]?.text === 'start'))) {
    const prefix = words.shift()!.text;
    if (prefix === 'tasks') {
      words.shift();
      while (words.length && words[0].text.startsWith('-')) {
        const option = words.shift()!.text;
        if (option === '--') break;
        if (option === '--label') words.shift();
      }
      continue;
    }
    while (words.length && (words[0].text.startsWith('-') || (prefix === 'timeout' && /^\d/.test(words[0].text)) || (prefix === 'env' && words[0].text.includes('=')))) words.shift();
  }
  if (!words.length) return;
  const program = words[0];
  const name = posix.basename(program.text);

  if (program.dynamic) {
    if (options.tools.some(tool => program.text.includes(tool))) out.unresolved.push(`${origin}: "${program.text}" runs a program named by a variable`);
    return;
  }
  if (options.tools.includes(name)) {
    tool(words.map(word => word), origin, loop, options, out);
    return;
  }
  const runs = SUBCOMMANDS.has(name) ? programWithSubcommand(name, words.slice(1).map(word => word.text)) : name;
  if (!out.programs.includes(runs)) out.programs.push(runs);
  if (name === 'eval') {
    if (words.some(word => options.tools.some(tool => word.text.includes(tool)) || word.dynamic)) out.unresolved.push(`${origin}: eval hides what runs`);
    return;
  }
  if (SHELLS.has(name) || name === 'source' || name === '.') {
    const dashC = words.findIndex(word => word.text === '-c');
    if (dashC !== -1) {
      const script = words[dashC + 1];
      if (!script || script.dynamic) out.unresolved.push(`${origin}: ${name} -c with a command built at run time`);
      else await shell(script.text, origin, loop, depth + 1, options, out);
      return;
    }
    const file = words.slice(1).find(word => !word.text.startsWith('-'));
    if (file) await script(file.text, file.dynamic, 'shell', origin, loop, depth, options, out);
    else for (const body of command.heredocs) await shell(body, origin, loop, depth + 1, options, out);
    return;
  }
  if (PYTHONS.test(name)) {
    const dashC = words.findIndex(word => word.text === '-c');
    if (dashC !== -1) {
      const code = words[dashC + 1];
      if (!code || code.dynamic) out.unresolved.push(`${origin}: python -c with code built at run time`);
      else await python(code.text, origin, loop, depth, options, out);
      return;
    }
    if (words.some(word => word.text === '-m')) return; // a module: not the product's tool
    const file = words.slice(1).find(word => !word.text.startsWith('-'));
    if (file && file.text !== '-') await script(file.text, file.dynamic, 'python', origin, loop, depth, options, out);
    else if (command.heredocs.length) for (const body of command.heredocs) await python(body, origin, loop, depth, options, out);
    else if (command.stdinFile) await script(command.stdinFile, false, 'python', origin, loop, depth, options, out);
    return;
  }
  if (OTHER_INTERPRETERS.has(name)) {
    for (const word of words.slice(1).filter(item => !item.text.startsWith('-'))) await script(word.text, word.dynamic, 'auto', origin, loop, depth, options, out);
    return;
  }
  if (program.text.startsWith('./') || program.text.startsWith('/') || program.text.includes('/')) {
    await script(program.text, false, 'auto', origin, loop, depth, options, out);
  }
}

function tool(words: Array<{ text: string; dynamic: boolean }>, origin: string, loop: boolean, options: AnalyseOptions, out: Analysis): void {
  const rest = words.slice(1);
  const pathWords: Array<{ text: string; dynamic: boolean }> = [];
  for (const word of rest) {
    if (word.text.startsWith('-')) break;
    pathWords.push(word);
  }
  if (pathWords.some(word => word.dynamic)) {
    out.unresolved.push(`${origin}: "${words.map(word => word.text).join(' ')}" names its command with a variable`);
    return;
  }
  const texts = pathWords.map(word => word.text);
  if (!texts.length || ['help', 'search', 'version'].includes(texts[0]) || rest.some(word => word.text === '--help')) return;
  if (texts[0] === 'api') {
    if (options.manifest.rawApi === false) {
      out.unresolved.push(`${origin}: ${words[0].text} api isn't available; use the command for this (${words[0].text} search <words> finds it)`);
      return;
    }
    const kind = texts[1];
    out.invocations.push({ command: apiCommand(kind === 'mutation' ? 'mutation' : 'query'), flags: {}, repeated: loop, source: origin });
    return;
  }
  const command = options.manifest.commands
    .filter(candidate => candidate.path.every((word, index) => texts[index] === word))
    .sort((a, b) => b.path.length - a.path.length)[0];
  if (!command) return; // the tool itself will say there's no such command
  const flags: Record<string, string> = {};
  for (let i = pathWords.length; i < rest.length; i++) {
    const word = rest[i];
    if (!word.text.startsWith('--')) continue;
    const eq = word.text.indexOf('=');
    const name = word.text.slice(2, eq === -1 ? undefined : eq);
    const next = rest[i + 1];
    if (eq !== -1) flags[name] = word.dynamic ? `(${word.text.slice(eq + 1)})` : word.text.slice(eq + 1);
    else if (next && !next.text.startsWith('-')) flags[name] = next.dynamic ? `(${next.text})` : next.text;
    else flags[name] = 'true';
  }
  out.invocations.push({ command, flags, repeated: loop, source: origin });
}

/** Programs whose first plain word says what they do (`git push`, `npm run build`, `npm ci`). */
const SUBCOMMANDS = new Set(['git', 'npm', 'npx', 'yarn', 'pnpm', 'docker']);

function programWithSubcommand(name: string, rest: string[]): string {
  const plain = rest.filter(word => !word.startsWith('-'));
  if (!plain.length) return name;
  return plain[0] === 'run' && plain[1] ? `${name} run ${plain[1]}` : `${name} ${plain[0]}`;
}

/** `api mutation` can run any operation: it counts as a change. */
function apiCommand(kind: 'query' | 'mutation'): ManifestCommand {
  return { path: ['api', kind], operation: `api:${kind}`, kind, effect: kind === 'mutation' ? 'change' : 'read', group: 'api', args: [], selection: '', examples: [], description: kind === 'mutation' ? 'Any GraphQL change' : 'Any GraphQL query' };
}

async function script(path: string, dynamic: boolean, language: 'shell' | 'python' | 'auto', origin: string, loop: boolean, depth: number, options: AnalyseOptions, out: Analysis): Promise<void> {
  if (dynamic) {
    out.unresolved.push(`${origin}: runs a script named by a variable (${path})`);
    return;
  }
  const absolute = posix.resolve(options.cwd, path);
  const text = await options.readFile(absolute);
  if (text === null) return; // nothing to read: the command will fail on its own
  out.scripts[absolute] = text;
  const kind = language === 'auto' ? detect(absolute, text) : language;
  if (kind === 'shell') await shell(text, absolute, loop, depth + 1, options, out);
  else if (kind === 'python') await python(text, absolute, loop, depth, options, out);
  else if (options.tools.some(tool => new RegExp(`\\b${tool}\\b`).test(text))) {
    out.unresolved.push(`${absolute}: can't read this kind of script; call ${options.tools[0]} from a shell or Python script`);
  }
}

function detect(path: string, text: string): 'shell' | 'python' | 'other' {
  const shebang = text.startsWith('#!') ? text.slice(0, text.indexOf('\n')) : '';
  if (/python/.test(shebang) || path.endsWith('.py')) return 'python';
  if (/\b(ba|z|da)?sh\b/.test(shebang) || path.endsWith('.sh')) return 'shell';
  return 'other';
}

async function python(source: string, origin: string, loop: boolean, depth: number, options: AnalyseOptions, out: Analysis): Promise<void> {
  if (!options.tools.some(tool => source.includes(tool))) {
    for (const skill of source.matchAll(/skills\/([A-Za-z0-9_.-]+)\/SKILL\.md/g)) out.skills.push(skill[1]);
    return;
  }
  for (const skill of source.matchAll(/skills\/([A-Za-z0-9_.-]+)\/SKILL\.md/g)) out.skills.push(skill[1]);
  let findings: PythonFinding[];
  try {
    findings = await options.analysePython(source);
  } catch (error) {
    out.unresolved.push(`${origin}: couldn't read the Python (${(error as Error).message.split('\n')[0]})`);
    return;
  }
  for (const finding of findings) {
    const inLoop = loop || finding.loop;
    if (finding.kind === 'shell') {
      if (finding.command === null) {
        if (options.tools.length) out.unresolved.push(`${origin}: a shell command built at run time (f-string or variable)`);
        continue;
      }
      await shell(finding.command, origin, inLoop, depth + 1, options, out);
      continue;
    }
    const [program, ...rest] = finding.words;
    if (program === null) {
      out.unresolved.push(`${origin}: a program named by a variable`);
      continue;
    }
    if (!options.tools.includes(posix.basename(program))) continue;
    tool([program, ...rest].map(word => ({ text: word ?? '(computed)', dynamic: word === null })), origin, inLoop, options, out);
  }
}

/**
 * Runs inside the computer with python3, reading source on stdin and printing JSON findings: every call that runs a
 * program (`subprocess.run/call/check_call/check_output/Popen`, `os.system`, `os.popen`), with its words when they're
 * literal (null where they aren't) or its shell string, and whether it sits inside a loop or comprehension.
 */
export const PYTHON_ANALYSER = String.raw`
import ast, json, sys
tree = ast.parse(sys.stdin.read())
RUNNERS = {"run", "call", "check_call", "check_output", "Popen", "system", "popen", "getoutput", "getstatusoutput"}
LOOPS = (ast.For, ast.AsyncFor, ast.While, ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)
out = []
def literal(node):
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    return None
def walk(node, loop):
    for child in ast.iter_child_nodes(node):
        inner = loop or isinstance(child, LOOPS)
        if isinstance(child, ast.Call):
            func = child.func
            name = func.attr if isinstance(func, ast.Attribute) else (func.id if isinstance(func, ast.Name) else None)
            if name in RUNNERS and child.args:
                first = child.args[0]
                shell = name in {"system", "popen", "getoutput", "getstatusoutput"} or any(k.arg == "shell" and isinstance(k.value, ast.Constant) and k.value.value for k in child.keywords)
                if isinstance(first, (ast.List, ast.Tuple)) and not shell:
                    out.append({"kind": "argv", "words": [literal(e) for e in first.elts], "loop": inner})
                else:
                    out.append({"kind": "shell", "command": literal(first), "loop": inner})
        walk(child, inner)
walk(tree, False)
print(json.dumps(out))
`;
