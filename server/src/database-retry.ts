/**
 * Transient connection codes, including wrapped Drizzle errors: postgres.js's
 * own codes, plus the Node socket codes it passes through when the TCP connect
 * or DNS lookup fails. A host with several addresses fails with an
 * AggregateError that carries the first attempt's code (for example ETIMEDOUT).
 * EPIPE is a query write to a pooled socket that the server or a proxy had
 * already closed.
 */
const transientDbConnectionCodes = new Set([
  "CONNECT_TIMEOUT",
  "CONNECTION_CLOSED",
  "CONNECTION_ENDED",
  "CONNECTION_DESTROYED",
  "ETIMEDOUT",
  "ECONNREFUSED",
  "ECONNRESET",
  "EPIPE",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "EAI_AGAIN",
]);

function hasDbConnectionErrorCode(error: unknown, matches: (code: string) => boolean): boolean {
  for (let current: unknown = error; current instanceof Error; current = current.cause) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && matches(code)) return true;
  }
  return false;
}

/**
 * PgBouncer (including Neon `-pooler` hosts) fast-fails a query with this
 * pooler error (SQLSTATE 08P01) while it has no server connection and its last
 * login to Postgres failed, for example just after the database restarted. The
 * statement never reaches Postgres. PgBouncer attempts a new login only once
 * its `server_login_retry` interval (default 5 seconds) has passed since the
 * previous attempt, so an immediate replay is fast-failed again.
 */
const POOLER_LOGIN_FAILURE_PREFIX = "server login has been failing";

export function isPoolerLoginFailure(error: unknown): boolean {
  for (let current: unknown = error; current instanceof Error; current = current.cause) {
    if ((current as { code?: unknown }).code === "08P01" && current.message.startsWith(POOLER_LOGIN_FAILURE_PREFIX)) {
      return true;
    }
  }
  return false;
}

const PROXY_AUTHENTICATION_TIMEOUT_MESSAGE = "Authentication timed out";

export function isProxyAuthenticationTimeout(error: unknown): boolean {
  for (let current: unknown = error; current instanceof Error; current = current.cause) {
    if ((current as { code?: unknown }).code === "XX000" && current.message === PROXY_AUTHENTICATION_TIMEOUT_MESSAGE) {
      return true;
    }
  }
  return false;
}

/**
 * Neon's proxy sends this exact text (its `COULD_NOT_CONNECT` constant) with
 * SQLSTATE XX000 when it cannot open its own TCP/TLS connection to the compute
 * node, for example while the compute restarts. The proxy has not forwarded
 * anything to Postgres, so no statement ran. Proxy errors that carry the
 * compute's own message (`Couldn't connect to compute node: ...` in proxy logs)
 * reach the client with Postgres's message instead and do not match.
 */
const COMPUTE_NODE_CONNECT_FAILURE_MESSAGE = "Couldn't connect to compute node";

export function isComputeNodeConnectFailure(error: unknown): boolean {
  for (let current: unknown = error; current instanceof Error; current = current.cause) {
    if ((current as { code?: unknown }).code === "XX000" && current.message === COMPUTE_NODE_CONNECT_FAILURE_MESSAGE) {
      return true;
    }
  }
  return false;
}

export function isTransientDbConnectionError(error: unknown): boolean {
  return hasDbConnectionErrorCode(error, (code) => transientDbConnectionCodes.has(code))
    || isPoolerLoginFailure(error)
    || isProxyAuthenticationTimeout(error)
    || isComputeNodeConnectFailure(error);
}

/**
 * postgres.js rejects every query issued after this process called
 * `sql.end()` with `CONNECTION_ENDED`. Unlike a dropped socket, it never comes
 * from the database or the network: the pool was ended locally.
 */
export function isEndedDbPoolError(error: unknown): boolean {
  return hasDbConnectionErrorCode(error, (code) => code === "CONNECTION_ENDED");
}

/** Longer than PgBouncer's default `server_login_retry` (5 seconds). */
export const POOLER_LOGIN_RETRY_WAIT_MS = 5_250;
/** Time for a pooler login that a replay started to finish. */
export const POOLER_LOGIN_SETTLE_WAIT_MS = 500;

