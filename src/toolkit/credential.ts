import { readFileSync } from 'node:fs';
import type { ToolkitConfig } from './config';

/**
 * git's credential helper (`git config credential.helper kaboo`): pushes and fetches to the product's git server
 * carry this command's token, so git needs no other credential and nothing is stored.
 */
export function credential(config: ToolkitConfig, action: string | undefined, out: (text: string) => void = text => process.stdout.write(text)): number {
  if (action !== 'get') return 0; // store and erase: nothing is kept
  if (!process.stdin.isTTY) readFileSync(0, 'utf8');
  if (!config.token) return 0; // git falls back to its own prompt, which fails without a terminal
  out(`username=x-token\npassword=${config.token}\n`);
  return 0;
}
