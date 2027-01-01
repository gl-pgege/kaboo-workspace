import { strict as assert } from 'node:assert';
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildSchema, graphql } from 'graphql';
import { parseSkill, SkillLibrary, SKILLS_SDL, skillsResolvers, syncSkills } from '@pgege/kaboo-workspace/skills';
import { LocalProvider } from './fixtures/local-computer.mjs';

const root = new URL('./fixtures/skills', import.meta.url).pathname;

test('loads Agent Skills folders, with audiences from metadata and every file listed', () => {
  const library = SkillLibrary.load(root);
  assert.deepEqual(library.skills.map(skill => [skill.name, skill.audiences, skill.files]), [
    ['change-prices', ['merchant'], ['SKILL.md', 'references/tax.md']],
    ['greet-shoppers', [], ['SKILL.md']],
  ]);
  assert.match(library.get('change-prices').body, /^# Change prices/);
  assert.equal(library.get('change-prices').metadata.title, 'Change prices');
  assert.deepEqual(library.get('greet-shoppers').metadata, {});
});

test('audiences: a skill without audiences is for everyone', () => {
  const library = SkillLibrary.load(root);
  assert.deepEqual(library.for('shopper').map(skill => skill.name), ['greet-shoppers']);
  assert.deepEqual(library.for('merchant').map(skill => skill.name), ['change-prices', 'greet-shoppers']);
  assert.equal(library.get('change-prices', 'shopper'), undefined);
  assert.match(library.catalog('merchant'), /cat \/skills\/<name>\/SKILL\.md[\s\S]*- change-prices: Use for changing prices/);
  assert.deepEqual(library.search('prices', 'merchant').map(skill => skill.name), ['change-prices']);
});

test('invalid skills are refused with the reason', () => {
  assert.throws(() => parseSkill('/x/wrong-name', '---\nname: other\ndescription: d\n---\n'), /must match its folder/);
  assert.throws(() => parseSkill('/x/a', '---\nname: a\n---\n'), /description is 1 to 1024/);
  assert.throws(() => parseSkill('/x/Bad', '---\nname: Bad\ndescription: d\n---\n'), /lowercase/);
  const empty = mkdtempSync(join(tmpdir(), 'kw-skills-'));
  mkdirSync(join(empty, 'no-file'));
  assert.throws(() => SkillLibrary.load(empty), /has no SKILL\.md/);
});

test('the bundle has a version that changes only when the files do', () => {
  const library = SkillLibrary.load(root);
  const one = library.bundle('merchant');
  assert.deepEqual(one.files.map(file => file.path), ['change-prices/SKILL.md', 'change-prices/references/tax.md', 'greet-shoppers/SKILL.md']);
  assert.equal(library.bundle('merchant').version, one.version);
  assert.notEqual(library.bundle('shopper').version, one.version);
});

test('syncing writes the skills once, read-only, and again only when they change', async () => {
  const written = [];
  const files = new Map();
  const sandbox = {
    id: 's',
    readFile: async path => files.get(path) ?? null,
    writeFile: async (path, data) => {
      written.push(path);
      files.set(path, Buffer.from(data));
    },
    exec: async command => {
      // Emulate the swap: move the staged files into place.
      const staging = /mv '([^']+)' '([^']+)'/.exec(command);
      if (staging) for (const [path, data] of [...files]) if (path.startsWith(`${staging[1]}/`)) files.set(path.replace(staging[1], staging[2]), data);
      return { exitCode: 0, stdout: '', stderr: '', timedOut: false, command };
    },
  };
  const library = SkillLibrary.load(root);
  const first = await syncSkills(sandbox, library, { audience: 'merchant' });
  assert.equal(first.changed, true);
  assert.ok(written.some(path => path.endsWith('change-prices/references/tax.md')));
  const count = written.length;
  assert.equal((await syncSkills(sandbox, library, { audience: 'merchant' })).changed, false);
  assert.equal(written.length, count);
  // The same, from a bundle another service sent.
  assert.equal((await syncSkills(sandbox, library.bundle('merchant'))).changed, false);
  assert.equal((await syncSkills(sandbox, { version: 'other', files: [{ path: 'x/SKILL.md', data: Buffer.from('x') }] })).changed, true);
});

test('syncing again after the skills change replaces the read-only copy, on a real computer', async () => {
  const base = new URL('../.test-computers/', import.meta.url).pathname;
  mkdirSync(base, { recursive: true });
  const computer = await new LocalProvider(realpathSync(mkdtempSync(join(base, 'skills-'))), '/usr/bin').create({ key: 'chat' });
  const folder = '/tmp/skills';
  await syncSkills(computer, { version: 'one', files: [{ path: 'a/SKILL.md', data: Buffer.from('first') }, { path: 'gone/SKILL.md', data: Buffer.from('old') }] }, { folder });
  const locked = await computer.exec(`touch ${folder}/a/new 2>&1; echo $?`);
  assert.match(locked.stdout, /Permission denied/, 'the copy is read-only');
  const second = await syncSkills(computer, { version: 'two', files: [{ path: 'a/SKILL.md', data: Buffer.from('second') }] }, { folder });
  assert.equal(second.changed, true);
  assert.equal((await computer.readFile(`${folder}/a/SKILL.md`)).toString(), 'second');
  assert.equal(await computer.readFile(`${folder}/gone/SKILL.md`), null, 'removed skills disappear');
  await computer.exec(`chmod -R u+w ${folder}`);
});

test('the GraphQL module lists, searches, shows and records uses, by audience', async () => {
  const library = SkillLibrary.load(root);
  const used = [];
  const schema = buildSchema(`type Query { _: Boolean } type Mutation { _: Boolean }\n${SKILLS_SDL}`);
  const resolvers = skillsResolvers({ library, audienceOf: context => context.audience, recordUse: async name => used.push(name) });
  const rootValue = { ...resolvers.Query, ...resolvers.Mutation };
  const run = (source, audience) =>
    graphql({ schema, source, contextValue: { audience }, rootValue: Object.fromEntries(Object.entries(rootValue).map(([key, fn]) => [key, (args, context) => fn(null, args, context)])) }).then(result => JSON.parse(JSON.stringify(result)));
  assert.deepEqual((await run('{ skills { name } }', 'shopper')).data.skills, [{ name: 'greet-shoppers' }]);
  assert.deepEqual((await run('{ skills(search: "prices") { name files } }', 'merchant')).data.skills, [{ name: 'change-prices', files: ['SKILL.md', 'references/tax.md'] }]);
  assert.equal((await run('{ skill(name: "change-prices") { name } }', 'shopper')).data.skill, null);
  assert.equal((await run('mutation { recordSkillUse(name: "change-prices") }', 'merchant')).data.recordSkillUse, true);
  assert.deepEqual(used, ['change-prices']);
  assert.match((await run('mutation { recordSkillUse(name: "nope") }', 'merchant')).errors[0].message, /No skill/);
});
