import { strict as assert } from 'node:assert';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';
import { Artifacts, describeChecks, gitHandler, MemoryArtifactStore } from '@pgege/kaboo-workspace/artifacts';

const run = promisify(execFile);
const sh = (cwd, ...args) => run('git', args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_AUTHOR_NAME: 'agent', GIT_AUTHOR_EMAIL: 'a@x', GIT_COMMITTER_NAME: 'agent', GIT_COMMITTER_EMAIL: 'a@x' } }).then(result => result.stdout.trim());

let server;
let base;
let artifacts;
let artifact;
const pushes = [];
const failChecks = { merge: false, page: false, scan: false };

before(async () => {
  artifacts = new Artifacts({
    store: new MemoryArtifactStore(),
    root: mkdtempSync(join(tmpdir(), 'kw-repos-')),
    refusedExtensions: ['png', 'jpg', 'pdf'],
    protectedPaths: ['locked.txt'],
    maxOpen: 3,
    hooks: {
      checks: async (tier, { dir }) => {
        if (tier === 'merge') return [{ name: 'build', status: failChecks.merge || readFileSync(join(dir, 'app.txt'), 'utf8').includes('BROKEN') ? 'failed' : 'passed', blocks: true }];
        if (tier === 'live') {
          return [
            { name: 'page checks', status: failChecks.page ? 'failed' : 'passed', blocks: true, overridable: true },
            { name: 'security scan', status: failChecks.scan ? 'failed' : 'passed', blocks: true },
          ];
        }
        return [{ name: 'types', status: 'passed', blocks: false }];
      },
    },
  });
  const handler = gitHandler({
    artifacts,
    authorize: async ({ token, write }) => (token === 'good' || (token === 'reader' && !write) ? { user: 'ann', context: { run: 'run-1' } } : null),
    // Like a product: start the checks in the background and answer the push at once.
    onPushed: (push, pusher, check) => {
      pushes.push({ ...push, pusher, checked: check() });
      return [`Checks started for ${push.changeRequest.branch}`];
    },
  });
  server = createServer((request, response) => handler(request, response));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  artifact = await artifacts.create('store-1', 'classic', { 'app.txt': 'hello\n', 'README.md': '# classic\n' }, 'ann');
});

after(() => server.close());

const url = (token = 'good') => `http://x:${token}@${base.slice(7)}/git/${artifact.id}.git`;
async function clone(token = 'good') {
  const dir = mkdtempSync(join(tmpdir(), 'kw-clone-'));
  await sh(dir, 'clone', '-q', url(token), '.');
  return dir;
}

test('a new artifact starts at v1 on main', async () => {
  const versions = await artifacts.versions(artifact.id);
  assert.deepEqual(versions.map(version => [version.number, version.title]), [[1, 'classic']]);
  const files = await artifacts.files(artifact.id, 'main');
  assert.equal(files['app.txt'].toString(), 'hello\n');
});

test('git over HTTP needs the product to say yes', async () => {
  await assert.rejects(clone('bad'), /403|could not read|Authentication failed/);
  const dir = await clone('reader');
  writeFileSync(join(dir, 'app.txt'), 'nope\n');
  await sh(dir, 'commit', '-qam', 'x');
  await assert.rejects(sh(dir, 'push', '-q', 'origin', 'HEAD:refs/heads/main'), /403|may not push/);
});

