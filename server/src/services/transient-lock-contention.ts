export const TRANSIENT_LOCK_CONTENTION_CODES: ReadonlySet<string> = new Set(["55P03", "40P01", "40001"]);

const DATABASE_QUERY_FAILED_CODE_PATTERN = /\bDatabase query failed \(([0-9A-Z]{5})\)/;

export function postgresErrorCode(error: unknown): string | null {
  for (let value = error, depth = 0; value && typeof value === "object" && depth < 4; depth += 1) {
    const code = (value as { code?: unknown }).code;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
    value = (value as { cause?: unknown }).cause;
  }
  if (error instanceof Error) {
    const match = DATABASE_QUERY_FAILED_CODE_PATTERN.exec(error.message);
    if (match?.[1]) return match[1];
  }
  return null;
}

export function isTransientLockContention(error: unknown): boolean {
  const code = postgresErrorCode(error);
  return code !== null && TRANSIENT_LOCK_CONTENTION_CODES.has(code);
}

export async function retryTransientLockContention<T>(write: () => Promise<T>, attempts = 5): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await write();
    } catch (error) {
      if (attempt >= attempts || !isTransientLockContention(error)) throw error;
      await new Promise(resolve => setTimeout(resolve, 100 * attempt));
    }
  }
}

export const DEADLOCK_DETECTED_CODE = "40P01";

/**
 * Runs a whole transaction again when PostgreSQL chose it as a deadlock victim.
 * The victim's transaction rolled back completely, so the next attempt starts
 * from committed state. The caller must reset any in-memory state that an
 * attempt changes; `attempt` starts at 1. Other errors are not retried.
 */
export async function retryDeadlockVictim<T>(transaction: (attempt: number) => Promise<T>, attempts = 3): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await transaction(attempt);
    } catch (error) {
      if (attempt >= attempts || postgresErrorCode(error) !== DEADLOCK_DETECTED_CODE) throw error;
      await new Promise(resolve => setTimeout(resolve, 50 * attempt + Math.floor(Math.random() * 50)));
    }
  }
}
