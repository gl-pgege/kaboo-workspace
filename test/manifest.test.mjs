import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { checkDocs, generateManifest, loadSchema } from '@pgege/kaboo-workspace/manifest';

const sdl = readFileSync(new URL('./fixtures/shop.graphql', import.meta.url), 'utf8');
const schema = loadSchema(sdl);
const byOp = manifest => Object.fromEntries(manifest.commands.map(command => [command.operation, command]));

test('command words follow the operation names, deterministically', () => {
  const commands = byOp(generateManifest(schema, { tool: 'eos' }));
  assert.deepEqual(commands.products.path, ['products', 'list']);
  assert.deepEqual(commands.product.path, ['products', 'get']);
  assert.deepEqual(commands.me.path, ['me']);
  assert.deepEqual(commands.updateProduct.path, ['products', 'update']);
  assert.deepEqual(commands.updateProducts.path, ['products', 'update-many']);
  assert.deepEqual(commands.refundOrder.path, ['orders', 'refund']);
  assert.deepEqual(commands.addFile.path, ['files', 'add']);
});

test('effects: queries read, mutations change, @effect overrides', () => {
  const commands = byOp(generateManifest(schema, { tool: 'eos' }));
  assert.equal(commands.products.effect, 'read');
  assert.equal(commands.updateProduct.effect, 'change');
  assert.equal(commands.shootPreview.effect, 'read');
});

test('arguments become flags with types, defaults and requiredness', () => {
  const { products, addFile, updateProduct } = byOp(generateManifest(schema, { tool: 'eos' }));
  assert.deepEqual(products.args.map(arg => [arg.flag, arg.type, arg.required, arg.defaultValue]), [['take', 'Int', false, '25'], ['skip', 'Int', false, '0']]);
  assert.equal(updateProduct.args[0].required, true);
  assert.equal(addFile.args.find(arg => arg.name === 'file').upload, true);
});

test('paged results, default selections and downloads', () => {
  const { products, product, fileCopy, shootPreview } = byOp(generateManifest(schema, { tool: 'eos' }));
  assert.deepEqual(products.paginated, { items: 'items', total: 'totalItems' });
  assert.equal(products.selection, 'items { id name price tags } totalItems');
  assert.equal(product.selection, 'id name price tags');
  assert.equal(fileCopy.download, 'url');
  assert.equal(shootPreview.download, 'screenshot');
});

test('the overlay renames, describes, excludes and sets fields', () => {
  const overlay = {
    operations: {
      refundOrder: { command: 'orders refund-payment', description: 'Refund an order.', fields: 'ok', args: { amount: { description: 'Cents; the whole order when left out.' } } },
      me: { exclude: true },
    },
  };
  const commands = byOp(generateManifest(schema, { tool: 'eos', overlay, exclude: ['fileCopy'] }));
  assert.deepEqual(commands.refundOrder.path, ['orders', 'refund-payment']);
  assert.equal(commands.refundOrder.description, 'Refund an order.');
  assert.equal(commands.refundOrder.selection, 'ok');
  assert.equal(commands.me, undefined);
  assert.equal(commands.fileCopy, undefined);
  assert.equal(byOp(generateManifest(schema, { tool: 'eos', overlay: { exclude: ['refundOrder'] } })).refundOrder, undefined);
  assert.ok(!checkDocs(schema, { overlay: { exclude: ['refundOrder'] } }).problems.some(problem => problem.where.includes('refundOrder')));
  assert.match(commands.updateProduct.examples[0], /^eos products update --input <UpdateProductInput>$/);
});

test('deprecated operations and input fields are left out of commands and the docs check', () => {
  const manifest = generateManifest(loadSchema(sdl), { tool: 'eos' });
  assert.ok(!manifest.commands.some(command => command.operation === 'oldCustomers'));
  assert.ok(!checkDocs(loadSchema(sdl), {}).problems.some(problem => /oldCustomers|legacy/.test(problem.where)));
});

