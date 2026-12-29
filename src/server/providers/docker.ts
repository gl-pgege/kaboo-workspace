import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import type { CreateOptions, ExecOptions, ExecResult, Sandbox, SandboxProvider } from '../sandbox';

/**
 * Sandboxes as local Docker containers, for development and tests. The image should have the toolkit installed and a
 * user to run as; the container runs `sleep infinity` and commands go through `docker exec`.
 */
export interface DockerOptions {
  image: string;
  /** The user commands run as (default: the image's). */
  user?: string;
  /** Extra `docker run` arguments: networks, `--add-host`, limits. */
  runArgs?: string[];
  docker?: string;
}

export class DockerProvider implements SandboxProvider {
  readonly name = 'docker';
  constructor(private readonly options: DockerOptions) {}

  async create(options: CreateOptions): Promise<Sandbox> {
    const env = Object.entries(options.env ?? {}).flatMap(([key, value]) => ['-e', `${key}=${value}`]);
    const label = ['--label', `kaboo-workspace.key=${options.key.replace(/[^\w.:-]/g, '_')}`];
    const result = await run(this.docker, ['run', '-d', '--rm', ...label, ...env, ...(this.options.runArgs ?? []), this.options.image, 'sleep', 'infinity']);
    if (result.exitCode !== 0) throw new Error(`docker run failed: ${result.stderr.trim()}`);
    return new DockerSandbox(result.stdout.trim(), this.docker, this.options.user);
  }

  async connect(id: string): Promise<Sandbox | null> {
    const result = await run(this.docker, ['inspect', '-f', '{{.State.Running}}', id]);
    if (result.exitCode !== 0) return null;
    if (result.stdout.trim() !== 'true') {
      const started = await run(this.docker, ['start', id]);
      if (started.exitCode !== 0) return null;
    }
    return new DockerSandbox(id, this.docker, this.options.user);
  }

  private get docker(): string {
    return this.options.docker ?? 'docker';
  }
}

const LONG_COMMAND = 100_000;

class DockerSandbox implements Sandbox {
  constructor(
    readonly id: string,
    private readonly docker: string,
    private readonly user?: string,
  ) {}

  async exec(command: string, options: ExecOptions = {}): Promise<ExecResult> {
    // Linux caps one argument at 128 KB: a longer command (a big heredoc) runs from a script file instead.
    if (Buffer.byteLength(command) > LONG_COMMAND) {
      const script = `/tmp/kaboo-workspace-command-${randomUUID()}.sh`;
      await this.writeFile(script, command);
      return this.exec(`bash -l ${script}; code=$?; rm -f ${script}; exit $code`, options);
    }
    const args = ['exec', '-i'];
    if (this.user) args.push('-u', this.user);
    if (options.cwd) args.push('-w', options.cwd);
    for (const [key, value] of Object.entries(options.env ?? {})) args.push('-e', `${key}=${value}`);
    // The time limit is enforced inside the container too: killing `docker exec` alone leaves the process running.
    const limit = options.timeoutMs ? ['timeout', '--signal=KILL', `${Math.ceil(options.timeoutMs / 1000)}s`] : [];
    args.push(this.id, ...limit, 'bash', '-lc', command);
    return run(this.docker, args, { timeoutMs: options.timeoutMs ? options.timeoutMs + 5_000 : undefined, onOutput: options.onOutput }).then(result =>
      result.exitCode === 137 && options.timeoutMs ? { ...result, exitCode: 124, timedOut: true } : result,
    );
  }

  async writeFile(path: string, data: string | Buffer, mode?: number): Promise<void> {
    const quoted = shellQuote(path);
    const chmod = mode === undefined ? '' : ` && chmod ${mode.toString(8)} ${quoted}`;
    const result = await run(this.docker, ['exec', '-i', ...(this.user ? ['-u', this.user] : []), this.id, 'sh', '-c', `mkdir -p "$(dirname ${quoted})" && cat > ${quoted}${chmod}`], { input: data });
    if (result.exitCode !== 0) throw new Error(`Writing ${path} failed: ${result.stderr.trim()}`);
  }

  async readFile(path: string): Promise<Buffer | null> {
    const result = await run(this.docker, ['exec', ...(this.user ? ['-u', this.user] : []), this.id, 'sh', '-c', `test -f ${shellQuote(path)} && base64 < ${shellQuote(path)}`]);
    return result.exitCode === 0 ? Buffer.from(result.stdout.replace(/\s+/g, ''), 'base64') : null;
  }

  async pause(): Promise<void> {
    await run(this.docker, ['stop', '-t', '1', this.id]);
  }

  async kill(): Promise<void> {
    await run(this.docker, ['rm', '-f', this.id]);
  }
}

export function shellQuote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

function run(command: string, args: string[], options: { input?: string | Buffer; timeoutMs?: number; onOutput?: ExecOptions['onOutput'] } = {}): Promise<ExecResult> {
  return new Promise(resolve => {
    const child = spawn(command, args);
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = options.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          child.kill('SIGKILL');
        }, options.timeoutMs)
      : undefined;
    child.stdout.on('data', chunk => {
      stdout += chunk;
      options.onOutput?.(String(chunk), 'stdout');
    });
    child.stderr.on('data', chunk => {
      stderr += chunk;
      options.onOutput?.(String(chunk), 'stderr');
    });
    child.on('error', error => {
      stderr += error.message;
    });
    child.on('close', code => {
      if (timer) clearTimeout(timer);
      resolve({ exitCode: timedOut ? 124 : (code ?? 1), stdout, stderr, timedOut });
    });
    // The process may exit before reading its input; the unread rest then has nowhere to go.
    child.stdin.on('error', () => undefined);
    child.stdin.end(options.input ?? '');
  });
}
