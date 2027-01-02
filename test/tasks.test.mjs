import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { generateManifest, loadSchema } from '@pgege/kaboo-workspace/manifest';
import { analyse, MemoryStore, Tasks, tasksHandler, Workspace } from '@pgege/kaboo-workspace/server';
import { LocalProvider, linkToolkit } from './fixtures/local-computer.mjs';

const schema = loadSchema(readFileSync(new URL('./fixtures/shop.graphql', import.meta.url), 'utf8'));
const manifest = generateManifest(schema, { tool: 'eos' });
const main = new URL('../dist/toolkit/main.js', import.meta.url).pathname;
const owner = { chat: 'chat-1', run: 'run-1', toolCall: 'call-1', actingFor: 'ann' };

/** Resolves with the next task the product is told has ended. */
function nextFinished(finished) {
  return new Promise(resolve => finished.waiters.push(resolve));
}

test('a task ends exactly once, and a start with a running task\'s key joins it', async () => {
  const ended = [];
  const tasks = new Tasks({ store: new MemoryStore(), onFinished: task => ended.push(task) });
  const first = await tasks.start(owner, { kind: 'checks', label: 'Checking draft 3', key: 'design-1:abc' });
  const again = await tasks.start(owner, { kind: 'checks', label: 'Checking draft 3', key: 'design-1:abc' });
  assert.equal(first.joined, false);
  assert.equal(again.joined, true);
  assert.equal(again.task.id, first.task.id);
  assert.equal(first.task.number, 1);
  assert.ok(await tasks.finish(first.task.id, { status: 'passed', summary: 'All passed' }));
  assert.equal(await tasks.finish(first.task.id, { status: 'failed' }), null);
  assert.deepEqual(ended.map(task => task.status), ['passed']);
  const next = await tasks.start(owner, { kind: 'checks', label: 'Checking draft 3', key: 'design-1:abc' });
  assert.equal(next.joined, false, 'the key is free once its task ended');
  assert.equal(next.task.number, 2);
});

test('work that throws ends as couldn\'t run; a failed delivery is made by the next one that succeeds', async () => {
  const store = new MemoryStore();
  const delivered = [];
  let reachable = false;
  const tasks = new Tasks({
    store,
    onFinished: task => {
      if (!reachable) throw new Error('the product is down');
      delivered.push(task.number);
    },
    onError: () => undefined,
  });
  const { task } = await tasks.start(owner, { kind: 'checks', label: 'Broken' });
  const ended = await tasks.perform(task, async () => {
    throw new Error('no sandbox');
  });
  assert.equal(ended.status, 'couldnt');
  assert.match(ended.summary, /no sandbox/);
  assert.deepEqual(delivered, []);
  assert.equal((await store.undeliveredTasks()).length, 1);
  reachable = true;
  const second = await tasks.start(owner, { kind: 'checks', label: 'Fine' });
  await tasks.finish(second.task.id, { status: 'passed' });
  assert.deepEqual(delivered, [2, 1]);
  assert.equal((await store.undeliveredTasks()).length, 0);
});

test('after a restart: undelivered ends are delivered, and running server work runs again', async () => {
  const store = new MemoryStore();
  const before = new Tasks({ store, onFinished: () => { throw new Error('down'); }, onError: () => undefined });
  const lost = await before.start(owner, { kind: 'checks', label: 'Checks', subject: { commit: 'abc' } });
  const command = await before.start(owner, { kind: 'command', label: 'npm ci', scriptRun: 'run-x' });
  const undelivered = await before.start(owner, { kind: 'checks', label: 'Done before the restart' });
  await before.finish(undelivered.task.id, { status: 'passed' });

  const delivered = [];
  const after = new Tasks({ store, onFinished: task => delivered.push([task.number, task.status]) });
  await after.recover(task => (task.kind === 'checks' ? async () => ({ status: 'passed', summary: `Checked ${task.subject.commit}` }) : null));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(delivered, [[3, 'passed'], [1, 'passed']]);
  assert.equal((await store.getTaskById(command.task.id)).status, 'running', 'a command reports its own end');
  assert.equal((await store.getTaskById(lost.task.id)).summary, 'Checked abc');
});

test('tasks start is read through: what it runs is checked like any command', async () => {
  const read = command => analyse(command, { manifest, tools: ['eos'], cwd: '/home/agent', readFile: async () => null, analysePython: async () => [] });
  const change = await read(`tasks start --label "Repricing" -- eos products update --input '{"id":"1","price":1200}'`);
  assert.deepEqual(change.invocations.map(item => item.command.effect), ['change']);
  const viaShell = await read(`tasks start --label x -- sh -c 'eos products update --input "{}"'`);
  assert.deepEqual(viaShell.invocations.map(item => item.command.effect), ['change']);
  const hidden = await read('tasks start -- $TOOL products update');
  assert.equal(hidden.invocations.length, 0);
  const listing = await read('tasks output 3 | grep eos');
  assert.equal(listing.invocations.length, 0, 'other tasks actions run nothing');
});

