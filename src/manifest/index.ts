/** A GraphQL schema turned into a command manifest for the toolkit, and a check that the schema is documented. */
export { VERSION } from '../version';
export { checkDocs, type DocsProblem, type DocsReport } from './docs-check';
export { generateManifest } from './generate';
export { commandPath, kebab } from './naming';
export { loadSchema } from './schema';
export { argDescription, inputDescription, words } from './overlay';
export type * from './types';
