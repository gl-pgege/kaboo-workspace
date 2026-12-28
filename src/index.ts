/**
 * kaboo-workspace: a computer for every agent chat.
 *
 * Entry points:
 * - `@pgege/kaboo-workspace/server`: computers on any sandbox provider and the `sandbox_run` tool.
 * - `@pgege/kaboo-workspace/approvals`: approval records and `kaboo_approval` responses.
 * - `@pgege/kaboo-workspace/artifacts`: versioned artifacts on git, with change requests and a live pointer.
 * - `@pgege/kaboo-workspace/skills`: Agent Skills, audiences and syncing into computers.
 * - `@pgege/kaboo-workspace/manifest`: a GraphQL schema turned into a command manifest for the toolkit.
 *
 * The toolkit (the command-line runner a product names, `view`, git's credential helper) ships as a
 * standalone executable on each GitHub release.
 */
export { VERSION } from './version';
