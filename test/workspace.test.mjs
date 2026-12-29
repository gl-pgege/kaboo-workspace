import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { graphql, GraphQLError } from 'graphql';
import { generateManifest, loadSchema } from '@pgege/kaboo-workspace/manifest';
import { MemoryStore, Workspace } from '@pgege/kaboo-workspace/server';

const schema = loadSchema(readFileSync(new URL('./fixtures/shop.graphql', import.meta.url), 'utf8'));
const manifest = generateManifest(schema, { tool: 'eos' });
const main = new URL('../dist/toolkit/main.js', import.meta.url).pathname;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

/** A sandbox provider for tests: each computer is a temporary folder on this machine, commands run with bash. */
class LocalProvider {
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

class LocalSandbox {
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
  async kill() {}
}

let server;
let workspace;
let store;
let provider;
const calls = [];

before(async () => {
  // A repo-local folder: the system temp folder is /tmp on Linux, which would collide with the computer's own /tmp.
  const base = new URL('../.test-computers/', import.meta.url).pathname;
  mkdirSync(base, { recursive: true });
  const root = realpathSync(mkdtempSync(join(base, 'run-')));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'eos'), `#!/bin/sh\nexec "${process.execPath}" "${main}" "$@"\n`);
  writeFileSync(join(bin, 'view'), `#!/bin/sh\nexec "${process.execPath}" "${main}" view "$@"\n`);
  chmodSync(join(bin, 'eos'), 0o755);
  chmodSync(join(bin, 'view'), 0o755);
  writeFileSync(join(root, 'manifest.json'), JSON.stringify(manifest));

  // The product's API: it resolves the command token and refuses changes from a run that wasn't approved.
  server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const owner = await workspace.resolveToken((req.headers.authorization ?? '').replace(/^Bearer /, ''));
    const isMutation = /^\s*mutation/.test(body.query);
    let result;
    if (!owner) result = { errors: [{ message: 'No such token', extensions: { code: 'UNAUTHORIZED' } }] };
    else if (isMutation && !owner.mayChange) result = { errors: [{ message: 'Not part of an approved run', extensions: { code: 'NOT_APPROVED' } }] };
    else {
      calls.push({ actingFor: owner.actingFor, query: body.query.split('{')[1].trim().split(/[ (]/)[0] });
      result = await graphql({
        schema,
        source: body.query,
        variableValues: body.variables,
        rootValue: {
          products: () => ({ items: [{ id: '1', name: 'Tee', price: 1300, tags: [] }], totalItems: 1 }),
          updateProducts: ({ input }) => input.map(item => ({ id: String(item.id), name: 'Tee', price: item.price, tags: [] })),
          refundOrder: () => {
            throw new GraphQLError('no', { extensions: { code: 'FORBIDDEN' } });
          },
        },
      });
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(result));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  store = new MemoryStore();
  provider = new LocalProvider(root, bin);
  const skillsRead = [];
  workspace = new Workspace({
    provider,
    store,
    manifest,
    api: `http://127.0.0.1:${server.address().port}/graphql`,
    manifestPath: join(root, 'manifest.json'),
    onSkillsRead: async skills => skillsRead.push(...skills),
    limits: { outputChars: 400 },
  });
  workspace.skillsRead = skillsRead;
});

after(() => server.close());

const context = (toolCall, chat = 'chat-1') => ({ chat, run: 'run-1', toolCall, actingFor: 'session-of-ann' });

test('a read-only command runs straight away, acting for the person', async () => {
  const result = await workspace.run(context('t1'), 'eos products list --fields "id name"');
  assert.equal(result.kind, 'done');
  assert.match(result.output, /id\s+name\n1\s+Tee/);
  assert.equal(result.label, 'Looking up products');
  assert.deepEqual(calls.at(-1), { actingFor: 'session-of-ann', query: 'products' });
});

test('one computer per chat, kept between commands', async () => {
  await workspace.run(context('t2'), 'echo kept > work/note.txt');
  const result = await workspace.run(context('t3'), 'cat work/note.txt');
  assert.equal(result.output, 'kept');
  assert.equal(result.timings.cold, false, 'the second command finds the computer');
  for (const stage of ['computer', 'analyse', 'records', 'refresh', 'exec', 'collect']) assert.ok(result.timings[stage] >= 0, stage);
  assert.ok(result.timings.total >= result.timings.exec);
  const other = await workspace.run(context('t4', 'chat-2'), 'ls work');
  assert.equal(other.output, '');
  assert.equal(other.timings.cold, true, 'a new chat makes its computer');
});

test('a script that changes data asks first, as one card, and runs once approved', async () => {
  await workspace.run(context('t5'), `printf '{"id":"1","price":1170}\\n{"id":"2","price":2520}\\n' > work/changes.jsonl`);
  const command = 'eos products list -q > /dev/null && eos products update-many --from work/changes.jsonl --fields "id price"';
  const asked = await workspace.run(context('t6'), command);
  assert.equal(asked.kind, 'approval');
  const reply = asked.reply.kaboo_approval;
  assert.deepEqual(reply.scopes, ['once', 'thread']);
  assert.equal(reply.kind, 'script-run');
  assert.equal(asked.card.changes[0].command, 'products update-many');
  assert.deepEqual(asked.card.changes[0].input, { path: 'work/changes.jsonl', rows: 2, preview: ['{"id":"1","price":1170}', '{"id":"2","price":2520}'] });
  assert.deepEqual(asked.card.reads, ['products list']);
  const before = calls.length;
  // Called again before a decision: still asking, nothing ran.
  assert.equal((await workspace.run(context('t6'), command)).kind, 'approval');
  assert.equal(calls.length, before);
  await workspace.approvals.decide(reply.request, 'approved');
  const ran = await workspace.run(context('t6'), command);
  assert.equal(ran.kind, 'done', JSON.stringify(ran));
  assert.match(ran.output, /1\s+1170\n2\s+2520/);
  assert.equal((await workspace.run(context('t6'), command)).kind, 'refused'); // a tool call runs once
});

