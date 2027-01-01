import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { graphql, GraphQLError } from 'graphql';
import { generateManifest, loadSchema } from '@pgege/kaboo-workspace/manifest';

const sdl = readFileSync(new URL('./fixtures/shop.graphql', import.meta.url), 'utf8');
const schema = loadSchema(sdl);
const main = new URL('../dist/toolkit/main.js', import.meta.url).pathname;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const products = Array.from({ length: 250 }, (_, i) => ({ id: String(i + 1), name: `Product ${i + 1}`, price: 1000 + i, tags: i % 2 ? ['odd'] : [], variants: [] }));

let server;
let base;
let home;
let manifestPath;
const seen = { auth: [], uploads: [], options: [] };

const root = {
  products: ({ take = 25, skip = 0 }) => ({ items: products.slice(skip, skip + take), totalItems: products.length }),
  product: ({ id }) => products.find(item => item.id === id) ?? null,
  me: () => 'tester',
  customers: ({ options = {} }) => {
    seen.options.push(options);
    const all = Array.from({ length: 130 }, (_, i) => ({ id: String(i + 1), name: `Customer ${i + 1}` }));
    const skip = options.skip ?? 0;
    return { items: all.slice(skip, skip + (options.take ?? 25)), totalItems: all.length };
  },
  fileCopy: ({ id }) => ({ id, name: 'menu.png', url: '/files/menu.png' }),
  updateProduct: ({ input }) => ({ ...products.find(item => item.id === input.id), ...input }),
  page: () => ({ outline: 'heading Welcome', shots: [{ url: `data:image/png;base64,${Buffer.from('shot one').toString('base64')}` }, { url: `data:image/png;base64,${Buffer.from('shot two').toString('base64')}` }] }),
  chart: () => ({ url: `data:image/png;base64,${Buffer.from('fake png').toString('base64')}` }),
  renameProduct: ({ id, name }) =>
    name === 'taken' ? { __typename: 'NameTaken', errorCode: 'NAME_TAKEN', message: 'Another product has that name' } : { __typename: 'Product', ...products.find(item => item.id === id), name },
  updateProducts: ({ input }) => input.map(change => ({ ...products.find(item => item.id === String(change.id)), ...change })),
  addFile: ({ note }) => ({ id: '91', name: `added${note ? `-${note}` : ''}.png`, url: '/files/menu.png' }),
  shootPreview: () => ({ id: 'p1', screenshot: '/files/shot.png' }),
  refundOrder: () => {
    throw new GraphQLError('Refunds need the owner', { extensions: { code: 'FORBIDDEN' } });
  },
};

before(async () => {
  server = createServer(async (req, res) => {
    seen.auth.push(req.headers.authorization ?? null);
    if (req.url?.startsWith('/files/')) {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(PNG);
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    let body;
    if ((req.headers['content-type'] ?? '').startsWith('multipart/form-data')) {
      const form = await new Request('http://x', { method: 'POST', headers: { 'content-type': req.headers['content-type'] }, body: raw }).formData();
      body = JSON.parse(form.get('operations'));
      const map = JSON.parse(form.get('map'));
      // What an upload-aware server does: put each file where the map says, in place of the null.
      for (const key of Object.keys(map)) {
        const file = form.get(key);
        seen.uploads.push({ name: file.name, bytes: (await file.arrayBuffer()).byteLength, to: map[key] });
        for (const target of map[key]) body.variables[target.replace(/^variables\./, '')] = file.name;
      }
    } else body = JSON.parse(raw.toString('utf8'));
    const result = await graphql({ schema, source: body.query, variableValues: body.variables, rootValue: root });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(result));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  home = mkdtempSync(join(tmpdir(), 'kw-toolkit-'));
  manifestPath = join(home, 'manifest.json');
  writeFileSync(manifestPath, JSON.stringify(generateManifest(schema, { tool: 'eos', overlay: { operations: { page: { download: 'shots.url' } } } })));
});

after(() => server.close());

// Asynchronous on purpose: the fake API runs in this process, so a blocking spawn would never get its answers.
function eos(args, extra = {}) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [main, ...args], {
      cwd: home,
      env: { ...process.env, HOME: home, KABOO_WORKSPACE_API: `${base}/graphql`, KABOO_WORKSPACE_MANIFEST: manifestPath, KABOO_WORKSPACE_TOKEN: 'ct_test', ...extra.env },
    });
    let out = '';
    let err = '';
    child.stdout.on('data', chunk => (out += chunk));
    child.stderr.on('data', chunk => (err += chunk));
    child.on('close', code => resolve({ code, out: out.trim(), err: err.trim() }));
    child.stdin.end(extra.input ?? '');
  });
}

