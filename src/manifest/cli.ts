#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { parse as parseYaml } from 'yaml';
import { VERSION } from '../version';
import { checkDocs } from './docs-check';
import { generateManifest } from './generate';
import { loadSchema } from './schema';
import type { Overlay } from './types';

const HELP = `kaboo-workspace ${VERSION}

Commands:
  manifest    --schema <schema.graphql> --tool <name> [--overlay <overlay.yaml>] [--exclude a,b] [--out <manifest.json>]
              Turn a GraphQL schema (SDL, with directives) into the toolkit's command manifest.
  docs-check  --schema <schema.graphql> [--overlay <overlay.yaml>] [--exclude a,b] [--json]
              Fail when an operation, argument or input field has no description, or an optional
              argument has neither a default nor a description.
  version     Print the version.`;

function main(argv: string[]): number {
  const [command, ...rest] = argv;
  if (!command || command === 'help' || command === '--help') {
    console.log(HELP);
    return 0;
  }
  if (command === 'version' || command === '--version') {
    console.log(VERSION);
    return 0;
  }
  const { values } = parseArgs({
    args: rest,
    options: {
      schema: { type: 'string' },
      overlay: { type: 'string' },
      tool: { type: 'string' },
      exclude: { type: 'string' },
      out: { type: 'string' },
      json: { type: 'boolean' },
    },
  });
  if (!values.schema) {
    console.error('--schema <schema.graphql> is required');
    return 2;
  }
  const schema = loadSchema(readFileSync(values.schema, 'utf8'));
  const overlay = values.overlay ? ((parseYaml(readFileSync(values.overlay, 'utf8')) ?? {}) as Overlay) : undefined;
  const exclude = values.exclude?.split(',').map(item => item.trim()).filter(Boolean);

  if (command === 'manifest') {
    if (!values.tool) {
      console.error('--tool <name> is required');
      return 2;
    }
    const manifest = generateManifest(schema, { tool: values.tool, overlay, exclude });
    const text = `${JSON.stringify(manifest, null, 2)}\n`;
    if (values.out) {
      writeFileSync(values.out, text);
      console.error(`Wrote ${manifest.commands.length} commands to ${values.out}`);
    } else {
      process.stdout.write(text);
    }
    return 0;
  }
  if (command === 'docs-check') {
    const report = checkDocs(schema, { overlay, exclude });
    if (values.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      for (const problem of report.problems) console.log(`${problem.where} ${problem.message}`);
      console.log(`${report.problems.length} problems in ${report.operations} operations, ${report.arguments} arguments and ${report.inputFields} input fields`);
    }
    return report.problems.length ? 1 : 0;
  }
  console.error(`Unknown command: ${command}\n\n${HELP}`);
  return 2;
}

process.exitCode = main(process.argv.slice(2));