let server;
let workspace;
let provider;
let sharedTasks;
const finished = { waiters: [], all: [] };
const warnings = [];

before(async () => {
  const base = new URL('../.test-computers/', import.meta.url).pathname;
  mkdirSync(base, { recursive: true });
  const root = realpathSync(mkdtempSync(join(base, 'tasks-')));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  linkToolkit(bin, main);
  writeFileSync(join(root, 'manifest.json'), JSON.stringify(manifest));
  const store = new MemoryStore();
  const tasks = new Tasks({
    store,
    onFinished: task => {
      finished.all.push(task);
      finished.waiters.shift()?.(task);
    },
  });
  sharedTasks = tasks;
  let handle = () => undefined;
  server = createServer((request, response) => handle(request, response));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  provider = new LocalProvider(root, bin);
  workspace = new Workspace({
    provider,
    store,
    manifest,
    api: `http://127.0.0.1:${server.address().port}/graphql`,
    service: `http://127.0.0.1:${server.address().port}`,
    manifestPath: join(root, 'manifest.json'),
    tasks,
    onWarning: message => warnings.push(message),
  });
  handle = tasksHandler(workspace);
});

after(() => server.close());

test('tasks start returns at once; the command reports its own end, with its output kept for tasks output', async () => {
  const done = nextFinished(finished);
  const started = await workspace.run(owner, `mkdir -p ~/work/site && cd ~/work/site && tasks start --label "Counting" -- sh -c 'pwd; echo one; echo two'`);
  assert.equal(started.kind, 'done');
  assert.match(started.output, /^task 1 started · Counting$/m);
  assert.match(started.output, /^Its result is delivered by itself when it ends: don't wait or poll for it\. `tasks output 1` shows what it has printed so far\.$/m);
  const task = await done;
  assert.deepEqual([task.number, task.status, task.exitCode, task.summary], [1, 'passed', 0, 'Finished: two']);
  const sandbox = [...provider.sandboxes.values()][0];
  assert.equal(sandbox.awake[0], true, 'kept awake while it ran');
  assert.equal(sandbox.awake.at(-1), false, 'back to idle once nothing runs');
  const output = await workspace.run({ ...owner, toolCall: 'call-2' }, 'tasks output 1 | tail -2');
  assert.equal(output.output, 'one\ntwo');
  const ranIn = await workspace.run({ ...owner, toolCall: 'call-3' }, 'tasks output 1 | head -1');
  assert.match(ranIn.output, /\/home\/agent\/work\/site$/, 'it ran in the folder tasks start was called from');
  const listed = await workspace.run({ ...owner, toolCall: 'call-4' }, 'tasks -q; tasks show 1 --json');
  assert.match(listed.output, /^1$/m);
  assert.equal(JSON.parse(listed.output.slice(listed.output.indexOf('{'))).status, 'passed');
});

test('a failing background command ends failed, with its last line', async () => {
  const done = nextFinished(finished);
  await workspace.run({ ...owner, toolCall: 'call-5' }, `tasks start -- sh -c 'echo "Error: no such file" >&2; exit 3'`);
  const task = await done;
  assert.deepEqual([task.status, task.exitCode, task.summary], ['failed', 3, 'Exit 3: Error: no such file']);
});

test('a change in the background asks first, as part of the command that starts it', async () => {
  const asked = await workspace.run({ ...owner, toolCall: 'call-6' }, `tasks start -- eos products update --input '{"id":"1","price":1200}'`);
  assert.equal(asked.kind, 'approval');
});

test('tasks stop ends a background command and everything it started', async () => {
  const done = nextFinished(finished);
  const started = await workspace.run({ ...owner, toolCall: 'call-7' }, `tasks start --label "Sleeping" -- sh -c 'sleep 30 & sleep 30'`);
  const number = /task (\d+) started/.exec(started.output)[1];
  const stopped = await workspace.run({ ...owner, toolCall: 'call-8' }, `tasks stop ${number}`);
  assert.equal(stopped.output, `task ${number} stopped`);
  const task = await done;
  assert.deepEqual([String(task.number), task.status], [number, 'stopped']);
  const again = await workspace.run({ ...owner, toolCall: 'call-9' }, `tasks stop ${number}`);
  assert.match(again.output, /already ended \(stopped\)/);
});

test('a command whose caller gave up keeps running and becomes a task', async () => {
  const done = nextFinished(finished);
  const caller = new AbortController();
  const result = workspace.run({ ...owner, toolCall: 'call-10' }, 'sleep 1; echo late', undefined, caller.signal);
  setTimeout(() => caller.abort(), 200);
  await result;
  const task = await done;
  assert.deepEqual([task.kind, task.status, task.summary], ['command', 'passed', 'Finished: late']);
  const output = await workspace.run({ ...owner, toolCall: 'call-11' }, `tasks output ${task.number}`);
  assert.equal(output.output, 'late');
});

test('a provider refusing to keep the computer awake never stops the work', async () => {
  const sandbox = [...provider.sandboxes.values()][0];
  const keepAwake = sandbox.keepAwake;
  sandbox.keepAwake = async () => {
    throw new Error('timeout over the cluster limit');
  };
  try {
    const done = nextFinished(finished);
    await workspace.run({ ...owner, toolCall: 'call-12' }, `tasks start -- echo still-ran`);
    const task = await done;
    assert.deepEqual([task.status, task.summary], ['passed', 'Finished: still-ran']);
    assert.ok(warnings.some(message => /keep the computer awake: timeout over the cluster limit/.test(message)), warnings.join('\n'));
  } finally {
    sandbox.keepAwake = keepAwake;
  }
});

test('stopping a chat ends every task without delivering any end', async () => {
  const ended = [];
  const store = new MemoryStore();
  const tasks = new Tasks({ store, onFinished: task => ended.push(task) });
  const checks = await tasks.start(owner, { kind: 'checks', label: 'Checking draft 3' });
  const other = await tasks.start({ ...owner, chat: 'chat-2' }, { kind: 'checks', label: 'Elsewhere' });
  const stopped = await tasks.stopAll(owner.chat);
  assert.deepEqual(stopped.map(task => [task.id, task.status]), [[checks.task.id, 'stopped']]);
  // Work that finishes later finds its task ended and delivers nothing.
  assert.equal(await tasks.finish(checks.task.id, { status: 'passed' }), null);
  assert.deepEqual(ended, []);
  assert.deepEqual(await store.undeliveredTasks(), []);
  assert.equal((await tasks.list('chat-2', { running: true }))[0].id, other.task.id);
});

test('stopChat kills the chat\'s commands, and a command whose caller gave up after the stop never becomes a task', async () => {
  const chat = { ...owner, chat: 'chat-stop' };
  const started = await workspace.run({ ...chat, toolCall: 'stop-1' }, `tasks start --label "Sleeping" -- sh -c 'sleep 30'`);
  const number = Number(/task (\d+) started/.exec(started.output)[1]);
  const caller = new AbortController();
  const foreground = workspace.run({ ...chat, toolCall: 'stop-2' }, 'sleep 1; echo late', undefined, caller.signal);
  await new Promise(resolve => setTimeout(resolve, 200));
  const before = finished.all.length;

  const stopped = await workspace.stopChat(chat.chat);
  caller.abort();
  await foreground;

  assert.deepEqual(stopped.map(task => [task.number, task.status]), [[number, 'stopped']]);
  const listed = await sharedTasks.list(chat.chat);
  assert.deepEqual(listed.map(task => task.status), ['stopped']);
  assert.equal(finished.all.length, before, 'no stopped task is delivered');
});

test('stopChat kills a command still running in the foreground, with what it started', { skip: process.platform !== 'linux' && 'finds processes in /proc (computers are Linux)' }, async () => {
  const chat = { ...owner, chat: 'chat-stop-foreground' };
  const marker = join(realpathSync(mkdtempSync(join(new URL('../.test-computers/', import.meta.url).pathname, 'marker-'))), 'done');
  const began = Date.now();
  const foreground = workspace.run({ ...chat, toolCall: 'fg-1' }, `sh -c 'sleep 20 && touch ${marker}'`);
  await new Promise(resolve => setTimeout(resolve, 500));

  await workspace.stopChat(chat.chat);
  const result = await foreground;

  assert.ok(Date.now() - began < 10_000, 'the command ended when the chat stopped');
  assert.notEqual(result.exitCode, 0);
  assert.throws(() => readFileSync(marker), 'it never got to its next step');
});

test('tasks outside a command the workspace runs are refused', async () => {
  const response = await fetch(`http://127.0.0.1:${server.address().port}/tasks`, { headers: { authorization: 'Bearer nope' } });
  assert.equal(response.status, 401);
});
