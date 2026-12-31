import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  isPoolerLoginFailure,
  isTransientDbConnectionError,
  POOLER_LOGIN_RETRY_WAIT_MS,
  POOLER_LOGIN_SETTLE_WAIT_MS,
  retryIdempotentDatabaseOperation,
  retryIdempotentDatabaseWave,
} from "../database-retry.js";

/**
 * The chain Drizzle produced in production (Sentry PAPERCLIP-BACKEND-BS) and in
 * a local run against PgBouncer 1.24.1 after its Postgres server dropped every
 * connection: PgBouncer's `check_fast_fail` answers the query with SQLSTATE
 * 08P01 before any server connection is assigned.
 */
function poolerLoginFailure(): Error {
  const pooler = Object.assign(
    new Error("server login has been failing, cached error: server conn crashed? (server_login_retry)"),
    { name: "PostgresError", code: "08P01", severity: "ERROR" },
  );
  return new Error("Failed query: insert into \"user\" (\"id\") values ($1)\nparams: user-1", { cause: pooler });
}

function socketFailure(code: string): Error {
  const driver = Object.assign(new Error(`write ${code} pooler.example.internal:5432`), { code });
  return new Error("Failed query: select 1", { cause: driver });
}

describe("PgBouncer login fast-fail classification", () => {
  it("treats the pooler's cached login failure as a transient connection failure", () => {
    expect(isPoolerLoginFailure(poolerLoginFailure())).toBe(true);
    expect(isTransientDbConnectionError(poolerLoginFailure())).toBe(true);
  });

  it("does not treat other protocol violations or the same text with another code as a pooler login failure", () => {
    const otherProtocolViolation = Object.assign(new Error("invalid message format"), { code: "08P01" });
    const otherCode = Object.assign(new Error("server login has been failing, cached error: x"), { code: "XX000" });
    for (const error of [otherProtocolViolation, otherCode]) {
      const wrapped = new Error("Failed query: select 1", { cause: error });
      expect(isPoolerLoginFailure(wrapped)).toBe(false);
      expect(isTransientDbConnectionError(wrapped)).toBe(false);
    }
  });
});

describe("retryIdempotentDatabaseOperation after a pooler login failure", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("waits past the pooler's login retry interval before the first replay", async () => {
    let calls = 0;
    const result = retryIdempotentDatabaseOperation(async () => {
      calls += 1;
      if (calls === 1) throw poolerLoginFailure();
      return "served";
    });
    await vi.advanceTimersByTimeAsync(POOLER_LOGIN_RETRY_WAIT_MS - 1);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toBe("served");
    expect(calls).toBe(2);
    expect(POOLER_LOGIN_RETRY_WAIT_MS).toBeGreaterThan(5_000);
  });

  it("gives a login that the first replay started time to finish", async () => {
    let calls = 0;
    const result = retryIdempotentDatabaseOperation(async () => {
      calls += 1;
      if (calls <= 2) throw poolerLoginFailure();
      return "served";
    });
    await vi.advanceTimersByTimeAsync(POOLER_LOGIN_RETRY_WAIT_MS);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(POOLER_LOGIN_SETTLE_WAIT_MS - 1);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toBe("served");
    expect(calls).toBe(3);
  });

  it("uses the long wait when a stale pooled socket fails before the pooler error", async () => {
    // The local PgBouncer reproduction showed this order: the first write hit
    // a closed socket, and the replay received the pooler's cached failure.
    let calls = 0;
    const result = retryIdempotentDatabaseOperation(async () => {
      calls += 1;
      if (calls === 1) throw socketFailure("CONNECTION_CLOSED");
      if (calls === 2) throw poolerLoginFailure();
      return "served";
    });
    await vi.advanceTimersByTimeAsync(50);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(POOLER_LOGIN_RETRY_WAIT_MS - 1);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toBe("served");
    expect(calls).toBe(3);
  });

  it("propagates a persistent pooler login failure after three attempts", async () => {
    let calls = 0;
    const result = retryIdempotentDatabaseOperation(async () => {
      calls += 1;
      throw poolerLoginFailure();
    });
    const settled = result.then(() => null, (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(POOLER_LOGIN_RETRY_WAIT_MS + POOLER_LOGIN_SETTLE_WAIT_MS);
    const failure = await settled;
    expect(isPoolerLoginFailure(failure)).toBe(true);
    expect(calls).toBe(3);
  });

  it("keeps the short pauses for socket-level failures", async () => {
    let calls = 0;
    const result = retryIdempotentDatabaseOperation(async () => {
      calls += 1;
      if (calls <= 2) throw socketFailure("ECONNRESET");
      return "served";
    });
    await vi.advanceTimersByTimeAsync(150);
    await expect(result).resolves.toBe("served");
    expect(calls).toBe(3);
  });
});

describe("retryIdempotentDatabaseWave after a pooler login failure", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("shares the pooler login retry and settle waits across failed reads in a wave", async () => {
    let firstCalls = 0;
    let secondCalls = 0;
    const wave = retryIdempotentDatabaseWave([
      async () => {
        firstCalls += 1;
        if (firstCalls <= 2) throw poolerLoginFailure();
        return "first";
      },
      async () => {
        secondCalls += 1;
        if (secondCalls === 1) throw socketFailure("CONNECTION_CLOSED");
        return "second";
      },
    ]);

    await vi.advanceTimersByTimeAsync(POOLER_LOGIN_RETRY_WAIT_MS - 1);
    expect(firstCalls).toBe(1);
    expect(secondCalls).toBe(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(firstCalls).toBe(2);
    expect(secondCalls).toBe(2);

    await vi.advanceTimersByTimeAsync(POOLER_LOGIN_SETTLE_WAIT_MS - 1);
    expect(firstCalls).toBe(2);

    await vi.advanceTimersByTimeAsync(1);
    await expect(wave).resolves.toEqual([
      { status: "fulfilled", value: "first" },
      { status: "fulfilled", value: "second" },
    ]);
    expect(firstCalls).toBe(3);
    expect(secondCalls).toBe(2);
  });
});
