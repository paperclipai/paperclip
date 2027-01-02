import { AsyncLocalStorage } from "node:async_hooks";
import { unprocessable } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { registerIdleLocalWorkProbe } from "./idle-local-work.js";
import { RetiredCredentialRecoveryError } from "./quota-credential-recovery.js";

export type RetainedAiCleanupScope = { companyId: string; accountKey: string };
type Cleanup = {
  scope: RetainedAiCleanupScope;
  home?: string;
  cleanup: () => Promise<void>;
  retryRetirement?: () => Promise<void>;
  retired: "pending" | "confirmed" | "failed";
  running?: Promise<void>;
  executing?: boolean;
  warned?: boolean;
};
const retained = new Map<string, Set<Cleanup>>();
const homes = new Map<string, RetainedAiCleanupScope>();
const active = new AsyncLocalStorage<ReadonlySet<Cleanup>>();
const key = (scope: RetainedAiCleanupScope) => JSON.stringify([scope.companyId, scope.accountKey]);
registerIdleLocalWorkProbe(() => retained.size ? "present" : "none");

function pending() {
  return unprocessable("This runtime still has unfinished credential cleanup.", { code: "ai_credential_cleanup_pending" });
}
function remove(entry: Cleanup) {
  const entries = retained.get(key(entry.scope));
  entries?.delete(entry);
  if (!entries?.size) retained.delete(key(entry.scope));
}
const SAFE_ERROR_CODE_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;

function redactedErrorMetadata(error: unknown): { errorName?: string; errorCode?: string } {
  if (!error || typeof error !== "object") return {};
  const record = error as { name?: unknown; code?: unknown; details?: { code?: unknown } };
  const errorName = typeof record.name === "string" && SAFE_ERROR_CODE_PATTERN.test(record.name)
    ? record.name
    : undefined;
  const rawCode = typeof record.code === "string"
    ? record.code
    : typeof record.details?.code === "string"
      ? record.details.code
      : undefined;
  const errorCode = rawCode && SAFE_ERROR_CODE_PATTERN.test(rawCode) ? rawCode : undefined;
  return {
    ...(errorName ? { errorName } : {}),
    ...(errorCode ? { errorCode } : {}),
  };
}

function warn(entry: Cleanup, error?: unknown) {
  if (entry.warned) return;
  entry.warned = true;
  logger.warn(
    {
      companyId: entry.scope.companyId,
      code: "AI_CREDENTIAL_CLEANUP_PENDING",
      retired: entry.retired,
      hasRetryRetirement: Boolean(entry.retryRetirement),
      ...redactedErrorMetadata(error),
    },
    "Selected AI credential cleanup remains pending",
  );
}
function cleaningScope(scope: RetainedAiCleanupScope) {
  return [...(active.getStore() ?? [])].some(entry => entry.executing && key(entry.scope) === key(scope));
}

function attempt(entry: Cleanup): Promise<void> {
  if (!retained.get(key(entry.scope))?.has(entry)) return Promise.resolve();
  if (entry.retired === "pending" || (entry.retired === "failed" && !entry.retryRetirement)) return Promise.reject(pending());
  return entry.running ??= active.run(new Set([...(active.getStore() ?? []), entry]), async () => {
    entry.executing = true;
    try {
      if (entry.retired === "failed") {
        await entry.retryRetirement!();
        entry.retired = "confirmed";
      }
      await entry.cleanup(); remove(entry);
    }
    catch (error) {
      // The encrypted journal now owns recovery; the next account preparation
      // reads it before it can launch another provider.
      if (entry.retired === "confirmed" && error instanceof RetiredCredentialRecoveryError) { remove(entry); return; }
      warn(entry, error);
      throw pending();
    } finally { entry.executing = false; }
  }).finally(() => { entry.running = undefined; });
}

/** A retirement event gets one cleanup attempt. Already-retired failures retry
 * only on the next same-account action, never on an idle timer or SQL scan. */
export function retainAiCredentialCleanup(input: {
  // Accept legacy Google home metadata for compatibility. Only the explicit
  // bindRetainedAiCredentialHome mapping grants home-to-account authority.
  scope: RetainedAiCleanupScope; cleanup: () => Promise<void>; retired?: Promise<void>; retryRetirement?: () => Promise<void>; home?: string;
}): () => Promise<void> {
  const scopeKey = key(input.scope);
  const entries = retained.get(scopeKey) ?? new Set<Cleanup>();
  const existing = [...entries].find(entry => entry.cleanup === input.cleanup);
  if (existing) return () => attempt(existing);
  const entry: Cleanup = { scope: { ...input.scope }, home: input.home, cleanup: input.cleanup, retryRetirement: input.retryRetirement,
    retired: input.retired ? "pending" : "confirmed" };
  entries.add(entry); retained.set(scopeKey, entries);
  if (input.retired) void input.retired.then(() => {
    entry.retired = "confirmed";
    return attempt(entry).catch(() => undefined);
  }, (error) => { entry.retired = "failed"; warn(entry, error); });
  return () => attempt(entry);
}

export async function reconcileRetainedAiCleanup(scope: RetainedAiCleanupScope): Promise<void> {
  await Promise.resolve();
  const scopeKey = key(scope);
  if (cleaningScope(scope)) return;
  for (const entry of [...(retained.get(scopeKey) ?? [])]) await attempt(entry);
}

export function bindRetainedAiCredentialHome(home: string, scope: RetainedAiCleanupScope): () => void {
  const bound = { ...scope };
  homes.set(home, bound);
  return () => { if (homes.get(home) === bound) homes.delete(home); };
}
export async function reconcileRetainedAiCleanupForHome(home: string): Promise<void> {
  const scope = homes.get(home);
  if (!scope || cleaningScope(scope)) return;
  for (const entry of [...(retained.get(key(scope)) ?? [])]) {
    if (entry.home === home) await attempt(entry);
  }
}
export function retainAiCredentialCleanupForHome(home: string, input: {
  cleanup: () => Promise<void>; retired?: Promise<void>; retryRetirement?: () => Promise<void>;
}): (() => Promise<void>) | undefined {
  const scope = homes.get(home);
  if (scope) return retainAiCredentialCleanup({ ...input, scope, home });
}
