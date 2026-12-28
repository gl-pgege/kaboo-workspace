import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { generateManifest, loadSchema } from '@pgege/kaboo-workspace/manifest';
import { analyse, parseShell, PYTHON_ANALYSER } from '@pgege/kaboo-workspace/server';

const manifest = generateManifest(loadSchema(readFileSync(new URL('./fixtures/shop.graphql', import.meta.url), 'utf8')), { tool: 'eos' });

function options(files = {}) {
  return {
    manifest,
    tools: ['eos'],
    cwd: '/home/agent',
    readFile: async path => files[path] ?? null,
    analysePython: async source => JSON.parse(execFileSync('python3', ['-c', PYTHON_ANALYSER], { input: source, encoding: 'utf8' })),
  };
}
const summary = analysis => analysis.invocations.map(item => `${item.command.path.join(' ')}${item.repeated ? ' (repeated)' : ''}`);

test('the shell reader finds commands through pipes, lists, substitutions, loops and heredocs', () => {
  const commands = parseShell(`A=1 eos products list --all | jq -r .id > out.txt && echo "done $(date)"\nfor x in a b; do eos products get --id "$x"; done\npython3 - <<'EOF' | sort\nprint("hi")\nEOF\necho after`);
  assert.deepEqual(commands.map(command => command.words.map(word => word.text).join(' ')), ['eos products list --all', 'jq -r .id', 'echo done $(date)', 'eos products get --id $x', 'python3 -', 'sort', 'echo after']);
  assert.equal(commands[3].inLoop, true);
  assert.equal(commands[3].words[4].dynamic, true);
  assert.deepEqual(commands[4].heredocs, ['print("hi")']);
  assert.deepEqual(commands[2].nested, ['date']);
});

test('reads and changes in a pipeline and a loop', async () => {
  const analysis = await analyse(`for id in $(eos products list -q); do eos products update --input "{\\"id\\":\\"$id\\",\\"price\\":1}"; done`, options());
  assert.deepEqual(summary(analysis), ['products list', 'products update (repeated)']);
  assert.deepEqual(analysis.unresolved, []);
});

test('a Python script it runs: subprocess in a loop, with literal flags', async () => {
  const files = {
    '/home/agent/work/reprice.py': 'import subprocess, json\nfor p in rows:\n    subprocess.run(["eos", "products", "update", "--input", json.dumps(p)])\nsubprocess.run(["eos", "products", "update-many", "--from", "work/changes.jsonl"], check=True)\n',
  };
  const analysis = await analyse('python3 work/reprice.py', options(files));
  assert.deepEqual(summary(analysis), ['products update (repeated)', 'products update-many']);
  assert.equal(analysis.invocations[1].flags.from, 'work/changes.jsonl');
  assert.ok(analysis.scripts['/home/agent/work/reprice.py']);
});

test('Python in a heredoc, os.system and bash -c', async () => {
  const analysis = await analyse(`python3 - <<'EOF'\nimport os\nos.system("eos orders refund --id 1")\nEOF\nbash -c "eos products update --input '{}'"`, options());
  assert.deepEqual(summary(analysis), ['orders refund', 'products update']);
});

test('shell scripts it runs, and recipe reads', async () => {
  const analysis = await analyse('cat /skills/change-prices/SKILL.md && ./work/apply.sh', options({ '/home/agent/work/apply.sh': '#!/bin/bash\neos products update-many --from work/c.jsonl\n' }));
  assert.deepEqual(summary(analysis), ['products update-many']);
  assert.deepEqual(analysis.skills, ['change-prices']);
});

test('anything not written literally is unresolved, so the run is refused', async () => {
  assert.equal((await analyse('noun=products; eos $noun update', options())).unresolved.length, 1);
  assert.equal((await analyse(`python3 -c 'import os; v="x"; os.system(f"eos {v} delete")'`, options())).unresolved.length, 1);
  assert.equal((await analyse('node work/run.js', options({ '/home/agent/work/run.js': 'exec("eos products delete --id 1")' }))).unresolved.length, 1);
  assert.equal((await analyse('eval "$CMD"', options())).unresolved.length, 1);
});

test('reads only, help and search are not changes', async () => {
  const analysis = await analyse('eos products list --json | jq length; eos search refund; eos products update --help', options());
  assert.deepEqual(analysis.invocations.map(item => item.command.effect), ['read']);
});

test('api mutation counts as a change', async () => {
  const analysis = await analyse(`eos api mutation -f work/m.graphql`, options());
  assert.equal(analysis.invocations[0].command.effect, 'change');
});
