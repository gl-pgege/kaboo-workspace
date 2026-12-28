import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

test('every entry point loads and reports the package version', async () => {
  for (const entry of ['', '/server', '/approvals', '/artifacts', '/skills', '/manifest']) {
    const mod = await import(`@pgege/kaboo-workspace${entry}`);
    assert.equal(mod.VERSION, version, `@pgege/kaboo-workspace${entry}`);
  }
});

test('the kaboo-workspace command prints its version', () => {
  const printed = execFileSync(process.execPath, [new URL('../dist/manifest/cli.js', import.meta.url).pathname, '--version'], { encoding: 'utf8' });
  assert.equal(printed.trim(), version);
});
