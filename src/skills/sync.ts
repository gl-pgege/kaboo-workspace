import { posix } from 'node:path';
import type { Sandbox } from '../server/sandbox';
import type { SkillLibrary } from './library';

/** An audience's skills as files, with a version that changes when they do. */
export interface SkillBundle {
  files: Array<{ path: string; data: Buffer }>;
  version: string;
}

/**
 * Puts an audience's skills into a computer, read-only, at `folder` (default /skills). It writes only when the
 * skills changed since the last sync (a version file records what's there), so calling it before every command is
 * cheap. Skills that were removed disappear.
 *
 * The skills come from a local `SkillLibrary` (with an audience), or as a bundle another service sent
 * (`SkillLibrary.bundle(audience)`, or the same shape over HTTP with base64 data decoded to Buffers).
 */
export async function syncSkills(sandbox: Sandbox, source: SkillLibrary | SkillBundle, options: { audience?: string; folder?: string } = {}): Promise<{ changed: boolean; version: string }> {
  const folder = options.folder ?? '/skills';
  const { files, version } = 'bundle' in source ? source.bundle(options.audience) : source;
  const marker = posix.join(folder, '.version');
  const current = (await sandbox.readFile(marker))?.toString('utf8').trim();
  if (current === version) return { changed: false, version };
  const staging = `${folder}.next-${version}`;
  await sandbox.exec(`rm -rf ${quote(staging)} && mkdir -p ${quote(staging)}`);
  for (const file of files) await sandbox.writeFile(posix.join(staging, file.path), file.data);
  await sandbox.writeFile(posix.join(staging, '.version'), version);
  // Swap the folder in whole, then make it read-only: a copy of the product's skills, not the agent's to edit. The old
  // copy is read-only too (its folders included, so nothing in them can be removed): it's made writable to go.
  const swap = `{ [ ! -e ${quote(folder)} ] || chmod -R u+w ${quote(folder)}; } && rm -rf ${quote(folder)} && mv ${quote(staging)} ${quote(folder)} && chmod -R a-w ${quote(folder)}`;
  const result = await sandbox.exec(swap);
  if (result.exitCode !== 0) throw new Error(`Syncing skills failed: ${result.stderr.trim()}`);
  return { changed: true, version };
}

function quote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}
