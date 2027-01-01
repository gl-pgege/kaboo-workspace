import { randomUUID } from 'node:crypto';
import type { Sandbox as E2BSandbox } from 'e2b';
import type { CreateOptions, ExecOptions, ExecResult, Sandbox, SandboxProvider } from '../sandbox';

/**
 * Sandboxes on E2B, hosted or self-hosted. `e2b` is an optional peer dependency, loaded only when this provider is
 * used. Sandboxes pause instead of stopping when idle (memory and files kept) and resume on `connect`.
 */
export interface E2BOptions {
  /** The template (image) with the toolkit installed. */
  template: string;
  /** Idle time before a sandbox pauses. */
  idleMs?: number;
  /** How long a sandbox stays up while background work runs in it (E2B's longest, 24 hours, by default). */
  awakeMs?: number;
  /** Outbound hosts or CIDRs a sandbox may reach; everything else is refused. Empty means E2B's default. */
  allowOut?: string[];
  /** Passed to the SDK: `apiKey`, `domain` for a self-hosted E2B, and so on. */
  connection?: Record<string, unknown>;
  /** The working folder commands start in. */
  cwd?: string;
  /** The Linux user commands run as and files are written by (E2B's default is `user`). */
  user?: string;
}

const DEFAULT_IDLE_MS = 5 * 60_000;
/** E2B's longest sandbox lifetime. */
const MAX_AWAKE_MS = 24 * 60 * 60_000;
const LONG_COMMAND = 100_000;

async function sdk(): Promise<{ Sandbox: typeof E2BSandbox }> {
  try {
    return (await import('e2b')) as unknown as { Sandbox: typeof E2BSandbox };
  } catch {
    throw new Error('The E2B provider needs the "e2b" package: add it to your dependencies');
  }
}

export class E2BProvider implements SandboxProvider {
  readonly name = 'e2b';
  constructor(private readonly options: E2BOptions) {}

  async create(options: CreateOptions): Promise<Sandbox> {
    const { Sandbox } = await sdk();
    const allowOut = this.options.allowOut ?? [];
    const sandbox = await Sandbox.create(this.options.template, {
      ...this.options.connection,
      timeoutMs: this.options.idleMs ?? DEFAULT_IDLE_MS,
      lifecycle: { onTimeout: 'pause', autoResume: true },
      metadata: { 'kaboo-workspace': options.key.slice(0, 200) },
      envs: options.env,
      ...(allowOut.length ? { network: { denyOut: ['0.0.0.0/0'], allowOut } } : {}),
    } as Parameters<typeof Sandbox.create>[1]);
    return new E2BWorkspace(sandbox, this.options);
  }

  async connect(id: string): Promise<Sandbox | null> {
    const { Sandbox } = await sdk();
    try {
      const sandbox = await Sandbox.connect(id, { ...this.options.connection, timeoutMs: this.options.idleMs ?? DEFAULT_IDLE_MS } as Parameters<typeof Sandbox.connect>[1]);
      return new E2BWorkspace(sandbox, this.options);
    } catch {
      return null;
    }
  }
}

class E2BWorkspace implements Sandbox {
  constructor(
    private readonly sandbox: E2BSandbox,
    private readonly options: E2BOptions,
  ) {}

  get id(): string {
    return this.sandbox.sandboxId;
  }

  async exec(command: string, options: ExecOptions = {}): Promise<ExecResult> {
    // The process starter caps the command's length: a longer one (a big heredoc) runs from a script file.
    if (Buffer.byteLength(command) > LONG_COMMAND) {
      const script = `/tmp/kaboo-workspace-command-${randomUUID()}.sh`;
      await this.writeFile(script, command);
      return this.exec(`bash -l ${script}; code=$?; rm -f ${script}; exit $code`, options);
    }
    const timeoutMs = options.timeoutMs ?? 15 * 60_000;
    // The command goes in as a heredoc, so its length isn't capped by the kernel's argument limit.
    const line = `bash -l -s <<'__KABOO_WORKSPACE_EOF__'\n${command}\n__KABOO_WORKSPACE_EOF__`;
    try {
      const result = await this.sandbox.commands.run(line, {
        cwd: options.cwd ?? this.options.cwd,
        envs: options.env,
        ...(this.options.user ? { user: this.options.user } : {}),
        timeoutMs,
        requestTimeoutMs: timeoutMs + 30_000,
        onStdout: options.onOutput ? (data: string) => options.onOutput!(data, 'stdout') : undefined,
        onStderr: options.onOutput ? (data: string) => options.onOutput!(data, 'stderr') : undefined,
      });
      return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr, timedOut: false };
    } catch (error) {
      // A non-zero exit is a result, not an error.
      const failed = error as { exitCode?: number; stdout?: string; stderr?: string; name?: string; message?: string };
      if (typeof failed.exitCode === 'number') return { exitCode: failed.exitCode, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '', timedOut: false };
      if (/timeout/i.test(failed.name ?? '') || /timed? ?out/i.test(failed.message ?? '')) return { exitCode: 124, stdout: '', stderr: 'The command ran out of time.', timedOut: true };
      throw error;
    }
  }

  async writeFile(path: string, data: string | Buffer, mode?: number): Promise<void> {
    const body = typeof data === 'string' ? data : (data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer);
    const as = this.options.user ? { user: this.options.user } : {};
    await this.sandbox.files.write(path, body, as);
    if (mode !== undefined) await this.sandbox.commands.run(`chmod ${mode.toString(8)} '${path.replace(/'/g, `'\\''`)}'`, as);
  }

  async readFile(path: string): Promise<Buffer | null> {
    try {
      return Buffer.from(await this.sandbox.files.read(path, { format: 'bytes', ...(this.options.user ? { user: this.options.user } : {}) }));
    } catch {
      return null;
    }
  }

  /**
   * E2B pauses a sandbox a set time after it was last connected to, whether or not anything runs in it, so background
   * work would freeze. Awake, it gets E2B's longest lifetime; back to idle, the usual time.
   */
  async keepAwake(awake: boolean): Promise<void> {
    await this.sandbox.setTimeout(awake ? (this.options.awakeMs ?? MAX_AWAKE_MS) : (this.options.idleMs ?? DEFAULT_IDLE_MS));
  }

  async pause(): Promise<void> {
    const { Sandbox } = await sdk();
    await Sandbox.pause(this.sandbox.sandboxId, this.options.connection as never).catch(() => undefined);
  }

  async kill(): Promise<void> {
    await this.sandbox.kill();
  }
}
