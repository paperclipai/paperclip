import { AsyncLocalStorage } from "node:async_hooks";

const ignoreBackgroundRefreshInvalidation = new AsyncLocalStorage<boolean>();

/**
 * Suppresses assigned-MCP catalog cache invalidation for background OAuth
 * refresh leases, active-grant token rotations, and continuity retry metadata
 * writes on `tool_connections` / `connection_grants`.
 *
 * Callers MUST ONLY wrap writes that keep an active grant/connection active
 * and never alter tool definitions, grants' authorization status, or policies
 * (never wrap `needs_reauthorization`, `revoked`, `disabled`, or `draft`
 * transitions). `assigned-mcp-tools.ts` additionally enforces a strict column
 * and `status === "active"` allowlist before ignoring any mutation.
 */
export function withIgnoredAssignedMcpBackgroundRefreshInvalidation<T>(
  fn: () => Promise<T>,
): Promise<T> {
  return ignoreBackgroundRefreshInvalidation.run(true, fn);
}

export function isIgnoringAssignedMcpBackgroundRefreshInvalidation(): boolean {
  return ignoreBackgroundRefreshInvalidation.getStore() === true;
}
