/**
 * The toolkit's entry point, bundled into one standalone executable. A product installs it in its sandbox image and
 * links it under four names; the name it's run as picks its role:
 *
 *   <the product's tool name, e.g. eos>   the command-line runner, driven by the command manifest
 *   view                                   marks pictures for the model to see
 *   tasks                                  background tasks: `tasks start -- <command>`, `tasks`, `tasks output <n>`
 *   git-credential-kaboo                   git's credential helper (`git config credential.helper kaboo`)
 *
 * Run under any other name (as `kaboo-workspace-toolkit`), the first argument picks the role: `view`, `tasks`,
 * `git-credential`, or anything else for the runner.
 */
import { existsSync } from 'node:fs';
import { basename } from 'node:path';
import { EXIT, readConfig, readManifest, ToolkitError } from './config';
import { credential } from './credential';
import { run } from './runner';
import { tasks } from './tasks';
import { view } from './view';

const VERSION = process.env.KABOO_WORKSPACE_VERSION ?? 'dev';

async function main(): Promise<number> {
  const invokedAs = basename(process.argv[1] ?? process.argv0).replace(/\.(c?js|exe)$/, '');
  let args = process.argv.slice(2);
  let role = invokedAs;
  if (invokedAs.startsWith('kaboo-workspace-toolkit') || invokedAs === 'main') {
    role = ['view', 'git-credential', 'tasks'].includes(args[0]) ? args[0] : 'runner';
    if (role !== 'runner') args = args.slice(1);
  }
  if (!['view', 'git-credential', 'git-credential-kaboo', 'tasks'].includes(role)) {
    if (args[0] === '--version' || args[0] === 'version') {
      console.log(VERSION);
      return EXIT.ok;
    }
  }
  const config = readConfig();
  if (role === 'view') return view(config, args);
  if (role === 'git-credential' || role === 'git-credential-kaboo') return credential(config, args[0]);
  if (role === 'tasks') return tasks(config, args);
  if (!existsSync(config.manifestPath)) {
    throw new ToolkitError(`This computer has no command manifest yet (${config.manifestPath}); the workspace service writes it when it prepares the computer.`);
  }
  return run(readManifest(config.manifestPath), config, args);
}

// A pipe closed by the reader (`… | head`) ends the output; it isn't a failure of the command.
process.stdout.on('error', error => {
  if ((error as NodeJS.ErrnoException).code === 'EPIPE') process.exit(process.exitCode ?? 0);
  throw error;
});

main().then(
  code => {
    process.exitCode = code;
  },
  (error: unknown) => {
    if (error instanceof ToolkitError) {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = error.exitCode;
    } else {
      process.stderr.write(`${(error as Error).stack ?? String(error)}\n`);
      process.exitCode = EXIT.failed;
    }
  },
);
