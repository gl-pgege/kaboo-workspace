import { getNamedType, isInputObjectType, isNonNullType, type GraphQLInputObjectType, type GraphQLSchema } from 'graphql';
import { argDescription, inputDescription } from './overlay';
import { defaultValue, deprecated, rootFields } from './schema';
import type { Overlay } from './types';

export interface DocsProblem {
  /** Where: `Mutation.updateProduct`, `Mutation.updateProduct(input)`, `UpdateProductInput.slug`. */
  where: string;
  message: string;
}

export interface DocsReport {
  problems: DocsProblem[];
  operations: number;
  arguments: number;
  inputFields: number;
}

/**
 * Whether a schema is documented well enough to generate commands from. Every operation, argument and input field
 * (reachable from an operation) needs a description, in the schema or the overlay. An optional argument needs a
 * default, or a description saying what happens when it's left out.
 */
export function checkDocs(schema: GraphQLSchema, options: { overlay?: Overlay; exclude?: string[] } = {}): DocsReport {
  const overlay = options.overlay ?? {};
  const excluded = new Set([...(options.exclude ?? []), ...(overlay.exclude ?? [])]);
  const problems: DocsProblem[] = [];
  const inputs = new Map<string, GraphQLInputObjectType>();
  let operations = 0;
  let argumentCount = 0;

  for (const { kind, field } of rootFields(schema)) {
    const extra = overlay.operations?.[field.name];
    if (excluded.has(field.name) || extra?.exclude) continue;
    operations++;
    const root = kind === 'query' ? 'Query' : 'Mutation';
    if (!field.description?.trim() && !extra?.description?.trim()) problems.push({ where: `${root}.${field.name}`, message: 'has no description' });
    for (const arg of field.args) {
      if (deprecated(arg)) continue;
      argumentCount++;
      const where = `${root}.${field.name}(${arg.name})`;
      const described = Boolean(arg.description?.trim() || argDescription(overlay, field.name, arg.name)?.trim());
      if (!described) problems.push({ where, message: 'has no description' });
      if (!isNonNullType(arg.type) && defaultValue(arg) === undefined && !described) {
        problems.push({ where, message: 'is optional with no default: declare one, or describe what happens when it is left out' });
      }
      collectInputs(getNamedType(arg.type), inputs);
    }
  }

  let inputFields = 0;
  for (const type of inputs.values()) {
    for (const field of Object.values(type.getFields())) {
      if (deprecated(field)) continue;
      inputFields++;
      if (!field.description?.trim() && !inputDescription(overlay, type.name, field.name)?.trim()) {
        problems.push({ where: `${type.name}.${field.name}`, message: 'has no description' });
      }
    }
  }
  return { problems, operations, arguments: argumentCount, inputFields };
}

function collectInputs(type: unknown, into: Map<string, GraphQLInputObjectType>): void {
  if (!isInputObjectType(type) || into.has(type.name)) return;
  into.set(type.name, type);
  for (const field of Object.values(type.getFields())) if (!deprecated(field)) collectInputs(getNamedType(field.type), into);
}
