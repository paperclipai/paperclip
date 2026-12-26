/**
 * Connection config patches (YHF-1177).
 *
 * A `PATCH /tool-connections/:id` that carries a `config` used to replace the
 * whole stored block. Admins and UI forms send only the fields they render, so
 * every such edit silently dropped keys nobody mentioned — the per-call budget
 * declaration `toolTimeoutMs` in particular, which no form writes. That
 * declaration is a runtime contract: losing it silently re-truncates a remote
 * MCP call to the default budget.
 *
 * Hence: merge the patch over the stored config instead of replacing it.
 * An explicit `null` deletes a key, so a key can still be removed on purpose;
 * an absent key means "not mentioned by this request", which must not delete
 * anything.
 */

/** True for plain, non-array objects — the only values merged key-wise here. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Deep-copy a value so the merged result never aliases an object the caller
 * still holds — neither a value from `patch` nor one from `stored`. Only plain
 * objects and arrays are descended into; anything else (scalars, Date, class
 * instances) is passed through untouched, since flattening such a value into
 * its own keys would corrupt it.
 */
function copyValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(copyValue);
  if (!isPlainObject(value)) return value;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  const copy: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(value)) copy[key] = copyValue(nested);
  return copy;
}

/**
 * Merge a config patch over the stored config.
 *
 * - Keys absent from `patch`, or set to `undefined`, keep their stored value:
 *   a JSON body cannot carry `undefined`, so both mean "not mentioned".
 * - `patch[key] === null` deletes `key` (only if it existed).
 * - Object values are merged recursively, so a nested edit keeps sibling fields.
 * - Arrays are replaced wholesale: an array is a list of values, not a set of
 *   independent slots, so index-wise merging would resurrect stale entries.
 *
 * `stored` is not mutated; neither is `patch`.
 */
export function mergeConnectionConfigPatch(
  stored: Record<string, unknown> | undefined | null,
  patch: Record<string, unknown> | undefined | null,
): Record<string, unknown> {
  // Deep-copy up front: the result must not alias `stored` either, so a caller
  // editing the returned config cannot write through into the stored one.
  const base: Record<string, unknown> = isPlainObject(stored)
    ? (copyValue(stored) as Record<string, unknown>)
    : {};
  if (!isPlainObject(patch)) return base;
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (value === null) {
      delete base[key];
      continue;
    }
    if (isPlainObject(value) && isPlainObject(base[key])) {
      base[key] = mergeConnectionConfigPatch(base[key] as Record<string, unknown>, value);
      continue;
    }
    base[key] = copyValue(value);
  }
  return base;
}

/**
 * Resolve the config block written by `updateConnection` (YHF-1177).
 *
 * - `configPatch` present  -> key-merged over the stored config, so keys the
 *   request does not mention survive (fixes the silent `toolTimeoutMs` drop).
 * - only `transportConfig` -> written verbatim. Scope note: this path is
 *   deliberately still a whole-block write; the same drop-class gap on the
 *   transportConfig path is tracked separately, not fixed here.
 * - neither present        -> the stored config is kept untouched.
 *
 * Extracted so the branch selection is unit-testable without a database.
 */
export function resolveUpdatedConnectionConfig(
  stored: Record<string, unknown> | undefined | null,
  configPatch: Record<string, unknown> | undefined | null,
  transportConfig: Record<string, unknown> | undefined | null,
): Record<string, unknown> {
  if (configPatch) return mergeConnectionConfigPatch(stored, configPatch);
  if (transportConfig) return transportConfig;
  return isPlainObject(stored) ? (copyValue(stored) as Record<string, unknown>) : {};
}
