import { getNamedType, isNonNullType, isObjectType, type GraphQLField, type GraphQLSchema } from 'graphql';
import { VERSION } from '../version';
import { commandPath, kebab, plural } from './naming';
import { argDescription } from './overlay';
import { defaultSelection, defaultValue, deprecated, directive, objectFields, unionMembers, directiveArgument, paginated, returnsList, rootFields } from './schema';
import type { Effect, GenerateOptions, Manifest, ManifestArgument, ManifestCommand } from './types';

/**
 * One command per Query and Mutation field. Directives in the schema decide behaviour where they're present:
 *
 *   directive @effect(kind: String!) on FIELD_DEFINITION      # "read" or "change"; queries read, mutations change
 *   directive @upload on ARGUMENT_DEFINITION                  # the argument takes a local file; the runner uploads it
 *   directive @download on FIELD_DEFINITION                   # on a result field holding a file address to save
 *
 * The overlay says the same for operations whose schema text isn't yours (a framework's), and adds descriptions,
 * names, default fields and examples. The overlay wins over generated values; the schema's own directives win over
 * defaults.
 */
export function generateManifest(schema: GraphQLSchema, options: GenerateOptions): Manifest {
  const overlay = options.overlay?.operations ?? {};
  const excluded = new Set([...(options.exclude ?? []), ...(options.overlay?.exclude ?? [])]);
  const commands: ManifestCommand[] = [];

  for (const { kind, field } of rootFields(schema)) {
    const extra = overlay[field.name] ?? {};
    if (excluded.has(field.name) || extra.exclude) continue;
    const effect = (directiveArgument(directive(field.astNode, 'effect'), 'kind') as Effect | undefined) ?? extra.effect ?? (kind === 'query' ? 'read' : 'change');
    const args: ManifestArgument[] = field.args.filter(arg => !deprecated(arg)).map(arg => {
      const argExtra = extra.args?.[arg.name] ?? {};
      const value = defaultValue(arg);
      const described = arg.description ?? argDescription(options.overlay, field.name, arg.name);
      return {
        name: arg.name,
        flag: kebab(arg.name),
        type: String(arg.type),
        required: isNonNullType(arg.type) && value === undefined,
        ...(value !== undefined ? { defaultValue: value } : {}),
        ...(described ? { description: described } : {}),
        ...(directive(arg.astNode, 'upload') || argExtra.upload ? { upload: true } : {}),
      };
    });
    const path = extra.command ? extra.command.trim().split(/\s+/) : commandPath(field.name, kind, returnsList(field.type), field.args.some(arg => arg.name === 'id'));
    const page = paginated(field.type);
    const download = extra.download ?? downloadField(field);
    const members = unionMembers(field.type);
    const objects = objectFields(field.type);
    const command: ManifestCommand = {
      path,
      operation: field.name,
      kind,
      effect,
      ...(field.description || extra.description ? { description: field.description ?? extra.description } : {}),
      group: extra.group ?? path[0],
      args,
      selection: extra.fields ?? defaultSelection(field.type),
      ...(page ? { paginated: { items: page.items, total: page.total } } : {}),
      ...(download ? { download } : {}),
      ...(members ? { members } : {}),
      ...(Object.keys(objects).length ? { objects } : {}),
      examples: extra.examples ?? [],
    };
    commands.push(command);
  }

  separateCollisions(commands);
  for (const command of commands) if (!command.examples.length) command.examples = [example(options.tool, command)];
  commands.sort((a, b) => a.path.join(' ').localeCompare(b.path.join(' ')));
  return { tool: options.tool, generator: VERSION, commands, ...(options.rawApi === false ? { rawApi: false } : {}) };
}

function downloadField(field: GraphQLField<unknown, unknown>): string | undefined {
  const named = getNamedType(field.type);
  if (!isObjectType(named)) return undefined;
  return Object.values(named.getFields()).find(item => directive(item.astNode, 'download'))?.name;
}

/**
 * Two operations on the same words: the one whose noun reads as plural (`updateProducts`) becomes `update-many`;
 * anything still clashing falls back to the operation's own kebab name, which is unique.
 */
function separateCollisions(commands: ManifestCommand[]): void {
  const byPath = new Map<string, ManifestCommand[]>();
  for (const command of commands) byPath.set(command.path.join(' '), [...(byPath.get(command.path.join(' ')) ?? []), command]);
  for (const clashing of byPath.values()) {
    if (clashing.length < 2) continue;
    const bulk = clashing.filter(command => clashing.some(other => other !== command && pluralOperation(other.operation) === command.operation));
    for (const command of bulk) command.path = [...command.path.slice(0, -1), `${command.path[command.path.length - 1]}-many`];
  }
  const seen = new Map<string, number>();
  for (const command of commands) seen.set(command.path.join(' '), (seen.get(command.path.join(' ')) ?? 0) + 1);
  for (const command of commands) if ((seen.get(command.path.join(' ')) ?? 0) > 1) command.path = [command.group, kebab(command.operation)];
}

/** `deleteCountry` → `deleteCountries`: the operation name with its last word made plural. */
function pluralOperation(operation: string): string {
  const match = /^(.*?)([A-Z][a-z0-9]*)$/.exec(operation);
  if (!match) return plural(operation);
  const last = plural(match[2].toLowerCase());
  return `${match[1]}${last[0].toUpperCase()}${last.slice(1)}`;
}

function example(tool: string, command: ManifestCommand): string {
  const required = command.args.filter(arg => arg.required).map(arg => `--${arg.flag} <${arg.type.replace(/!/g, '')}>`);
  return [tool, ...command.path, ...required].join(' ');
}
