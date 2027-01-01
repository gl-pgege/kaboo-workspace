import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { AcceptedPush, Artifacts, PushResult } from './service';

export interface GitHandlerOptions {
  artifacts: Artifacts;
  /**
   * Who is asking and whether they may: the product resolves the password git sends (the command token) and checks
   * its own permissions. Return a name for the push log, or null to refuse.
   */
  authorize(request: { token: string; artifactId: string; write: boolean }): Promise<{ user: string; context?: Record<string, unknown> } | null>;
  /** The URL prefix the handler is mounted at (default `/git`): repositories are `<prefix>/<artifactId>.git`. */
  prefix?: string;
  /**
   * A push landed on a change request. The product starts its checks by calling `check` (the push checks, then the
   * preview), typically as a background task, and returns the lines `git push` prints (as `remote:` lines) at once,
   * such as "Checks started (task 7)". The push returns as soon as this does, so don't wait for `check` here.
   */
  onPushed(push: AcceptedPush, pusher: Pusher, check: () => Promise<PushResult>): string[] | Promise<string[]>;
}

/** Who pushed: the name and any context the product's `authorize` returned for the request. */
export interface Pusher {
  user: string;
  context: Record<string, unknown>;
}

const ZERO = /^0+$/;

/** A checked push, as lines: each check and how it went. */
export function describeChecks(result: Pick<PushResult, 'changeRequest' | 'commit' | 'checks'>): string[] {
  const lines = result.checks.map(item => `${item.status === 'passed' ? 'passed' : item.status === 'failed' ? 'FAILED' : "couldn't run"}  ${item.name}${item.status !== 'passed' && item.message ? `: ${item.message.split('\n').slice(0, 20).join('\n    ')}` : ''}`);
  return [`${result.changeRequest.branch} at ${result.commit.slice(0, 7)} checked:`, ...(lines.length ? lines : ['(no checks)'])];
}

/**
 * The git server's side of the post-receive hook: a local socket the hook connects to with the pushed branches. Each
 * change request branch is accepted and handed to the product, which starts its checks; the socket closes with the
 * product's lines, so the push returns without waiting for the checks.
 */
function pushSocket(options: GitHandlerOptions, pushers: Map<string, Pusher>): Promise<string> {
  const path = join(tmpdir(), `kaboo-workspace-push-${process.pid}-${randomUUID().slice(0, 8)}.sock`);
  // Half-open: the hook ends its side once it has sent the branches, and still reads the report written after.
  const server = createServer({ allowHalfOpen: true }, connection => {
    let input = '';
    connection.on('data', chunk => (input += chunk));
    connection.on('end', async () => {
      try {
        const { artifactId, push, updates } = JSON.parse(input) as { artifactId: string; push?: string; updates: Array<{ old: string; new: string; ref: string }> };
        const pusher = (push && pushers.get(push)) || { user: 'unknown', context: {} };
        for (const update of updates) {
          if (!update.ref.startsWith('refs/heads/cr/') || ZERO.test(update.new)) continue;
          const push = await options.artifacts.acceptPush(artifactId, update.ref.slice('refs/heads/'.length));
          if (!push) continue;
          const lines = await options.onPushed(push, pusher, () => options.artifacts.checkPush(push));
          if (lines.length) connection.write(`${lines.join('\n')}\n`);
        }
      } catch (error) {
        connection.write(`The push landed, but its checks didn't start: ${(error as Error).message}\n`);
      }
      connection.end();
    });
    connection.on('error', () => undefined);
  });
  server.unref();
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, () => resolve(path));
  });
}

/**
 * Git over HTTP for computers, through git's own `git http-backend`, behind the product's sign-in. Clones and fetches
 * need read access, pushes need write access; the repository's pre-receive hook enforces the branch rules either way.
 * Mount it on any Node server: `server.on('request', handler)` or as Express middleware.
 */
