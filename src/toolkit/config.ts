import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Manifest } from '../manifest/types';

/**
 * Everything the toolkit reads from its environment. The product's sandbox image sets the manifest and the API
 * address; the workspace server sets the token and the view list for each command it runs.
 */
export interface ToolkitConfig {
  /** The product's GraphQL endpoint. */
  api: string;
  /** The command token for this command (a random key the server maps to who it acts for). */
  token?: string;
  manifestPath: string;
  /** Where read-only copies of the product's files go (`~/files`). */
  filesDir: string;
  /** Where everything else is saved (`~/work`). */
  workDir: string;
  /** The file `view` appends picture paths to, for the server to attach to the command's result. */
  viewList?: string;
  /** The workspace service, for `tasks`. */
  service?: string;
  /** Where background commands keep their output (`~/tasks`). */
  tasksDir: string;
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): ToolkitConfig {
  const home = env.HOME ?? homedir();
  return {
    api: env.KABOO_WORKSPACE_API ?? 'http://localhost/graphql',
    token: env.KABOO_WORKSPACE_TOKEN || undefined,
    manifestPath: env.KABOO_WORKSPACE_MANIFEST ?? '/etc/kaboo-workspace/manifest.json',
    filesDir: env.KABOO_WORKSPACE_FILES ?? join(home, 'files'),
    workDir: env.KABOO_WORKSPACE_WORK ?? join(home, 'work'),
    viewList: env.KABOO_WORKSPACE_VIEW || undefined,
    service: env.KABOO_WORKSPACE_SERVICE || undefined,
    tasksDir: join(home, 'tasks'),
  };
}

export function readManifest(path: string): Manifest {
  return JSON.parse(readFileSync(path, 'utf8')) as Manifest;
}

/** Fixed exit codes, the same for every product's tool. */
export const EXIT = { ok: 0, failed: 1, usage: 2, refused: 3 } as const;

export class ToolkitError extends Error {
  constructor(
    message: string,
    readonly exitCode: number = EXIT.failed,
  ) {
    super(message);
  }
}
