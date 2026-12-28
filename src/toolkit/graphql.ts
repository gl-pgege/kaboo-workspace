import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import type { ManifestCommand } from '../manifest/types';
import { EXIT, ToolkitError, type ToolkitConfig } from './config';

export interface GraphQLResult {
  data?: Record<string, unknown> | null;
  errors?: Array<{ message: string; extensions?: { code?: string } }>;
}

/** Error codes a product's services use for "not allowed": the toolkit exits 3 on them. */
const REFUSED = new Set(['FORBIDDEN', 'UNAUTHORIZED', 'NOT_APPROVED', 'APPROVAL_REQUIRED', 'REFUSED']);

/** The document for one command: its operation with the given arguments as variables, and a selection set. */
export function documentFor(command: ManifestCommand, given: string[], selection: string): string {
  const args = command.args.filter(arg => given.includes(arg.name));
  const variables = args.map(arg => `$${arg.name}: ${arg.type}`).join(', ');
  const call = args.length ? `(${args.map(arg => `${arg.name}: $${arg.name}`).join(', ')})` : '';
  const body = selection.trim() ? ` { ${selection} }` : '';
  return `${command.kind}${variables ? ` (${variables})` : ''} { ${command.operation}${call}${body} }`;
}

/**
 * Sends a document. Variables holding local files for `Upload` arguments are sent as a GraphQL multipart request
 * (the community spec most servers support), everything else as JSON.
 */
export async function send(config: ToolkitConfig, query: string, variables: Record<string, unknown>, uploads: string[] = []): Promise<GraphQLResult> {
  const headers: Record<string, string> = {};
  if (config.token) headers.authorization = `Bearer ${config.token}`;
  let body: string | FormData;
  if (uploads.length) {
    // The spec's order: operations (with the files' variables set to null), then the map, then the files.
    const clean = { ...variables };
    for (const name of uploads) clean[name] = null;
    const form = new FormData();
    form.set('operations', JSON.stringify({ query, variables: clean }));
    form.set('map', JSON.stringify(Object.fromEntries(uploads.map((name, index) => [String(index), [`variables.${name}`]]))));
    uploads.forEach((name, index) => {
      const path = String(variables[name]);
      form.set(String(index), new Blob([readFileSync(path)]), basename(path));
    });
    body = form;
    headers['apollo-require-preflight'] = 'true';
  } else {
    body = JSON.stringify({ query, variables });
    headers['content-type'] = 'application/json';
  }
  let response: Response;
  try {
    response = await fetch(config.api, { method: 'POST', headers, body });
  } catch (error) {
    throw new ToolkitError(`Couldn't reach ${config.api}: ${(error as Error).message}`);
  }
  const text = await response.text();
  let result: GraphQLResult;
  try {
    result = JSON.parse(text) as GraphQLResult;
  } catch {
    throw new ToolkitError(`${response.status} ${response.statusText}: ${text.slice(0, 300)}`, response.status === 401 || response.status === 403 ? EXIT.refused : EXIT.failed);
  }
  if (result.errors?.length) {
    const refused = result.errors.some(error => REFUSED.has(error.extensions?.code ?? '')) || response.status === 401 || response.status === 403;
    throw new ToolkitError(result.errors.map(error => error.message).join('\n'), refused ? EXIT.refused : EXIT.failed);
  }
  return result;
}
