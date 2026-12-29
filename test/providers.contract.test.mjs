// The sandbox adapters' contract: what Workspace relies on, checked the same way against every provider that can run
// here. Docker runs wherever docker does (CI included); E2B runs when E2B_API_KEY is set (with E2B_DOMAIN for a
// self-hosted E2B and KABOO_TEST_E2B_TEMPLATE naming a template that has bash and python3).
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { after, describe, test } from 'node:test';
import { DockerProvider, E2BProvider } from '@pgege/kaboo-workspace/server';

const dockerAvailable = (() => {
  try {
    execFileSync('docker', ['info'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

const providers = [
  { name: 'docker', skip: !dockerAvailable && 'docker is not available', make: () => new DockerProvider({ image: process.env.KABOO_TEST_DOCKER_IMAGE ?? 'node:24-bookworm-slim', user: 'node' }), home: '/home/node' },
  {
    name: 'e2b',
    skip: !process.env.E2B_API_KEY && 'E2B_API_KEY is not set',
    make: () =>
      new E2BProvider({ template: process.env.KABOO_TEST_E2B_TEMPLATE ?? 'base', ...(process.env.KABOO_TEST_E2B_USER ? { user: process.env.KABOO_TEST_E2B_USER } : {}), connection: process.env.E2B_DOMAIN ? { domain: process.env.E2B_DOMAIN } : {} }),
    home: process.env.KABOO_TEST_E2B_HOME ?? '/home/user',
  },
];

for (const spec of providers) {
  describe(`${spec.name} provider`, { skip: spec.skip }, () => {
    const provider = spec.make();
    let sandbox;
    after(async () => sandbox?.kill().catch(() => undefined));

    test('creates a sandbox with the environment it was given, and finds it again', async () => {
      sandbox = await provider.create({ key: `contract-${Date.now()}`, env: { KABOO_CONTRACT: 'yes' } });
      assert.ok(sandbox.id);
      assert.equal((await sandbox.exec('printf %s "$KABOO_CONTRACT"')).stdout, 'yes');
      const again = await provider.connect(sandbox.id);
      assert.ok(again, 'connect finds a running sandbox');
      assert.equal((await again.exec('echo again')).stdout.trim(), 'again');
    });

    test('commands: output, exit codes, per-command environment, working folder, long input', async () => {
      const ok = await sandbox.exec('echo out; echo err >&2');
      assert.deepEqual([ok.exitCode, ok.stdout.trim(), ok.stderr.trim()], [0, 'out', 'err']);
      assert.equal((await sandbox.exec('exit 3')).exitCode, 3);
      assert.equal((await sandbox.exec('printf %s "$ONE"', { env: { ONE: 'only here' } })).stdout, 'only here');
      assert.equal((await sandbox.exec('printf %s "$ONE"')).stdout, '');
      assert.equal((await sandbox.exec('pwd', { cwd: '/tmp' })).stdout.trim(), '/tmp');
      const long = 'x'.repeat(300_000);
      assert.equal((await sandbox.exec(`printf %s '${long}' | wc -c`)).stdout.trim(), String(long.length));
    });

    test('streams output as it arrives', async () => {
      const chunks = [];
      await sandbox.exec('echo one; sleep 1; echo two', { onOutput: chunk => chunks.push(chunk) });
      assert.match(chunks.join(''), /one[\s\S]*two/);
    });

    test('a command over its time limit stops and says so', async () => {
      const result = await sandbox.exec('sleep 30', { timeoutMs: 2000 });
      assert.equal(result.timedOut, true);
      assert.notEqual(result.exitCode, 0);
    });

    test('files: bytes round-trip, modes, missing files', async () => {
      const bytes = Buffer.from([0, 1, 2, 255, 10, 13]);
      await sandbox.writeFile(`${spec.home}/contract/bin.dat`, bytes);
      assert.deepEqual(await sandbox.readFile(`${spec.home}/contract/bin.dat`), bytes);
      await sandbox.writeFile(`${spec.home}/contract/run.sh`, '#!/bin/sh\necho ran\n', 0o755);
      assert.equal((await sandbox.exec(`${spec.home}/contract/run.sh`)).stdout.trim(), 'ran');
      assert.equal(await sandbox.readFile(`${spec.home}/contract/missing.txt`), null);
    });

    test('kill ends it', async () => {
      await sandbox.kill();
      assert.equal(await provider.connect(sandbox.id), null);
      sandbox = undefined;
    });
  });
}
