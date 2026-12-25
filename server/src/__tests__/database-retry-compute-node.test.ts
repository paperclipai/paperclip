import { describe, expect, it } from "vitest";
import { companies } from "@paperclipai/db";
import type { Db } from "@paperclipai/db";

import {
  isComputeNodeConnectFailure,
  isTransientDbConnectionError,
  retryIdempotentDatabaseOperation,
} from "../database-retry.js";
import { instanceSettingsService } from "../services/instance-settings.js";

/**
 * Neon's proxy sends this ErrorResponse (SQLSTATE XX000) when it cannot open
 * its own connection to the compute node. postgres.js surfaces it as a
 * `PostgresError` with that code and message (see
 * `packages/db/src/postgres-type-fetch-failure.test.ts`), and Drizzle wraps it
 * as the cause of a `Failed query` error (Sentry PAPERCLIP-BACKEND-CY).
 */
function computeNodeUnavailable(query = 'select "id" from "companies"'): Error {
  const proxy = Object.assign(new Error("Couldn't connect to compute node"), {
    name: "PostgresError",
    code: "XX000",
    severity: "ERROR",
  });
  return new Error(`Failed query: ${query}\nparams: `, { cause: proxy });
}

function companiesDb(read: () => Promise<Array<{ id: string }>>): Db {
  return {
    select: () => ({
      from: (table: unknown) => {
        if (table !== companies) throw new Error("Unexpected table queried");
        return { then: (onFulfilled: (rows: Array<{ id: string }>) => unknown, onRejected?: (error: unknown) => unknown) => read().then(onFulfilled, onRejected) };
      },
    }),
  } as unknown as Db;
}

describe("Neon proxy compute connection failure classification", () => {
  it("treats the proxy's compute connect failure as a transient connection failure", () => {
    expect(isComputeNodeConnectFailure(computeNodeUnavailable())).toBe(true);
    expect(isTransientDbConnectionError(computeNodeUnavailable())).toBe(true);
  });

  it("does not treat the same text with another code or another XX000 error as transient", () => {
    const otherCode = Object.assign(new Error("Couldn't connect to compute node"), { code: "57P01" });
    const otherInternal = Object.assign(new Error("Couldn't connect to compute node: permission denied"), { code: "XX000" });
    const uncoded = new Error("Couldn't connect to compute node");
    for (const error of [otherCode, otherInternal, uncoded]) {
      const wrapped = new Error("Failed query: select 1", { cause: error });
      expect(isComputeNodeConnectFailure(wrapped)).toBe(false);
      expect(isTransientDbConnectionError(wrapped)).toBe(false);
    }
  });

  it("still propagates the failure after three attempts when the compute node stays unreachable", async () => {
    let calls = 0;
    await expect(retryIdempotentDatabaseOperation(async () => {
      calls += 1;
      throw computeNodeUnavailable();
    })).rejects.toThrow(/Failed query: select "id" from "companies"/);
    expect(calls).toBe(3);
  });
});

describe("instanceSettingsService.listCompanyIds after a compute connect failure", () => {
  it("replays the read-only company id list", async () => {
    let calls = 0;
    const db = companiesDb(async () => {
      calls += 1;
      if (calls === 1) throw computeNodeUnavailable();
      return [{ id: "company-a" }, { id: "company-b" }];
    });

    await expect(instanceSettingsService(db, { runtimeEnv: {} }).listCompanyIds())
      .resolves.toEqual(["company-a", "company-b"]);
    expect(calls).toBe(2);
  });
});
