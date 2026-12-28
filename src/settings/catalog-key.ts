/**
 * The one prototype-safe catalog key writer, shared by config normalization
 * and cloning, the settings menus, persistence, and scheduled image
 * preparation. This module imports nothing, so `src/config.ts` can use it
 * without a dependency cycle.
 */

/**
 * Define `key` as an own, enumerable, writable, configurable data property.
 * Ids like "__proto__" and "constructor" are valid catalog keys, and a plain
 * assignment to "__proto__" would reach the prototype setter and drop the
 * entry. Validation and cloning stay with the caller.
 */
export function setCatalogKey(catalog: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(catalog, key, { value, enumerable: true, writable: true, configurable: true });
}