test('docs-check finds what is undocumented, and the overlay fixes it', () => {
  const report = checkDocs(schema);
  const where = report.problems.map(problem => `${problem.where} ${problem.message}`);
  assert.ok(where.includes('Query.me has no description'));
  assert.ok(where.includes('Mutation.refundOrder(id) has no description'));
  assert.ok(where.some(line => line.startsWith('Mutation.refundOrder(amount) is optional')));
  assert.ok(where.includes('Mutation.addFile(note) has no description'));
  assert.ok(where.includes('UpdateProductInput.slug has no description'));
  const fixed = checkDocs(schema, {
    overlay: {
      operations: {
        me: { description: 'Who is signed in.' },
        refundOrder: { description: 'Refund an order.', args: { id: { description: 'The order.' }, amount: { description: 'Cents; the whole order when left out.' } } },
        addFile: { args: { note: { description: 'Shown with the file; none when left out.' } } },
      },
      inputs: { UpdateProductInput: { slug: 'A new address; unchanged when left out.' } },
    },
  });
  assert.deepEqual(fixed.problems, []);
});

test('the kaboo-workspace command writes a manifest and fails docs-check', () => {
  const cli = new URL('../dist/manifest/cli.js', import.meta.url).pathname;
  const schemaPath = new URL('./fixtures/shop.graphql', import.meta.url).pathname;
  const manifest = JSON.parse(execFileSync(process.execPath, [cli, 'manifest', '--schema', schemaPath, '--tool', 'eos'], { encoding: 'utf8' }));
  assert.equal(manifest.tool, 'eos');
  assert.equal(manifest.commands.length, 12);
  assert.throws(() => execFileSync(process.execPath, [cli, 'docs-check', '--schema', schemaPath], { encoding: 'utf8' }), error => error.status === 1);
});

test('naming: linked nouns, verbs on their own, and bulk plurals', async () => {
  const { commandPath } = await import('@pgege/kaboo-workspace/manifest');
  assert.deepEqual(commandPath('assignAssetsToChannel', 'mutation', false, false), ['assets', 'assign-to-channel']);
  assert.deepEqual(commandPath('removePromotionsFromChannel', 'mutation', false, false), ['promotions', 'remove-from-channel']);
  assert.deepEqual(commandPath('search', 'query', true, false), ['search']);
  assert.deepEqual(commandPath('createCustomerAddress', 'mutation', false, false), ['customer-addresses', 'create']);
  assert.deepEqual(commandPath('saveAssistantFileAsAsset', 'mutation', false, false), ['assistant-files', 'save-as-asset']);
  assert.deepEqual(commandPath('rollBackStudioDeployment', 'mutation', false, false), ['studio-deployments', 'roll-back']);
  assert.deepEqual(commandPath('deployStudioDesign', 'mutation', false, false), ['studio-designs', 'deploy']);
  const countries = loadSchema('type Query { a: Int } type Mutation { "x" deleteCountry(id: ID!): Int "y" deleteCountries(ids: [ID!]!): Int }');
  const commands = byOp(generateManifest(countries, { tool: 'eos' }));
  assert.deepEqual(commands.deleteCountry.path, ['countries', 'delete']);
  assert.deepEqual(commands.deleteCountries.path, ['countries', 'delete-many']);
});

test('overlay patterns describe generated families; exact entries win', () => {
  const sdl = `input ProductSortParameter { name: String createdAt: String }
input ProductFilterParameter { name: String _and: [ProductFilterParameter!] }
input ProductListOptions { take: Int skip: Int sort: ProductSortParameter filter: ProductFilterParameter }
type Query { "Products." products(options: ProductListOptions): Int "Orders." orders(options: ProductListOptions): Int }`;
  const overlay = {
    inputs: { ProductSortParameter: { name: 'Sort by the product name.' } },
    patterns: {
      inputs: [
        { type: '*SortParameter', field: '*', description: 'Sort by {field}: ASC or DESC.' },
        { type: '*FilterParameter', field: '_and', description: 'Every one of these filters must match.' },
        { type: '*FilterParameter', field: '*', description: 'Only items whose {field} matches this filter.' },
        { type: '*ListOptions', field: '*', description: 'Paging option {field}.' },
      ],
      args: [{ operation: '*', arg: 'options', description: 'Paging, sorting and filtering for {operation}; the first page when left out.' }],
    },
  };
  assert.deepEqual(checkDocs(loadSchema(sdl), { overlay }).problems, []);
  const manifest = generateManifest(loadSchema(sdl), { tool: 'eos', overlay });
  assert.equal(manifest.commands.find(command => command.operation === 'orders').args[0].description, 'Paging, sorting and filtering for orders; the first page when left out.');
});
