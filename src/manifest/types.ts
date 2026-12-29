/**
 * The command manifest: everything the toolkit's runner needs to offer one command per GraphQL operation. It is
 * generated from a product's schema (plus an overlay) at build time and shipped into sandbox images.
 */

/** Whether an operation only reads or changes something. Queries read and mutations change unless told otherwise. */
export type Effect = 'read' | 'change';

export interface ManifestArgument {
  /** The GraphQL argument name. */
  name: string;
  /** The command-line flag, kebab case (`--channel-id`). */
  flag: string;
  /** The GraphQL type as written in the schema (`[ID!]!`). */
  type: string;
  required: boolean;
  /** The schema's default value, printed as GraphQL. */
  defaultValue?: string;
  description?: string;
  /** Set when the argument takes a local file whose bytes are uploaded (`@upload`). */
  upload?: boolean;
}

export interface ManifestCommand {
  /** The words after the tool's name: `["products", "update"]` for `eos products update`. */
  path: string[];
  /** The GraphQL field on Query or Mutation. */
  operation: string;
  kind: 'query' | 'mutation';
  effect: Effect;
  description?: string;
  group: string;
  args: ManifestArgument[];
  /** The selection set used when the caller doesn't choose fields (`--fields`). */
  selection: string;
  /** Set when the result is a list wrapper with `items` and a total, so `--all` can page through it. */
  paginated?: { items: string; total: string };
  /** A result field that holds a downloadable file address (`@download`); the runner saves the bytes. */
  download?: string;
  /** For a union result: its member types, their default fields, and which are errors (errorCode and message). */
  members?: Array<{ type: string; fields: string[]; error: boolean }>;
  /** Object-valued fields of the result or its items, with the selection `--fields` expands them to. */
  objects?: Record<string, string>;
  examples: string[];
}

export interface Manifest {
  /** The name the product gives its tool (`eos`). */
  tool: string;
  /** The kaboo-workspace version that generated this manifest. */
  generator: string;
  commands: ManifestCommand[];
  /**
   * Whether `<tool> api query|mutation` may run raw GraphQL. Off, agents use the commands only (each operation has
   * one), and the tool says so when asked. Default on.
   */
  rawApi?: boolean;
}

/** One operation's entry in an overlay file: descriptions and command details the schema itself doesn't carry. */
export interface OverlayOperation {
  description?: string;
  /** Replace the generated command words, e.g. `orders refund`. */
  command?: string;
  group?: string;
  effect?: Effect;
  /** Fields to select by default, e.g. `id name slug`. */
  fields?: string;
  /** Leave this operation out of the manifest. */
  exclude?: boolean;
  args?: Record<string, { description?: string; upload?: boolean }>;
  download?: string;
  examples?: string[];
}

export interface Overlay {
  /** Operations to leave out of the manifest and the docs check (those agents may never call). */
  exclude?: string[];
  operations?: Record<string, OverlayOperation>;
  /** Descriptions for input types' fields, by type then field. */
  inputs?: Record<string, Record<string, string>>;
  /**
   * Rules for families of generated types and arguments a framework creates (sort and filter inputs, paging options),
   * so they needn't be described one by one. `*` matches any run of characters; `{type}`, `{field}`, `{operation}` and
   * `{arg}` in a description become the matched names (a field or argument name in plain words). Exact entries win.
   */
  patterns?: {
    inputs?: Array<{ type: string; field: string; description: string }>;
    args?: Array<{ operation: string; arg: string; description: string }>;
  };
}

export interface GenerateOptions {
  tool: string;
  overlay?: Overlay;
  /** Operations to leave out (for example those agents may never call). */
  exclude?: string[];
  /** Whether the tool's `api` command may run raw GraphQL (default true); see Manifest.rawApi. */
  rawApi?: boolean;
}