test('help, groups, one command, and search come from the manifest', async () => {
  assert.match((await eos([])).out, /^eos: 13 commands/);
  assert.match((await eos(['products'])).out, /✎ products update/);
  const help = (await eos(['products', 'list', '--help'])).out;
  assert.match(help, /--take  \(Int, default 25\)  How many to return\./);
  assert.match(help, /--all \[--limit N\]/);
  assert.match((await eos(['search', 'change', 'product'])).out, /eos products update/);
});

test('a list prints a short table and says when there are more pages', async () => {
  const { code, out } = (await eos(['products', 'list', '--take', '3']));
  assert.equal(code, 0);
  assert.match(out.split('\n')[0], /^id\s+name\s+price\s+tags$/);
  assert.match(out, /\(3 of 250; --all for every page\)/);
});

test('--all pages through everything, --limit caps it, --jsonl and --fields shape it', async () => {
  const all = (await eos(['products', 'list', '--all', '--jsonl', '--fields', 'id name'])).out.split('\n');
  assert.equal(all.length, 250);
  assert.deepEqual(JSON.parse(all[249]), { id: '250', name: 'Product 250' });
  assert.equal((await eos(['products', 'list', '--all', '--limit', '120', '--jsonl'])).out.split('\n').length, 120);
});

test('one item prints as fields; -q prints ids', async () => {
  assert.match((await eos(['products', 'get', '--id', '7'])).out, /^id:\s+7\nname:\s+Product 7/);
  assert.equal((await eos(['products', 'list', '--take', '2', '-q'])).out, '1\n2');
});

test('--from fills a list argument in one call', async () => {
  const file = join(home, 'changes.jsonl');
  writeFileSync(file, '{"id":"1","price":900}\n{"id":"2","price":950}\n');
  const out = (await eos(['products', 'update-many', '--from', file, '--json'])).out;
  assert.deepEqual(JSON.parse(out).map(item => [item.id, item.price]), [['1', 900], ['2', 950]]);
  const csv = join(home, 'changes.csv');
  writeFileSync(csv, 'id,price\n3,700\n');
  assert.match((await eos(['products', 'update-many', '--from', csv, '--fields', 'id'])).out, /3/);
});

test('input objects take JSON or @file', async () => {
  assert.match((await eos(['products', 'update', '--input', '{"id":"5","price":1}'])).out, /price:\s+1/);
  writeFileSync(join(home, 'one.json'), '{"id":"6","price":2}');
  assert.match((await eos(['products', 'update', '--input', `@${join(home, 'one.json')}`])).out, /price:\s+2/);
});

test('usage mistakes exit 2 with a helpful message', async () => {
  const missing = (await eos(['products', 'update']));
  assert.equal(missing.code, 2);
  assert.match(missing.err, /Missing --input <UpdateProductInput>/);
  const unknown = (await eos(['products', 'list', '--colour', 'red']));
  assert.equal(unknown.code, 2);
  assert.match(unknown.err, /Unknown flag --colour/);
  assert.match((await eos(['prodcts', 'list'])).err, /Try: eos search prodcts list/);
});

test('a refusal from the service exits 3; the token is sent', async () => {
  const refused = (await eos(['orders', 'refund', '--id', '1']));
  assert.equal(refused.code, 3);
  assert.match(refused.err, /Refunds need the owner/);
  assert.ok(seen.auth.includes('Bearer ct_test'));
});

