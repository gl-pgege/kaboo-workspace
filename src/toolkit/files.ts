import { chmodSync, existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import type { ManifestCommand } from '../manifest/types';
import { ToolkitError, type ToolkitConfig } from './config';

/**
 * Where a downloaded file goes. A copy of one of the product's own files (a result with an `id` and a `name`) goes
 * to `files/<id>-<name>` and is made read-only: it's a copy, and changes go through commands, by id. Anything else a
 * command produces (a screenshot, an export) goes to a fixed path built from the command's words and arguments under
 * `work/<group>/`, with no timestamps, so the same command always writes the same file.
 */
export function savePath(config: ToolkitConfig, command: ManifestCommand, item: Record<string, unknown>, argValues: Record<string, unknown>, extension: string): string {
  if (item.id !== undefined && typeof item.name === 'string' && item.name) {
    return join(config.filesDir, `${item.id}-${safe(item.name)}`);
  }
  const words = [...command.path.slice(1), ...Object.values(argValues).filter(value => typeof value === 'string' || typeof value === 'number').map(String)];
  if (item.id !== undefined && !words.includes(String(item.id))) words.push(String(item.id));
  const name = words.map(safe).filter(Boolean).join('-') || command.operation;
  return join(config.workDir, command.group, `${name}${extension}`);
}

function safe(text: string): string {
  return text
    .replace(/^\/+|\/+$/g, '')
    .replace(/[^\w.\-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120);
}

const TYPES: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'application/pdf': '.pdf',
  'text/csv': '.csv',
  'application/json': '.json',
};

/** Downloads a file address from a result and writes it, read-only when it's a copy of the product's file. */
export async function download(config: ToolkitConfig, url: string, target: (extension: string) => string, readOnly: boolean): Promise<{ path: string; bytes: number }> {
  const absolute = new URL(url, config.api).toString();
  const headers: Record<string, string> = {};
  // Send the token only to the product's own API host; signed storage addresses and data: URLs carry their own.
  if (config.token && !absolute.startsWith('data:') && new URL(absolute).host === new URL(config.api).host) headers.authorization = `Bearer ${config.token}`;
  const response = await fetch(absolute, { headers });
  if (!response.ok) throw new ToolkitError(`Downloading ${url.split('?')[0]} failed: ${response.status} ${response.statusText}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const type = (response.headers.get('content-type') ?? '').split(';')[0].trim();
  const extension = (absolute.startsWith('data:') ? '' : extname(new URL(absolute).pathname)) || TYPES[type] || '';
  const path = target(extension);
  mkdirSync(dirname(path), { recursive: true });
  if (existsSync(path)) {
    chmodSync(path, 0o644);
    unlinkSync(path);
  }
  writeFileSync(path, bytes);
  if (readOnly) chmodSync(path, 0o444);
  return { path, bytes: bytes.length };
}

export function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
