/**
 * The sandbox adapter: everything kaboo-workspace needs from a sandbox provider. Adapters for Docker and E2B ship
 * with the library; anything else (a cloud sandbox, a VM pool) is one class implementing these two interfaces.
 */

export interface ExecOptions {
  /** Environment for this command only. */
  env?: Record<string, string>;
  cwd?: string;
  timeoutMs?: number;
  /** Streamed output, as it arrives. */
  onOutput?: (chunk: string, stream: 'stdout' | 'stderr') => void;
}

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** The command ran out of time and was stopped. */
  timedOut: boolean;
}

export interface Sandbox {
  readonly id: string;
  exec(command: string, options?: ExecOptions): Promise<ExecResult>;
  writeFile(path: string, data: string | Buffer, mode?: number): Promise<void>;
  /** The file's bytes, or null when it doesn't exist. */
  readFile(path: string): Promise<Buffer | null>;
  /** Stop paying for it while idle, keeping its files (where the provider can); resumed by `connect`. */
  pause?(): Promise<void>;
  /**
   * Keeps the computer from pausing while background work runs in it (`true`), or hands it back to its idle rule
   * (`false`). Providers whose computers don't pause on their own leave it out.
   */
  keepAwake?(awake: boolean): Promise<void>;
  kill(): Promise<void>;
}

export interface CreateOptions {
  /** The product's key for this computer (a chat), for labels and logs. */
  key: string;
  /** Environment every command gets (the API address, the manifest path). */
  env?: Record<string, string>;
}

export interface SandboxProvider {
  /** A short name stored with each computer (`docker`, `e2b`). */
  readonly name: string;
  create(options: CreateOptions): Promise<Sandbox>;
  /** The sandbox again, resumed if it was paused; null when it's gone. */
  connect(id: string): Promise<Sandbox | null>;
}
