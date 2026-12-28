import type { Overlay } from './types';

function glob(pattern: string): RegExp {
  return new RegExp(`^${pattern.split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
}

/** A name in plain words: `featuredAssetId` → `featured asset id`; `_and` → `and`. */
export function words(name: string): string {
  return name
    .replace(/^_+/, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase();
}

function fill(text: string, names: Record<string, string>): string {
  return text.replace(/\{(type|field|operation|arg)\}/g, (_, key: string) => (key === 'type' || key === 'operation' ? names[key] : words(names[key] ?? '')));
}

/** An input field's description from the overlay: an exact entry, else the first matching pattern. */
export function inputDescription(overlay: Overlay | undefined, type: string, field: string): string | undefined {
  const exact = overlay?.inputs?.[type]?.[field];
  if (exact?.trim()) return exact;
  const rule = overlay?.patterns?.inputs?.find(item => glob(item.type).test(type) && glob(item.field).test(field));
  return rule ? fill(rule.description, { type, field }) : undefined;
}

/** An argument's description from the overlay: an exact entry, else the first matching pattern. */
export function argDescription(overlay: Overlay | undefined, operation: string, arg: string): string | undefined {
  const exact = overlay?.operations?.[operation]?.args?.[arg]?.description;
  if (exact?.trim()) return exact;
  const rule = overlay?.patterns?.args?.find(item => glob(item.operation).test(operation) && glob(item.arg).test(arg));
  return rule ? fill(rule.description, { operation, arg }) : undefined;
}
