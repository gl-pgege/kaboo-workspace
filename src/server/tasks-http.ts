import type { IncomingMessage, ServerResponse } from 'node:http';
import type { TaskRecord } from '../core/store';
import type { Workspace } from './workspace';

/**
 * What the toolkit's `tasks` calls, each with the calling command's token (`Authorization: Bearer`):
 *
 *   POST /tasks              { command, label?, cwd? }   start a background command (`tasks start`)
 *   GET  /tasks[?running=1]                              the chat's tasks, newest first
 *   GET  /tasks/<n>                                      one task
 *   POST /tasks/<n>/stop                                 stop a background command
 *   POST /tasks/<n>/done                                 a background command ended (its wrapper, with its own token)
 *
 * Mount it under a prefix the computer reaches (KABOO_WORKSPACE_SERVICE); `request.url` is read relative to it.
 */
export function tasksHandler(workspace: Workspace): (request: IncomingMessage, response: ServerResponse, next?: () => void) => Promise<void> {
  return async (request, response, next) => {
    const url = new URL(request.url ?? '/', 'http://workspace');
    const match = /^\/tasks(?:\/(\d+)(?:\/(stop|done))?)?\/?$/.exec(url.pathname);
    if (!match) {
      if (next) next();
      else send(response, 404, { error: 'Not found' });
      return;
    }
    const token = /^Bearer (.+)$/.exec(request.headers.authorization ?? '')?.[1] ?? '';
    const number = match[1] ? Number(match[1]) : undefined;
    const action = match[2];
    try {
      if (request.method === 'POST' && number === undefined) {
        const body = (await readJson(request)) as { command?: unknown; label?: unknown; cwd?: unknown };
        if (typeof body.command !== 'string' || !body.command.trim()) return send(response, 400, { error: 'command is required' });
        const started = await workspace.background(token, body.command, {
          label: typeof body.label === 'string' ? body.label : undefined,
          cwd: typeof body.cwd === 'string' ? body.cwd : undefined,
        });
        return 'refused' in started ? send(response, 403, { error: started.refused }) : send(response, 200, { task: view(started.task) });
      }
      if (request.method === 'POST' && number !== undefined && action === 'stop') {
        const stopped = await workspace.stopTask(token, number);
        return 'refused' in stopped ? send(response, 409, { error: stopped.refused }) : send(response, 200, { task: view(stopped.task) });
      }
      if (request.method === 'POST' && number !== undefined && action === 'done') {
        const done = await workspace.commandDone(token, number);
        return done ? send(response, 200, { task: view(done) }) : send(response, 404, { error: `No running task ${number} for this command` });
      }
      if (request.method === 'GET' && !action) {
        const tasks = await workspace.tasksFor(token, { running: url.searchParams.get('running') === '1', number });
        if (!tasks) return send(response, 401, { error: 'tasks only works inside a command the workspace runs.' });
        if (number !== undefined) return tasks[0] ? send(response, 200, { task: view(tasks[0]) }) : send(response, 404, { error: `No task ${number} in this chat.` });
        return send(response, 200, { tasks: tasks.map(view) });
      }
      send(response, 405, { error: 'Method not allowed' });
    } catch (error) {
      send(response, 500, { error: (error as Error).message });
    }
  };
}

/** What a computer sees of a task: no ids of other systems, no tokens. */
function view(task: TaskRecord) {
  return {
    number: task.number,
    kind: task.kind,
    label: task.label,
    status: task.status,
    ...(task.command ? { command: task.command } : {}),
    ...(task.subject ? { subject: task.subject } : {}),
    ...(task.exitCode !== undefined ? { exitCode: task.exitCode } : {}),
    ...(task.summary ? { summary: task.summary } : {}),
    ...(task.result !== undefined ? { result: task.result } : {}),
    startedAt: task.createdAt.toISOString(),
    ...(task.finishedAt ? { finishedAt: task.finishedAt.toISOString() } : {}),
  };
}

function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const body = (request as IncomingMessage & { body?: unknown }).body;
  if (body && typeof body === 'object') return body; // already parsed by the host's framework
  let text = '';
  for await (const chunk of request) text += chunk;
  return text ? JSON.parse(text) : {};
}