/**
 * Retry only an explicitly idempotent operation, such as a known read-only
 * lookup or receipt-protected synchronization. Neither a SQL prefix nor a
 * connection error message proves replay safety: a disconnected write may
 * already have committed. Callers own this proof for the entire callback.
 *
 * Two replays allow for a pool-wide recycle where the first replay draws
 * another stale socket. The pauses give the driver time to replace them.
 * The first pooler login failure is followed by a pause past PgBouncer's
 * default login retry interval, so the next replay (or another client's
 * query) starts a fresh login. A later pooler login failure gets a shorter
 * pause, which gives that login time to finish.
 * Persistent failures still propagate after three total attempts.
 */
export async function retryIdempotentDatabaseOperation<T>(run: () => Promise<T>): Promise<T> {
  let waitedForPoolerLoginRetry = false;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      if (attempt >= 2 || !isTransientDbConnectionError(error)) throw error;
      let pause = 50 * (attempt + 1);
      if (isPoolerLoginFailure(error)) {
        pause = waitedForPoolerLoginRetry ? POOLER_LOGIN_SETTLE_WAIT_MS : POOLER_LOGIN_RETRY_WAIT_MS;
        waitedForPoolerLoginRetry = true;
      }
      await new Promise((resolve) => setTimeout(resolve, pause));
    }
  }
}

export async function retryIdempotentDatabaseWave<
  const T extends readonly (() => PromiseLike<unknown>)[],
>(
  operations: T,
  options?: {
    nonRetriedIndices?: readonly number[];
    stopWhenNullIndex?: number;
  },
): Promise<{ [K in keyof T]: PromiseSettledResult<Awaited<ReturnType<T[K]>>> }> {
  const nonRetriedSet = new Set(options?.nonRetriedIndices ?? []);
  const stopWhenNullIndex = options?.stopWhenNullIndex;
  const settled: PromiseSettledResult<unknown>[] = await Promise.allSettled(
    operations.map((op) => op()),
  );

  let waitedForPoolerLoginRetry = false;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (stopWhenNullIndex !== undefined) {
      const guard = settled[stopWhenNullIndex];
      if (guard?.status === "fulfilled" && guard.value == null) break;
    }

    const hasTerminalFailure = settled.some(
      (entry, index) =>
        entry.status === "rejected" &&
        (nonRetriedSet.has(index) || !isTransientDbConnectionError(entry.reason)),
    );

    const retryIndices: number[] = [];
    if (hasTerminalFailure) {
      if (stopWhenNullIndex !== undefined) {
        const guard = settled[stopWhenNullIndex];
        if (
          guard?.status === "rejected" &&
          !nonRetriedSet.has(stopWhenNullIndex) &&
          isTransientDbConnectionError(guard.reason)
        ) {
          retryIndices.push(stopWhenNullIndex);
        }
      }
    } else {
      for (let index = 0; index < settled.length; index += 1) {
        const entry = settled[index]!;
        if (
          !nonRetriedSet.has(index) &&
          entry.status === "rejected" &&
          isTransientDbConnectionError(entry.reason)
        ) {
          retryIndices.push(index);
        }
      }
    }

    if (retryIndices.length === 0) break;

    let pause = 50 * (attempt + 1);
    if (
      retryIndices.some((index) => {
        const entry = settled[index];
        return entry?.status === "rejected" && isPoolerLoginFailure(entry.reason);
      })
    ) {
      pause = waitedForPoolerLoginRetry
        ? POOLER_LOGIN_SETTLE_WAIT_MS
        : POOLER_LOGIN_RETRY_WAIT_MS;
      waitedForPoolerLoginRetry = true;
    }
    await new Promise((resolve) => setTimeout(resolve, pause));

    const retried = await Promise.allSettled(
      retryIndices.map((index) => operations[index]!()),
    );
    for (let i = 0; i < retryIndices.length; i += 1) {
      settled[retryIndices[i]!] = retried[i]!;
    }
  }

  return settled as unknown as {
    [K in keyof T]: PromiseSettledResult<Awaited<ReturnType<T[K]>>>;
  };
}
