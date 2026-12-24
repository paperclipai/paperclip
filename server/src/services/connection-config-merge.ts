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
  const base: Record<string, unknown> = isPlainObject(stored) ? { ...stored } : {};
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
    base[key] = value;
  }
  return base;
}