export function gitHandler(options: GitHandlerOptions): (request: IncomingMessage, response: ServerResponse, next?: () => void) => Promise<void> {
  const prefix = (options.prefix ?? '/git').replace(/\/$/, '');
  let socket: Promise<string> | undefined;
  /** Who is pushing, by push request, for the hook's report (the hook runs in another process). */
  const pushers = new Map<string, Pusher>();
  return async (request, response, next) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (!url.pathname.startsWith(`${prefix}/`)) {
      if (next) next();
      else respond(response, 404, 'Not found');
      return;
    }
    const path = url.pathname.slice(prefix.length);
    const match = /^\/([A-Za-z0-9-]+)\.git(\/.*)$/.exec(path);
    if (!match) return respond(response, 404, 'Not found');
    const [, artifactId, rest] = match;
    const write = url.searchParams.get('service') === 'git-receive-pack' || rest === '/git-receive-pack';
    const token = basicPassword(request.headers.authorization);
    if (!token) {
      response.setHeader('WWW-Authenticate', 'Basic realm="kaboo-workspace"');
      return respond(response, 401, 'Sign in with the command token as the password');
    }
    const who = await options.authorize({ token, artifactId, write });
    if (!who) return respond(response, 403, write ? 'You may not push to this repository' : 'You may not read this repository');

    if (write) {
      await options.artifacts.ensureHooks(artifactId);
      socket ??= pushSocket(options, pushers);
    }
    const pushId = write ? randomUUID() : null;
    if (pushId) pushers.set(pushId, { user: who.user, context: who.context ?? {} });
    await backend(request, response, {
      GIT_PROJECT_ROOT: options.artifacts.repoPath(artifactId).replace(/\/[^/]+\.git$/, ''),
      GIT_HTTP_EXPORT_ALL: '1',
      PATH_INFO: `/${artifactId}.git${rest}`,
      REQUEST_METHOD: request.method ?? 'GET',
      QUERY_STRING: url.search.slice(1),
      CONTENT_TYPE: request.headers['content-type'] ?? '',
      // git may compress the request body and speak protocol v2; http-backend reads both from these.
      HTTP_CONTENT_ENCODING: String(request.headers['content-encoding'] ?? ''),
      GIT_PROTOCOL: String(request.headers['git-protocol'] ?? ''),
      REMOTE_USER: who.user,
      REMOTE_ADDR: request.socket.remoteAddress ?? '',
      // Pushes over HTTP never carry the service's mark: main stays merge-only.
      KABOO_WORKSPACE_SERVICE: '',
      // The post-receive hook reports the push here and prints what the product says (its checks start meanwhile).
      ...(write ? { KABOO_WORKSPACE_PUSH_SOCKET: await socket!, KABOO_WORKSPACE_ARTIFACT: artifactId, KABOO_WORKSPACE_PUSH: pushId!, PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ''}` } : {}),
    });
    if (pushId) pushers.delete(pushId);
  };
}

function respond(response: ServerResponse, status: number, message: string): void {
  response.statusCode = status;
  response.setHeader('content-type', 'text/plain; charset=utf-8');
  response.end(`${message}\n`);
}

function basicPassword(header: string | undefined): string | null {
  if (!header?.startsWith('Basic ')) return null;
  const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
  const colon = decoded.indexOf(':');
  return colon === -1 ? null : decoded.slice(colon + 1) || null;
}

/** Runs `git http-backend` as a CGI program: the request body in, CGI headers and body out. */
function backend(request: IncomingMessage, response: ServerResponse, env: Record<string, string>): Promise<number> {
  return new Promise(resolve => {
    const child = spawn('git', ['http-backend'], { env: { ...process.env, ...env, GIT_CONFIG_NOSYSTEM: '1' } });
    let headerBuffer = Buffer.alloc(0);
    let headersDone = false;
    child.stdout.on('data', (chunk: Buffer) => {
      if (headersDone) {
        response.write(chunk);
        return;
      }
      headerBuffer = Buffer.concat([headerBuffer, chunk]);
      const end = headerBuffer.indexOf('\r\n\r\n');
      const endLf = end === -1 ? headerBuffer.indexOf('\n\n') : -1;
      if (end === -1 && endLf === -1) return;
      const split = end !== -1 ? end : endLf;
      const head = headerBuffer.subarray(0, split).toString('utf8');
      const body = headerBuffer.subarray(split + (end !== -1 ? 4 : 2));
      headersDone = true;
      for (const line of head.split(/\r?\n/)) {
        const colon = line.indexOf(':');
        if (colon === -1) continue;
        const name = line.slice(0, colon).trim();
        const value = line.slice(colon + 1).trim();
        if (name.toLowerCase() === 'status') response.statusCode = Number.parseInt(value, 10);
        else response.setHeader(name, value);
      }
      if (body.length) response.write(body);
    });
    let stderr = '';
    child.stderr.on('data', chunk => (stderr += chunk));
    child.on('close', code => {
      if (!headersDone) {
        response.statusCode = 500;
        response.end(stderr || 'git http-backend failed');
      } else response.end();
      resolve(code ?? 1);
    });
    // git may finish before reading the whole body (a refused push); the rest of the body then has nowhere to go.
    child.stdin.on('error', () => undefined);
    request.on('error', () => child.kill());
    request.pipe(child.stdin);
  });
}
