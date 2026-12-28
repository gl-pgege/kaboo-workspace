// Builds the toolkit as one standalone executable (Node's single executable applications) for this machine's
// platform and architecture: build/kaboo-workspace-toolkit-<platform>-<arch>. The release workflow runs it on
// Linux x64 and Linux arm64 and attaches the results to the GitHub release; sandbox images download them.
import { execFileSync } from 'node:child_process';
import { copyFileSync, chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { build } from 'esbuild';

const require = createRequire(import.meta.url);
const root = join(import.meta.dirname, '..');
const out = join(root, 'build');
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const name = `kaboo-workspace-toolkit-${process.platform}-${process.arch}`;
mkdirSync(out, { recursive: true });

await build({
  entryPoints: [join(root, 'src/toolkit/main.ts')],
  outfile: join(out, 'toolkit.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  define: { 'process.env.KABOO_WORKSPACE_VERSION': JSON.stringify(version) },
});

const seaConfig = join(out, 'sea-config.json');
const blob = join(out, 'toolkit.blob');
writeFileSync(seaConfig, JSON.stringify({ main: join(out, 'toolkit.cjs'), output: blob, disableExperimentalSEAWarning: true }));
execFileSync(process.execPath, ['--experimental-sea-config', seaConfig], { stdio: 'inherit' });

const binary = join(out, name);
copyFileSync(process.execPath, binary);
if (process.platform === 'darwin') execFileSync('codesign', ['--remove-signature', binary]);
execFileSync(
  process.execPath,
  [
    require.resolve('postject/dist/cli.js'),
    binary,
    'NODE_SEA_BLOB',
    blob,
    '--sentinel-fuse',
    'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
    ...(process.platform === 'darwin' ? ['--macho-segment-name', 'NODE_SEA'] : []),
  ],
  { stdio: 'inherit' },
);
if (process.platform === 'darwin') execFileSync('codesign', ['--sign', '-', binary]);
chmodSync(binary, 0o755);

const printed = execFileSync(binary, ['--version'], { encoding: 'utf8' }).trim();
if (printed !== version) throw new Error(`The built toolkit printed ${printed}, expected ${version}`);
console.log(`Built ${binary} (${version})`);