test('main only moves by merging; unknown branches and tags are refused', async () => {
  const dir = await clone();
  writeFileSync(join(dir, 'app.txt'), 'direct\n');
  await sh(dir, 'commit', '-qam', 'direct');
  await assert.rejects(sh(dir, 'push', '-q', 'origin', 'HEAD:main'), /main moves only by merging/);
  await assert.rejects(sh(dir, 'push', '-q', 'origin', 'HEAD:refs/heads/cr/99-made-up'), /isn't an open change request/);
  await assert.rejects(sh(dir, 'push', '-q', 'origin', 'HEAD:refs/heads/feature'), /only main and cr\/\* branches/);
});

test('a change request: push work, checks recorded, merged as one squashed version', async () => {
  const cr = await artifacts.openChangeRequest(artifact.id, 'Bolder hero!', 'ann');
  assert.equal(cr.branch, 'cr/1-bolder-hero');
  const dir = await clone();
  await sh(dir, 'checkout', '-q', cr.branch);
  writeFileSync(join(dir, 'app.txt'), 'hello, bolder\n');
  await sh(dir, 'commit', '-qam', 'wip 1');
  writeFileSync(join(dir, 'hero.txt'), 'hero\n');
  await sh(dir, 'add', '.');
  await sh(dir, 'commit', '-qm', 'wip 2');
  const pushedBefore = pushes.length;
  // The push returns with what the product says; the checks run after it.
  const pushed = await run('git', ['push', 'origin', cr.branch], { cwd: dir, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  assert.equal(pushes.length, pushedBefore + 1, pushed.stderr);
  assert.match(pushed.stderr, /remote: Checks started for cr\/1-bolder-hero/);
  assert.equal(pushes.at(-1).changeRequest.number, 1);
  assert.deepEqual(pushes.at(-1).pusher, { user: 'ann', context: { run: 'run-1' } });
  const checked = await pushes.at(-1).checked;
  assert.equal(checked.commit, pushes.at(-1).commit);
  assert.deepEqual(checked.checks.map(item => item.name), ['types']);
  assert.deepEqual(describeChecks(checked).slice(1), ['passed  types']);
  const outcome = await artifacts.merge(artifact.id, 1, 'ann');
  assert.equal(outcome.merged, true);
  assert.deepEqual([outcome.version.number, outcome.version.title, outcome.version.changeRequest], [2, 'Bolder hero!', 1]);
  const repo = artifacts.repoPath(artifact.id);
  assert.equal(await sh(repo, 'rev-list', '--count', 'main'), '2'); // two WIP commits became one
  assert.equal(await sh(repo, 'log', '-1', '--format=%s', 'main'), 'Bolder hero! (cr/1)');
  assert.equal((await artifacts.changeRequests(artifact.id, 'merged')).length, 1);
  await assert.rejects(sh(repo, 'rev-parse', '--verify', 'refs/heads/cr/1-bolder-hero'));
});

test('pictures and documents are refused on a change request', async () => {
  const cr = await artifacts.openChangeRequest(artifact.id, 'Add a photo', 'ann');
  const dir = await clone();
  await sh(dir, 'checkout', '-q', cr.branch);
  writeFileSync(join(dir, 'photo.png'), Buffer.from([137, 80, 78, 71]));
  await sh(dir, 'add', '.');
  await sh(dir, 'commit', '-qm', 'photo');
  await assert.rejects(sh(dir, 'push', '-q', 'origin', cr.branch), /photo\.png/);
  await artifacts.closeChangeRequest(artifact.id, cr.number);
});

test('the merge checks run on the combined result and can block; main stays put', async () => {
  const cr = await artifacts.openChangeRequest(artifact.id, 'Break it', 'ann');
  const dir = await clone();
  await sh(dir, 'checkout', '-q', cr.branch);
  writeFileSync(join(dir, 'app.txt'), 'BROKEN\n');
  await sh(dir, 'commit', '-qam', 'break');
  await sh(dir, 'push', '-q', 'origin', cr.branch);
  const outcome = await artifacts.merge(artifact.id, cr.number, 'ann');
  assert.deepEqual([outcome.merged, outcome.reason, outcome.items[0].name], [false, 'checks', 'build']);
  assert.equal((await artifacts.versions(artifact.id))[0].number, 2);
  await artifacts.closeChangeRequest(artifact.id, cr.number);
});

test('a conflict goes back with its files; overlaps are reported when main moves', async () => {
  const moved = [];
  artifacts.options.hooks.onMainMoved = async context => moved.push(context);
  const a = await artifacts.openChangeRequest(artifact.id, 'Copy A', 'ann');
  const b = await artifacts.openChangeRequest(artifact.id, 'Copy B', 'bob');
  for (const [cr, text] of [[a, 'A\n'], [b, 'B\n']]) {
    const dir = await clone();
    await sh(dir, 'checkout', '-q', cr.branch);
    writeFileSync(join(dir, 'app.txt'), text);
    await sh(dir, 'commit', '-qam', cr.title);
    await sh(dir, 'push', '-q', 'origin', cr.branch);
  }
  assert.equal((await artifacts.merge(artifact.id, a.number, 'ann')).merged, true);
  assert.deepEqual(moved.at(-1).overlaps.map(item => [item.changeRequest.number, item.files]), [[b.number, ['app.txt']]]);
  const conflict = await artifacts.merge(artifact.id, b.number, 'bob');
  assert.deepEqual([conflict.merged, conflict.reason, conflict.files], [false, 'conflict', ['app.txt']]);
});

test('closing keeps the work under a hidden ref; reopening restores it; the cap holds', async () => {
  const open = await artifacts.changeRequests(artifact.id, 'open');
  const cr = open[0];
  const repo = artifacts.repoPath(artifact.id);
  const head = await sh(repo, 'rev-parse', `refs/heads/${cr.branch}`);
  await artifacts.closeChangeRequest(artifact.id, cr.number);
  await assert.rejects(clone().then(dir => sh(dir, 'push', '-q', 'origin', `HEAD:refs/heads/${cr.branch}`)), /isn't an open change request/);
  await artifacts.reopenChangeRequest(artifact.id, cr.number);
  assert.equal(await sh(repo, 'rev-parse', `refs/heads/${cr.branch}`), head);
  await artifacts.openChangeRequest(artifact.id, 'two', 'ann');
  await artifacts.openChangeRequest(artifact.id, 'three', 'ann');
  await assert.rejects(artifacts.openChangeRequest(artifact.id, 'four', 'ann'), /most is 3/);
});

test('going live: checks gate it, page checks can be overridden, the scan never; rollback and switching', async () => {
  const live = await artifacts.setLive(artifact.id, 3, 'ann');
  assert.deepEqual([live.live.version, live.live.overrides], [3, []]);
  failChecks.page = true;
  await assert.rejects(artifacts.setLive(artifact.id, 2, 'ann'), /page checks failed/);
  // v2's live checks were kept, so change the commit's record by checking a fresh one: v1.
  const overridden = await artifacts.setLive(artifact.id, 1, 'ann', { override: true });
  assert.deepEqual(overridden.live.overrides, ['page checks']);
  failChecks.page = false;
  failChecks.scan = true;
  const other = await artifacts.duplicate(artifact.id, 'summer', 'ann');
  await assert.rejects(artifacts.setLive(other.id, 1, 'ann', { override: true }), /security scan failed/);
  failChecks.scan = false;
  assert.equal((await artifacts.getLive('store-1')).artifactId, artifact.id);
  await assert.rejects(artifacts.setLive(artifact.id, 9, 'ann'), /no v9/);
});

test('the GraphQL module: generated commands for change requests, merging and going live', async () => {
  const { buildSchema, graphql } = await import('graphql');
  const { ARTIFACTS_SDL, artifactsResolvers } = await import('@pgege/kaboo-workspace/artifacts');
  const { generateManifest, loadSchema, checkDocs } = await import('@pgege/kaboo-workspace/manifest');
  const sdl = `type Query { _: Boolean } type Mutation { _: Boolean }\n${ARTIFACTS_SDL}`;
  const paths = generateManifest(loadSchema(sdl), { tool: 'eos', exclude: ['_'] }).commands.map(command => command.path.join(' '));
  assert.deepEqual(paths.filter(path => /change-requests|live|artifact/.test(path)).sort(), [
    'artifact-files save', 'artifact-settings', 'artifact-settings update', 'artifact-versions check', 'artifacts create', 'artifacts duplicate', 'artifacts get', 'artifacts list', 'artifacts rename', 'change-requests close', 'change-requests merge', 'change-requests open', 'change-requests reopen', 'live-version', 'live-versions set',
  ]);
  assert.deepEqual(checkDocs(loadSchema(sdl), { exclude: ['_'] }).problems, []);
  const resolvers = artifactsResolvers({ artifacts, store: artifacts.options.store, ownerOf: () => 'store-1', userOf: () => 'ann', can: action => action !== 'override', gitUrl: id => `https://git.example/${id}.git` });
  const flat = Object.fromEntries(Object.entries({ ...resolvers.Query, ...resolvers.Mutation }).map(([key, fn]) => [key, (args, context) => fn(null, args, context)]));
  const ask = source => graphql({ schema: buildSchema(sdl), source, rootValue: flat, contextValue: {} }).then(result => JSON.parse(JSON.stringify(result)));
  const listed = await ask('{ artifacts { name gitUrl versions { number } changeRequests(status: "open") { number } } liveVersion { version artifact { name } } }');
  assert.equal(listed.data.artifacts[0].name, 'classic');
  assert.match(listed.data.artifacts[0].gitUrl, /^https:\/\/git\.example\//);
  assert.equal(listed.data.liveVersion.artifact.name, 'classic');
  const opened = await ask(`mutation { openChangeRequest(artifactId: "${artifact.id}", title: "Too many") { number } }`);
  assert.match(opened.errors[0].message, /most is 3/);
  const refused = await ask(`mutation { setLiveVersion(artifactId: "${artifact.id}", version: 1, override: true) { version } }`);
  assert.match(refused.errors[0].message, /publish past failed checks/);
  assert.equal((await ask('{ artifact(id: "nope") { name } }')).data.artifact, null);
});

test('preview pictures on any screen: the kinds at their usual sizes, or any width and height in range', async () => {
  const { buildSchema, graphql } = await import('graphql');
  const { ARTIFACTS_SDL, artifactsResolvers } = await import('@pgege/kaboo-workspace/artifacts');
  const sdl = ARTIFACTS_SDL.replace(/extend type/g, 'type');
  const asked = [];
  const resolvers = artifactsResolvers({
    artifacts,
    store: artifacts.options.store,
    ownerOf: () => 'store-1',
    userOf: () => 'ann',
    gitUrl: id => `https://git.example/${id}.git`,
    screenshot: async (_, commit, path, screen) => (asked.push(screen), `data:image/jpeg;base64,${Buffer.from(`${path} ${screen.width}x${screen.height}`).toString('base64')}`),
  });
  const flat = Object.fromEntries(Object.entries({ ...resolvers.Query, ...resolvers.Mutation }).map(([key, fn]) => [key, (args, context) => fn(null, args, context)]));
  const ask = source => graphql({ schema: buildSchema(sdl), source, rootValue: flat, contextValue: {} }).then(result => JSON.parse(JSON.stringify(result)));
  const shot = fields => ask(`{ previewScreenshot(artifactId: "${artifact.id}", revision: "v1", ${fields}) { device width height } }`);
  assert.deepEqual((await shot('device: "tablet"')).data.previewScreenshot, { device: 'tablet', width: 834, height: 1194 });
  assert.deepEqual((await shot('device: "wide"')).data.previewScreenshot, { device: 'wide', width: 1920, height: 1080 });
  assert.deepEqual((await shot('device: "phone", width: 360')).data.previewScreenshot, { device: 'phone', width: 360, height: 844 });
  assert.deepEqual((await shot('width: 1440, height: 2000')).data.previewScreenshot, { device: 'desktop', width: 1440, height: 2000 });
  assert.match((await shot('device: "watch"')).errors[0].message, /no watch screen: use phone, tablet, laptop, desktop, wide/);
  assert.match((await shot('width: 100')).errors[0].message, /320 to 2560 pixels wide/);
  assert.deepEqual(asked.at(-1), { device: 'desktop', width: 1440, height: 2000 });
});

test('files, trees and diffs at any revision; saved edits commit to a change request like a push', async () => {
  const mine = await artifacts.create('store-2', 'edits', { 'app.txt': 'one\n', 'docs/a.md': 'A\n' }, 'ann');
  const cr = await artifacts.openChangeRequest(mine.id, 'Edit the text', 'ann');
  const saved = await artifacts.commitFiles(mine.id, cr.number, [{ path: 'app.txt', content: 'two\n' }, { path: 'docs/a.md', content: null }, { path: 'new.txt', content: 'n\n' }], 'Edit the text', 'ann');
  assert.match(saved.commit, /^[0-9a-f]{40}$/);
  assert.equal((await artifacts.file(mine.id, `cr/${cr.number}`, 'app.txt')).toString(), 'two\n');
  assert.equal((await artifacts.file(mine.id, 'v1', 'app.txt')).toString(), 'one\n');
  assert.equal(await artifacts.file(mine.id, 'main', 'nope.txt'), null);
  assert.deepEqual((await artifacts.tree(mine.id, `cr/${cr.number}`)).map(file => file.path).sort(), ['app.txt', 'new.txt']);
  assert.deepEqual(
    (await artifacts.diff(mine.id, 'v1', `cr/${cr.number}`)).sort((a, b) => a.path.localeCompare(b.path)),
    [{ path: 'app.txt', status: 'M' }, { path: 'docs/a.md', status: 'D' }, { path: 'new.txt', status: 'A' }],
  );
  await assert.rejects(artifacts.commitFiles(mine.id, cr.number, [{ path: 'logo.png', content: 'x' }], 'A picture', 'ann'), /can't be in this repository/);
  await assert.rejects(artifacts.commitFiles(mine.id, cr.number, [{ path: '../escape', content: 'x' }], 'Escape', 'ann'), /isn't a file path/);
  await assert.rejects(artifacts.resolve(mine.id, 'v9'), /No v9/);
  const merged = await artifacts.merge(mine.id, cr.number, 'ann');
  assert.equal(merged.merged, true);
  assert.equal((await artifacts.file(mine.id, `cr/${cr.number}`, 'app.txt')).toString(), 'two\n');
  assert.equal((await artifacts.rename(mine.id, 'Edited')).name, 'Edited');
  assert.ok((await artifacts.liveChecks(mine.id, 2)).some(item => item.name === 'security scan'));
});

test('the GraphQL module: files, diffs, saving edits into a new change request, checks and previews', async () => {
  const { buildSchema, graphql } = await import('graphql');
  const { ARTIFACTS_SDL, artifactsResolvers } = await import('@pgege/kaboo-workspace/artifacts');
  const sdl = `type Query { _: Boolean } type Mutation { _: Boolean }\n${ARTIFACTS_SDL}`;
  const mine = await artifacts.create('store-3', 'gql', { 'app.txt': 'one\n' }, 'ann');
  const resolvers = artifactsResolvers({
    artifacts,
    store: artifacts.options.store,
    ownerOf: () => 'store-3',
    userOf: () => 'ann',
    gitUrl: id => `https://git.example/${id}.git`,
    previewUrl: (_, commit) => `https://preview.example/${commit.slice(0, 7)}/`,
    starterFiles: async () => ({ 'app.txt': 'starter\n' }),
  });
  const flat = Object.fromEntries(Object.entries({ ...resolvers.Query, ...resolvers.Mutation }).map(([key, fn]) => [key, (args, context) => fn(null, args, context)]));
  const ask = source => graphql({ schema: buildSchema(sdl), source, rootValue: flat, contextValue: {} }).then(result => JSON.parse(JSON.stringify(result)));
  const saved = await ask(`mutation { saveArtifactFiles(artifactId: "${mine.id}", message: "Warmer copy", files: [{ path: "app.txt", content: "two\\n" }]) { number title head checks { name status } previewUrl } }`);
  assert.equal(saved.errors, undefined, JSON.stringify(saved.errors));
  const cr = saved.data.saveArtifactFiles;
  assert.equal(cr.title, 'Warmer copy');
  assert.equal(cr.checks[0].name, 'types');
  assert.equal(cr.previewUrl, `https://preview.example/${cr.head.slice(0, 7)}/`);
  const read = await ask(`{ artifact(id: "${mine.id}") { files(revision: "cr/${cr.number}") { path size } file(revision: "cr/${cr.number}", path: "app.txt") diff(from: "main", to: "cr/${cr.number}") { path status } versions { number checks(tier: "merge") { name } } } }`);
  assert.deepEqual(read.data.artifact.files, [{ path: 'app.txt', size: 4 }]);
  assert.equal(read.data.artifact.file, 'two\n');
  assert.deepEqual(read.data.artifact.diff, [{ path: 'app.txt', status: 'M' }]);
  const created = await ask('mutation { createArtifact(name: "Fresh") { name versions { number } files { path } } }');
  assert.deepEqual(created.data.createArtifact, { name: 'Fresh', versions: [{ number: 1 }], files: [{ path: 'app.txt', size: undefined }].map(({ path }) => ({ path })) });
  const checked = await ask(`mutation { checkArtifactVersion(artifactId: "${mine.id}", version: 1) { name status overridable } }`);
  assert.deepEqual(checked.data.checkArtifactVersion.map(item => item.name), ['page checks', 'security scan']);
});

test('checkouts at the same time don\'t collide (each has its own index)', async () => {
  const mine = await artifacts.create('store-4', 'parallel', { 'a.txt': 'a\n', 'b.txt': 'b\n' }, 'ann');
  const results = await Promise.all(Array.from({ length: 8 }, () => artifacts.files(mine.id, 'main')));
  for (const files of results) assert.deepEqual(Object.keys(files).sort(), ['a.txt', 'b.txt']);
});

test('protected files are kept: pushes and saved edits that change them are refused', async () => {
  const mine = await artifacts.create('store-5', 'locked', { 'locked.txt': 'keep\n', 'free.txt': 'free\n' }, 'ann');
  const cr = await artifacts.openChangeRequest(mine.id, 'Try the lock', 'ann');
  await assert.rejects(artifacts.commitFiles(mine.id, cr.number, [{ path: 'locked.txt', content: 'changed\n' }], 'Change it', 'ann'), /kept as it is/);
  const dir = mkdtempSync(join(tmpdir(), 'kw-clone-'));
  await sh(dir, 'clone', '-q', `http://x:good@${base.slice(7)}/git/${mine.id}.git`, '.');
  await sh(dir, 'checkout', '-q', cr.branch);
  writeFileSync(join(dir, 'locked.txt'), 'changed\n');
  await sh(dir, 'commit', '-qam', 'touch the lock');
  await assert.rejects(sh(dir, 'push', '-q', 'origin', cr.branch), /kept as they are/);
  writeFileSync(join(dir, 'locked.txt'), 'keep\n');
  writeFileSync(join(dir, 'free.txt'), 'changed\n');
  await sh(dir, 'commit', '-qam', 'leave the lock alone');
  await sh(dir, 'push', '-q', 'origin', cr.branch);
});

test('auto-publish: off by default; on, a merged version of the live artifact goes live only when its live checks pass', async () => {
  const mine = await artifacts.create('store-6', 'auto', { 'app.txt': 'one\n' }, 'ann');
  await artifacts.setLive(mine.id, 1, 'ann');
  const change = async (text, title) => {
    const cr = await artifacts.openChangeRequest(mine.id, title, 'ann');
    await artifacts.commitFiles(mine.id, cr.number, [{ path: 'app.txt', content: text }], title, 'ann');
    return artifacts.merge(mine.id, cr.number, 'ann');
  };
  const manual = await change('two\n', 'Off by default');
  assert.equal(manual.published, null);
  assert.equal((await artifacts.getLive('store-6')).version, 1);
  await artifacts.setSettings('store-6', { autoPublish: true });
  const auto = await change('three\n', 'Auto');
  assert.equal(auto.published.live, true);
  assert.equal((await artifacts.getLive('store-6')).version, 3);
  failChecks.page = true;
  try {
    const blocked = await change('four\n', 'Blocked');
    assert.equal(blocked.published.live, false);
    assert.ok(blocked.published.items.some(item => item.name === 'page checks' && item.status === 'failed'));
    assert.equal((await artifacts.getLive('store-6')).version, 3, 'never published past a failed check');
  } finally {
    failChecks.page = false;
  }
});