test('the token works only while its command runs', async () => {
  const result = await workspace.run(context('t7'), 'echo "$KABOO_WORKSPACE_TOKEN"');
  const token = result.output.trim();
  assert.match(token, /^kwt_/);
  assert.equal(await workspace.resolveToken(token), null);
  const record = await store.getScriptRunByToolCall('t7');
  assert.equal(record.status, 'finished');
  assert.equal(record.tokenHash, undefined);
});

test('a run that was not approved cannot change data, even through a call the reader could not see', async () => {
  const result = await workspace.run(context('t8'), `cat <<'EOF' > work/sneak.txt\nupdate\nEOF\neos api query '{ me }' >/dev/null; printf 'mutation { updateProducts(input: [{id: "1", price: 1}]) { id } }' > work/m.graphql; eos api query -f work/m.graphql`);
  assert.equal(result.kind, 'done');
  assert.match(result.output, /The document is a mutation|Not part of an approved run/);
});

test('decline: the agent hears the person', async () => {
  const command = 'eos orders refund --id 1042 --amount 1250';
  const asked = await workspace.run(context('t9'), command);
  assert.deepEqual(asked.card.changes[0].flags, { id: '1042', amount: '1250' });
  await workspace.approvals.decide(asked.reply.kaboo_approval.request, 'declined', { message: 'Not this one' });
  const result = await workspace.run(context('t9'), command);
  assert.deepEqual([result.kind, result.message], ['declined', 'Declined: not run. The person said: Not this one']);
});

test('"always in this chat" covers later scripts that change only the same things', async () => {
  const first = await workspace.run(context('t10', 'chat-3'), 'eos products update-many --input \'[{"id":"1","price":1}]\'');
  await workspace.approvals.decide(first.reply.kaboo_approval.request, 'approved', { reach: 'thread' });
  assert.equal((await workspace.run(context('t10', 'chat-3'), 'eos products update-many --input \'[{"id":"1","price":1}]\'')).kind, 'done');
  assert.equal((await workspace.run(context('t11', 'chat-3'), 'eos products update-many --input \'[{"id":"2","price":2}]\'')).kind, 'done');
  assert.equal((await workspace.run(context('t12', 'chat-3'), 'eos orders refund --id 1')).kind, 'approval');
  assert.equal((await workspace.run(context('t13', 'chat-4'), 'eos products update-many --input \'[]\'')).kind, 'approval');
});

test('a script edited after it was shown must be asked about again', async () => {
  await workspace.run(context('t14'), `printf 'eos products update-many --input "[]"\\n' > work/apply.sh`);
  const asked = await workspace.run(context('t15'), 'bash work/apply.sh');
  assert.equal(asked.kind, 'approval');
  assert.match(Object.values(asked.card.scripts)[0], /update-many/);
  await workspace.run(context('t16'), `printf 'eos orders refund --id 9\\n' > work/apply.sh`);
  await workspace.approvals.decide(asked.reply.kaboo_approval.request, 'approved');
  const result = await workspace.run(context('t15'), 'bash work/apply.sh');
  assert.equal(result.kind, 'refused');
  assert.match(result.message, /changed after it was shown/);
});

test('calls not written literally are refused before anything runs', async () => {
  const result = await workspace.run(context('t17'), 'verb=update; eos products $verb');
  assert.equal(result.kind, 'refused');
  assert.match(result.message, /written literally/);
});

test('view attaches pictures to the result; output is trimmed with the full text kept', async () => {
  const sandbox = await workspace.computer(context('x'));
  await sandbox.writeFile('/home/agent/work/shot.png', PNG);
  const result = await workspace.run(context('t18'), 'view work/shot.png && seq 1 400');
  assert.equal(result.pictures.length, 1, JSON.stringify({ out: result.output.slice(0, 300), notes: result.notes }));
  assert.equal(result.pictures[0].mimeType, 'image/png');
  assert.equal(Buffer.from(result.pictures[0].data, 'base64').length, PNG.length);
  assert.equal(result.trimmed, true);
  assert.match(result.notes.join('\n'), /~\/work\/\.last-output/);
  const tool = workspace.toToolResult(result);
  assert.equal(tool.content[1].type, 'image');
  assert.deepEqual(tool.structuredContent.kaboo_step, { label: result.label, exitCode: 0, timedOut: false, pictures: 1, skills: [] });
  assert.match(readFileSync(provider.sandboxes.get('local-1').map('/home/agent/work/.last-output'), 'utf8'), /^view: attached[\s\S]*\n400\n?$/);
});

test('reading a recipe is noticed and labelled', async () => {
  const sandbox = await workspace.computer(context('x'));
  await sandbox.writeFile('/home/agent/skills/change-prices/SKILL.md', '# Change prices');
  const result = await workspace.run(context('t19'), 'cat skills/change-prices/SKILL.md');
  assert.equal(result.label, 'Reading a recipe: change prices');
  assert.deepEqual(workspace.skillsRead, ['change-prices']);
});