test('downloads: a product file goes to files/<id>-<name>, read-only; other output to work/<group>/', async () => {
  const copy = (await eos(['file-copies', 'get', '--id', '88']));
  assert.equal(copy.code, 0, copy.err);
  const path = join(home, 'files', '88-menu.png');
  assert.match(copy.out, new RegExp(`^saved ${path}`));
  assert.equal(statSync(path).mode & 0o777, 0o444);
  assert.equal((await eos(['file-copies', 'get', '--id', '88', '-q'])).out, path);
  const shot = (await eos(['shoot-preview', '--path', '/products/tee', '-q'])).out;
  assert.equal(shot, join(home, 'work', 'shoot-preview', 'products-tee-p1.png'));
  assert.equal((await eos(['shoot-preview', '--path', '/', '--out', join(home, 'work', 'before.png'), '-q'])).out, join(home, 'work', 'before.png'));
});

test('uploads go as a GraphQL multipart request', async () => {
  const file = join(home, 'logo.png');
  writeFileSync(file, PNG);
  const out = (await eos(['files', 'add', '--file', file, '--note', 'logo', '-q'])).out;
  assert.equal(out, join(home, 'files', '91-added-logo.png'));
  assert.deepEqual(seen.uploads.at(-1), { name: 'logo.png', bytes: PNG.length, to: ['variables.file'] });
});

test('list shortcuts fold into options: --take, --skip, --sort, --filter; --all pages through options', async () => {
  const out = (await eos(['customers', 'list', '--take', '2', '--skip', '5', '--sort', 'name:desc', '--filter', '{"name":{"contains":"1"}}', '-q'])).out;
  assert.equal(out, '6\n7');
  assert.deepEqual(seen.options.at(-1), { take: 2, skip: 5, sort: { name: 'DESC' }, filter: { name: { contains: '1' } } });
  assert.equal((await eos(['customers', 'list', '--all', '--jsonl'])).out.split('\n').length, 130);
  assert.match((await eos(['customers', 'list', '--help'])).out, /--take N --skip N --sort/);
  assert.equal((await eos(['customers', 'list', '--sort', 'name:sideways'])).code, 2);
});

test('--version works under any name; a missing manifest says so', async () => {
  assert.equal((await eos(['--version'])).out, 'dev');
  const missing = await eos(['products', 'list'], { env: { KABOO_WORKSPACE_MANIFEST: '/nope/manifest.json' } });
  assert.equal(missing.code, 1);
  assert.match(missing.err, /no command manifest yet/);
});

test('a union result: fragments per member, chosen fields on the result type, an error member exits 1', async () => {
  const renamed = await eos(['products', 'rename', '--id', '1', '--name', 'Grey tote', '--fields', 'id name', '--json']);
  assert.equal(renamed.code, 0, renamed.err);
  assert.equal(JSON.parse(renamed.out).name, 'Grey tote');
  const taken = await eos(['products', 'rename', '--id', '1', '--name', 'taken']);
  assert.equal(taken.code, 1);
  assert.match(taken.err, /NAME_TAKEN: Another product has that name/);
});

test('--fields expands an object field to its own fields', async () => {
  const listed = await eos(['products', 'list', '--fields', 'id brand', '--jsonl']);
  assert.equal(listed.code, 0, listed.err);
  assert.ok('brand' in JSON.parse(listed.out.split('\n')[0]));
});

test('a data: URL result is saved like a download, with its type as the extension', async () => {
  const saved = await eos(['chart', '-q']);
  assert.equal(saved.code, 0, saved.err);
  assert.match(saved.out, /\.png$/);
  assert.equal(readFileSync(saved.out.trim(), 'utf8'), 'fake png');
});

