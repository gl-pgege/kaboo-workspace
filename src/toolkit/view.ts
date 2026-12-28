import { appendFileSync, existsSync, globSync, readFileSync, statSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { EXIT, ToolkitError, type ToolkitConfig } from './config';

/** Pictures the model can be shown. PDFs and other files are rendered to pictures first (pdftoppm, ImageMagick). */
export const PICTURES = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
/** How many pictures one command attaches; the server enforces it, `view` warns. */
export const PER_COMMAND = 8;

/**
 * `view <paths | globs | -> `: marks pictures for the model to see. The server attaches them to the command's result
 * when the command ends. Paths also come from stdin (`… -q | view`).
 */
/** Everything on stdin, read as it arrives: a slow command before the pipe (a screenshot) mustn't look like an empty one. */
async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

export async function view(config: ToolkitConfig, args: string[], out: (text: string) => void = text => process.stdout.write(`${text}\n`)): Promise<number> {
  if (!config.viewList) throw new ToolkitError('view only works inside a workspace command (KABOO_WORKSPACE_VIEW is not set)');
  const fromStdin = args.length === 0 || args.includes('-');
  const named = args.filter(arg => arg !== '-');
  if (fromStdin && !process.stdin.isTTY) named.push(...(await readStdin()).split('\n').map(line => line.trim()).filter(Boolean));
  if (!named.length) throw new ToolkitError('Usage: view <picture …> (paths, globs, or paths on stdin)', EXIT.usage);

  const paths = named.flatMap(item => (/[*?[]/.test(item) ? globSync(item) : [item])).map(item => resolve(item));
  const attached: string[] = [];
  const skipped: string[] = [];
  for (const path of [...new Set(paths)]) {
    if (!existsSync(path) || !statSync(path).isFile()) skipped.push(`${path} (not found)`);
    else if (!PICTURES.has(extname(path).toLowerCase())) skipped.push(`${path} (not a picture: render it to PNG first)`);
    else attached.push(path);
  }
  if (attached.length) appendFileSync(config.viewList, `${attached.join('\n')}\n`);
  if (attached.length) out(`view: attached ${attached.length === 1 ? attached[0] : `${attached.length} pictures`}`);
  if (attached.length > PER_COMMAND) out(`view: only the first ${PER_COMMAND} pictures of a command are shown; view the rest in another command`);
  for (const line of skipped) out(`view: skipped ${line}`);
  return attached.length ? EXIT.ok : EXIT.failed;
}
