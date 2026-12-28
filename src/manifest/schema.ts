import {
  buildSchema,
  getNamedType,
  getNullableType,
  isEnumType,
  isListType,
  isNonNullType,
  isObjectType,
  isScalarType,
  print,
  type DirectiveNode,
  type GraphQLArgument,
  type GraphQLField,
  type GraphQLObjectType,
  type GraphQLOutputType,
  type GraphQLSchema,
} from 'graphql';

/**
 * Reads a schema from SDL. SDL, not introspection: introspection doesn't say where directives are used, and the
 * generator reads `@effect`, `@upload` and `@download` from the schema. Unknown directives are allowed, so a
 * server's full printed schema can be passed as it is.
 */
export function loadSchema(sdl: string): GraphQLSchema {
  return buildSchema(sdl, { assumeValidSDL: true });
}

export function directive(node: { directives?: readonly DirectiveNode[] } | undefined | null, name: string): DirectiveNode | undefined {
  return node?.directives?.find(item => item.name.value === name);
}

export function directiveArgument(node: DirectiveNode | undefined, name: string): string | undefined {
  const value = node?.arguments?.find(item => item.name.value === name)?.value;
  if (!value) return undefined;
  return value.kind === 'StringValue' || value.kind === 'EnumValue' ? value.value : print(value);
}

export function rootFields(schema: GraphQLSchema): Array<{ kind: 'query' | 'mutation'; field: GraphQLField<unknown, unknown> }> {
  const out: Array<{ kind: 'query' | 'mutation'; field: GraphQLField<unknown, unknown> }> = [];
  for (const [kind, type] of [['query', schema.getQueryType()], ['mutation', schema.getMutationType()]] as const) {
    if (!type) continue;
    // Deprecated operations are left out: agents shouldn't start using what is on its way out.
    for (const field of Object.values(type.getFields())) if (!field.deprecationReason) out.push({ kind, field });
  }
  return out;
}

/** Whether an argument or input field is deprecated (left out of commands and the docs check). */
export function deprecated(item: { deprecationReason?: string | null }): boolean {
  return Boolean(item.deprecationReason);
}

export function defaultValue(arg: GraphQLArgument): string | undefined {
  return arg.astNode?.defaultValue ? print(arg.astNode.defaultValue) : undefined;
}

const TOTAL_FIELDS = ['totalItems', 'total', 'totalCount'];

/** A list wrapper (`{ items: [T!]!, totalItems: Int! }`), so `--all` can page through it. */
export function paginated(type: GraphQLOutputType): { items: string; total: string; item: GraphQLObjectType } | undefined {
  const named = getNamedType(type);
  if (!isObjectType(named)) return undefined;
  const fields = named.getFields();
  const items = fields.items;
  const total = TOTAL_FIELDS.find(name => fields[name]);
  if (!items || !total || !isListType(getNullableType(items.type))) return undefined;
  const item = getNamedType(items.type);
  return isObjectType(item) ? { items: 'items', total, item } : undefined;
}

export function returnsList(type: GraphQLOutputType): boolean {
  return isListType(getNullableType(type)) || Boolean(paginated(type));
}

/** Scalar and enum fields of an object type that need no arguments: `id` first, then in schema order, at most `limit`. */
export function leafFields(type: GraphQLObjectType, limit = 12): string[] {
  const names = Object.values(type.getFields())
    .filter(field => !field.args.some(arg => isNonNullType(arg.type) && arg.defaultValue === undefined))
    .filter(field => {
      const named = getNamedType(field.type);
      return isScalarType(named) || isEnumType(named);
    })
    .map(field => field.name);
  const ordered = names.includes('id') ? ['id', ...names.filter(name => name !== 'id')] : names;
  return ordered.slice(0, limit);
}

/** The default selection set for an operation's result: its leaf fields, or the items' leaf fields and the total. */
export function defaultSelection(type: GraphQLOutputType): string {
  const page = paginated(type);
  if (page) return `${page.items} { ${leafFields(page.item).join(' ')} } ${page.total}`;
  const named = getNamedType(type);
  if (isObjectType(named)) {
    const leaves = leafFields(named);
    return leaves.length ? leaves.join(' ') : '__typename';
  }
  return '';
}
