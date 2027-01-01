import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** A sandbox provider for tests: each computer is a temporary folder on this machine, commands run with bash. */
export class LocalProvider {
  name = 'local';
  sandboxes = new Map();
  constructor(root, bin) {
    this.root = root;
    this.bin = bin;
  }
  async create({ key, env }) {
    const id = `local-${this.sandboxes.size + 1}`;
    const sandbox = new LocalSandbox(id, join(this.root, id), this.bin, env);
    this.sandboxes.set(id, sandbox);
    return sandbox;
  }
  async connect(id) {
    return this.sandboxes.get(id) ?? null;
  }
}

export class LocalSandbox {
  awake = [];
  constructor(id, dir, bin, env) {
    this.id = id;
    this.dir = dir;
    this.bin = bin;
    this.env = env ?? {};
    mkdirSync(join(dir, 'home/agent'), { recursive: true });
    mkdirSync(join(dir, 'tmp'), { recursive: true });
  }
  // Paths inside the computer are absolute (/home/agent/…, /tmp/…); they live under this sandbox's folder.
  map(path) {
    return join(this.dir, path);
  }
  exec(command, options = {}) {
    // Rewrite the computer's absolute paths to this sandbox's folder, for commands and the tool's environment.
    // Only paths that start with /home/agent or /tmp/ (at the start or after a space, quote, = or :), in one pass,
    // so a real folder that merely contains "/tmp/" is left alone.
    const rewrite = text => text.replace(/(^|[\s'"=:])(\/home\/agent|\/tmp\/)/g, (_, lead, path) => `${lead}${path === '/home/agent' ? this.map('/home/agent') : `${this.map('/tmp')}/`}`);
    const env = Object.fromEntries(Object.entries({ ...this.env, ...options.env }).map(([key, value]) => [key, rewrite(String(value))]));
    return new Promise(resolve => {
      const child = spawn('bash', ['-c', rewrite(command)], { cwd: options.cwd ? rewrite(options.cwd) : this.map('/home/agent'), env: { ...process.env, PATH: `${this.bin}:${process.env.PATH}`, HOME: this.map('/home/agent'), ...env } });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', chunk => {
        stdout += chunk;
        options.onOutput?.(String(chunk), 'stdout');
      });
      child.stderr.on('data', chunk => (stderr += chunk));
      child.on('close', code => resolve({ exitCode: code ?? 1, stdout: stdout.replaceAll(this.dir, ''), stderr: stderr.replaceAll(this.dir, ''), timedOut: false }));
    });
  }
  async writeFile(path, data, mode) {
    mkdirSync(dirname(this.map(path)), { recursive: true });
    writeFileSync(this.map(path), data);
    if (mode !== undefined) chmodSync(this.map(path), mode);
  }
  async readFile(path) {
    const mapped = existsSync(path) && path.startsWith(this.dir) ? path : this.map(path);
    return existsSync(mapped) ? readFileSync(mapped) : null;
  }
  async keepAwake(awake) {
    this.awake.push(awake);
  }
  async kill() {}
}

/**
 * The toolkit under the names a computer links it as, in `bin`. `setsid` is Linux's; on other machines a stand-in
 * starts the command in its own session the same way.
 */
export function linkToolkit(bin, main, names = ['eos', 'view', 'tasks']) {
  for (const name of names) {
    const role = name === 'eos' ? '' : ` ${name}`;
    writeFileSync(join(bin, name), `#!/bin/sh\nexec "${process.execPath}" "${main}"${role} "$@"\n`);
    chmodSync(join(bin, name), 0o755);
  }
  if (process.platform !== 'linux') {
    writeFileSync(join(bin, 'setsid'), `#!/bin/sh\nexec perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' "$@"\n`);
    chmodSync(join(bin, 'setsid'), 0o755);
  }
}
