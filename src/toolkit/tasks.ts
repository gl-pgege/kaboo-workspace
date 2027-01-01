import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXIT, ToolkitError, type ToolkitConfig } from './config';

/** A task as the workspace service shows it to a computer. */
interface TaskView {
  number: number;
  kind: 'command' | 'checks';
  label: string;
  status: 'running' | 'passed' | 'failed' | 'couldnt' | 'stopped';
  command?: string;
  exitCode?: number;
  summary?: string;
  result?: unknown;
  startedAt: string;
  finishedAt?: string;
}

type Out = (text: string) => void;
const stdout: Out = text => process.stdout.write(text);

export const TASKS_HELP = `tasks: run commands in the background, and this chat's background tasks (yours, and the checks a git
push starts). Nothing waits for a task: its result starts your next turn by itself, so never sleep or poll.

  tasks start [--label "what it is"] -- <command …>
                                    run a command in the background; prints "task <n> started" at once
  tasks [--running] [-q] [--json]   newest first; -q prints numbers, --json the whole list
  tasks show <n> [--json]           one task: status, times, exit code, summary
  tasks output <n> [--json]         everything a started command printed (readable while it runs), or a task's result
  tasks stop <n>                    stop a started command (checks always finish)

A started command runs in this folder with the login shell's settings (not variables set earlier in this command),
and its output goes to ~/tasks/<n>.log. It's checked like any command: a change to the store runs only if the command
that starts it was approved for it.

  tasks start --label "Installing packages" -- npm ci
  tasks start --label "Building the site" -- sh -c 'npm ci && npm run build 2>&1 | tail -40'
  tasks output 7 | grep -i error
`;

/** `tasks start [--label <text>] -- <command…>` */
async function start(config: ToolkitConfig, args: string[], out: Out): Promise<number> {
  let label: string | undefined;
  const rest = [...args];
  while (rest.length && rest[0].startsWith('-')) {
    const option = rest.shift()!;
    if (option === '--') break;
    if (option === '--label') label = rest.shift();
    else if (option.startsWith('--label=')) label = option.slice('--label='.length);
    else throw new ToolkitError(`tasks start: unknown option ${option}\n\n${TASKS_HELP}`, EXIT.usage);
  }
  if (!rest.length) throw new ToolkitError(`tasks start: no command to run\n\n${TASKS_HELP}`, EXIT.usage);
  const command = rest.map(word => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`)).join(' ');
  const { task } = (await call(config, 'POST', '/tasks', { command, label, cwd: process.cwd() })) as { task: TaskView };
  out(`task ${task.number} started · ${task.label}\n`);
  out(`Its result is delivered by itself when it ends: don't wait or poll for it. \`tasks output ${task.number}\` shows what it has printed so far.\n`);
  return EXIT.ok;
}

/** `tasks …` */
export async function tasks(config: ToolkitConfig, args: string[], out: Out = stdout): Promise<number> {
  const [action, ...rest] = args;
  if (action === 'start') return start(config, rest, out);
  const flags = new Set(rest.filter(arg => arg.startsWith('-')));
  const json = flags.has('--json') || args.includes('--json');
  if (action === '--help' || action === '-h' || action === 'help') {
    out(TASKS_HELP);
    return EXIT.ok;
  }
  if (action === undefined || action.startsWith('-')) {
    const all = new Set(args);
    const { tasks: list } = (await call(config, 'GET', `/tasks${all.has('--running') ? '?running=1' : ''}`)) as { tasks: TaskView[] };
    if (all.has('--json')) out(`${JSON.stringify(list, null, 2)}\n`);
    else if (all.has('-q')) out(list.map(task => `${task.number}\n`).join(''));
    else out(list.length ? list.map(line).join('') : 'No tasks in this chat.\n');
    return EXIT.ok;
  }
  const number = Number(rest.find(arg => !arg.startsWith('-')));
  if (['show', 'output', 'stop', 'done'].includes(action) && !Number.isInteger(number)) {
    throw new ToolkitError(`tasks ${action}: which task? (tasks ${action} <n>)\n\n${TASKS_HELP}`, EXIT.usage);
  }
  switch (action) {
    case 'show': {
      const { task } = (await call(config, 'GET', `/tasks/${number}`)) as { task: TaskView };
      out(json ? `${JSON.stringify(task, null, 2)}\n` : details(task));
      return EXIT.ok;
    }
    case 'output': {
      if (json) {
        const { task } = (await call(config, 'GET', `/tasks/${number}`)) as { task: TaskView };
        out(`${JSON.stringify(task.result ?? null, null, 2)}\n`);
        return EXIT.ok;
      }
      let log: string;
      try {
        log = readFileSync(join(config.tasksDir, `${number}.log`), 'utf8');
      } catch {
        // Not a command that ran here (a push's checks): its result is what there is.
        const { task } = (await call(config, 'GET', `/tasks/${number}`)) as { task: TaskView };
        log = task.result === undefined ? `${task.summary ?? `Task ${number} is ${task.status}.`}\n` : `${JSON.stringify(task.result, null, 2)}\n`;
      }
      out(log);
      return EXIT.ok;
    }
    case 'stop': {
      const { task } = (await call(config, 'POST', `/tasks/${number}/stop`)) as { task: TaskView };
      out(`task ${task.number} ${task.status}\n`);
      return EXIT.ok;
    }
    case 'done': {
      await call(config, 'POST', `/tasks/${number}/done`);
      return EXIT.ok;
    }
    default:
      throw new ToolkitError(`tasks: unknown action ${action}\n\n${TASKS_HELP}`, EXIT.usage);
  }
}

function line(task: TaskView): string {
  const when = task.status === 'running' ? `since ${clock(task.startedAt)}` : `${clock(task.finishedAt ?? task.startedAt)}`;
  return `${String(task.number).padStart(3)}  ${task.status.padEnd(8)} ${when.padEnd(12)} ${task.label}${task.summary && task.status !== 'running' ? ` · ${task.summary}` : ''}\n`;
}

function details(task: TaskView): string {
  return [
    `task ${task.number} · ${task.label}`,
    `status   ${task.status}${task.exitCode !== undefined ? ` (exit ${task.exitCode})` : ''}`,
    `started  ${task.startedAt}`,
    ...(task.finishedAt ? [`ended    ${task.finishedAt}`] : []),
    ...(task.command ? [`command  ${task.command}`] : []),
    ...(task.summary ? [`summary  ${task.summary}`] : []),
    '',
  ].join('\n');
}

function clock(iso: string): string {
  return new Date(iso).toISOString().slice(11, 16);
}

async function call(config: ToolkitConfig, method: string, path: string, body?: unknown): Promise<unknown> {
  if (!config.service) throw new ToolkitError('Background tasks are not available on this computer (no KABOO_WORKSPACE_SERVICE).');
  if (!config.token) throw new ToolkitError('tasks only works inside a command the workspace runs.', EXIT.refused);
  const response = await fetch(`${config.service.replace(/\/$/, '')}${path}`, {
    method,
    headers: { authorization: `Bearer ${config.token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const reply = (await response.json().catch(() => ({}))) as { error?: string };
  if (!response.ok) throw new ToolkitError(reply.error ?? `The workspace answered ${response.status}.`, response.status === 403 || response.status === 401 ? EXIT.refused : EXIT.failed);
  return reply;
}
