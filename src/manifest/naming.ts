/**
 * Command words from operation names. The rule is deterministic so a command's name never changes unless its
 * operation does: a leading verb becomes the command's verb and the rest its group, in kebab case and plural.
 *
 *   products            (query)    → products list
 *   product             (query)    → products get
 *   createProduct       (mutation) → products create
 *   updateProductVariants          → product-variants update
 *   refundOrder                    → orders refund
 *   me                             → me
 *
 * Anything that reads oddly gets a name in the overlay instead.
 */

const VERBS = [
  'create', 'update', 'delete', 'remove', 'add', 'set', 'assign', 'unassign', 'cancel', 'refund', 'settle',
  'transition', 'move', 'duplicate', 'import', 'export', 'archive', 'restore', 'publish', 'unpublish', 'merge',
  'close', 'open', 'reopen', 'start', 'complete', 'abort', 'run', 'decide', 'revoke', 'grant', 'reindex', 'send', 'request',
  'verify', 'check', 'apply', 'adjust', 'modify', 'save', 'promote', 'generate', 'make', 'edit', 'upload',
  'download', 'search', 'get', 'list', 'connect', 'disconnect', 'invite', 'accept', 'decline', 'reset', 'register',
  'login', 'logout', 'authenticate', 'flush', 'deploy', 'rollBack', 'rollback', 'format', 'rename', 'sync', 'schedule', 'upgrade',
  'scan', 'use', 'drop', 'keep', 'clear', 'mark', 'confirm', 'attach', 'detach', 'link', 'unlink', 'toggle',
];

export function kebab(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1-$2')
    .toLowerCase();
}

export function plural(word: string): string {
  // address → addresses, status → statuses; a word already ending in a single s (products) is taken as plural.
  if (/(ss|us|x|z|ch|sh)$/.test(word)) return `${word}es`;
  if (word.endsWith('s')) return word;
  if (/[^aeiou]y$/.test(word)) return `${word.slice(0, -1)}ies`;
  return `${word}s`;
}

function pluralKebab(noun: string): string {
  const parts = kebab(noun).split('-');
  parts[parts.length - 1] = plural(parts[parts.length - 1]);
  return parts.join('-');
}

/**
 * The command words for an operation, before any overlay rename and before the generator separates two operations
 * that land on the same words (`updateProduct` and `updateProducts` → `products update` and `products update-many`).
 */
export function commandPath(operation: string, kind: 'query' | 'mutation', returnsList: boolean, takesId: boolean): string[] {
  if (VERBS.includes(operation)) return [operation];
  const verb = VERBS.find(candidate => operation.startsWith(candidate) && /^[A-Z]/.test(operation.slice(candidate.length)));
  if (verb) {
    const rest = operation.slice(verb.length);
    // assignAssetsToChannel → assets assign-to-channel; removePromotionsFromChannel → promotions remove-from-channel.
    const linked = /^(.+?)(To|From|For|On|As)([A-Z].*)$/.exec(rest);
    if (linked) return [pluralKebab(linked[1]), `${kebab(verb)}-${linked[2].toLowerCase()}-${kebab(linked[3])}`];
    return [pluralKebab(rest), kebab(verb)];
  }
  if (kind === 'query') {
    // A query named after what it returns: a list is `list`, one item looked up by id is `get`, anything else
    // (`me`, `activeChannel`, `globalSettings`) keeps its own name.
    if (returnsList) return [pluralKebab(operation), 'list'];
    if (takesId) return [pluralKebab(operation), 'get'];
  }
  return [kebab(operation)];
}