test('a nested download (shots.url) saves each picture and shows the rest of the result', async () => {
  const shown = await eos(['page', '--fields', 'outline shots { url }']);
  assert.equal(shown.code, 0, shown.err);
  assert.match(shown.out, /heading Welcome/);
  assert.equal((shown.out.match(/saved .*\.png/g) ?? []).length, 2);
});

test('api runs any document', async () => {
  assert.deepEqual(JSON.parse((await eos(['api', 'query', '{ me }'])).out), { me: 'tester' });
  assert.equal((await eos(['api', 'mutation', 'query { me }'])).code, 2);
});

test('view records pictures for the server and skips everything else; paths also come from stdin', async () => {
  const list = join(home, 'view.txt');
  writeFileSync(join(home, 'a.png'), PNG);
  writeFileSync(join(home, 'notes.pdf'), 'x');
  const result = (await eos(['view', join(home, 'a.png'), join(home, 'notes.pdf'), join(home, 'missing.png')], { env: { KABOO_WORKSPACE_VIEW: list } }));
  assert.equal(result.code, 0);
  assert.match(result.out, /view: attached .*a\.png/);
  assert.match(result.out, /skipped .*notes\.pdf \(not a picture/);
  assert.match(result.out, /skipped .*missing\.png \(not found\)/);
  (await eos(['view'], { env: { KABOO_WORKSPACE_VIEW: list }, input: `${join(home, 'a.png')}\n` }));
  assert.deepEqual(readFileSync(list, 'utf8').trim().split('\n'), [join(home, 'a.png'), join(home, 'a.png')]);
  assert.equal((await eos(['view', join(home, 'a.png')], { env: { KABOO_WORKSPACE_VIEW: '' } })).code, 1);
});

test('view waits for a slow command before the pipe', async () => {
  const list = join(home, 'view-slow.txt');
  writeFileSync(join(home, 'b.png'), PNG);
  const viewer = spawn(process.execPath, [main, 'view'], { cwd: home, env: { ...process.env, HOME: home, KABOO_WORKSPACE_VIEW: list, KABOO_WORKSPACE_MANIFEST: manifestPath } });
  let out = '';
  viewer.stdout.on('data', chunk => (out += chunk));
  const done = new Promise(resolve => viewer.on('close', resolve));
  await new Promise(resolve => setTimeout(resolve, 800));
  viewer.stdin.end(`${join(home, 'b.png')}\n`);
  assert.equal(await done, 0);
  assert.match(out, /view: attached .*b\.png/);
});

test('git credential helper answers with the command token', async () => {
  assert.equal((await eos(['git-credential', 'get'], { input: 'protocol=https\nhost=git.example\n\n' })).out, 'username=x-token\npassword=ct_test');
  assert.equal((await eos(['git-credential', 'store'])).out, '');
});

test('with raw GraphQL turned off, api is refused with a pointer to the commands, and help leaves it out', async () => {
  const closed = join(home, 'manifest-closed.json');
  writeFileSync(closed, JSON.stringify(generateManifest(schema, { tool: 'eos', rawApi: false })));
  const refused = await eos(['api', 'query', '{ me }'], { env: { KABOO_WORKSPACE_MANIFEST: closed } });
  assert.notEqual(refused.code, 0);
  assert.match(refused.err, /runs commands, not raw GraphQL/);
  assert.match(refused.err, /eos search <words>/);
  const help = await eos([], { env: { KABOO_WORKSPACE_MANIFEST: closed } });
  assert.doesNotMatch(help.out, /api query\|mutation/);
  const open = await eos(['api', 'query', '{ me }']);
  assert.equal(open.code, 0);
});

test('a flag followed by a short flag is true, and the short flag still counts', async () => {
  const { parse } = await import('../dist/toolkit/runner.js');
  const parsed = parse(['products', 'list', '--full-page', '-q']);
  assert.deepEqual(parsed.flags.get('full-page'), ['true']);
  assert.deepEqual(parsed.flags.get('q'), ['true']);
  assert.deepEqual(parse(['x', '--name', 'Tee']).flags.get('name'), ['Tee']);
});
