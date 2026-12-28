#!/usr/bin/env node
import { VERSION } from '../version';

const [command] = process.argv.slice(2);
if (command === '--version' || command === 'version') {
  console.log(VERSION);
} else {
  console.log(`kaboo-workspace ${VERSION}\n\nCommands (coming):\n  manifest     turn a GraphQL schema into a command manifest\n  docs-check   fail on undocumented operations, arguments and input fields`);
  process.exitCode = command && command !== 'help' && command !== '--help' ? 2 : 0;
}
