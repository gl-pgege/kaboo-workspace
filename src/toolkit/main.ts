/**
 * The toolkit's entry point, bundled into one standalone executable. A product installs it in its sandbox image
 * under its own name (EndofSzn calls it `eos`) and gives it a command manifest. Under construction.
 */
const VERSION = process.env.KABOO_WORKSPACE_VERSION ?? 'dev';

const [command] = process.argv.slice(2);
if (command === '--version' || command === 'version') {
  console.log(VERSION);
} else {
  console.log(`kaboo-workspace toolkit ${VERSION}: the command-line runner, view and git's credential helper (under construction).`);
  process.exitCode = command && command !== 'help' && command !== '--help' ? 2 : 0;
}
