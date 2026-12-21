import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { instanceSettingsService } from "../services/instance-settings.js";

// Production failure shape: Drizzle wraps the postgres.js error, whose code
// says the pooled socket was closed before the query could be written.
function droppedConnectionError(code = "CONNECTION_CLOSED") {
  const cause = Object.assign(new Error(`write ${code} pooled-db-host:5432`), { code });
  return new Error('Failed query: select "id" from "companies"\nparams: ', { cause });
}

function companiesDb(outcomes: Array<Error | string[]>, options: { transaction?: boolean } = {}) {
  const select = vi.fn(() => ({
    from: () => {
      const outcome = outcomes.shift() ?? [];
      const rows = outcome instanceof Error ? null : outcome.map((id) => ({ id }));
      return {
        then: <T>(onFulfilled: (value: Array<{ id: string }>) => T, onRejected?: (reason: unknown) => T) =>
          (rows ? Promise.resolve(rows) : Promise.reject(outcome)).then(onFulfilled, onRejected),
      };
    },
  }));
  const db = {
    select,
    insert: vi.fn(),
    update: vi.fn(),
    transaction: vi.fn(),
    ...(options.transaction ? { rollback: vi.fn() } : {}),
  };
  return { db: db as unknown as Db, select };
}

describe("instanceSettingsService.listCompanyIds", () => {
  it("replays the read-only company list after a dropped pooled connection", async () => {
    const { db, select } = companiesDb([droppedConnectionError(), ["company-a", "company-b"]]);

    await expect(instanceSettingsService(db).listCompanyIds()).resolves.toEqual(["company-a", "company-b"]);
    expect(select).toHaveBeenCalledTimes(2);
  });

  it("propagates a persistent connection failure after the replay budget", async () => {
    const error = droppedConnectionError();
    const { db, select } = companiesDb([error, error, error, ["never-read"]]);

    await expect(instanceSettingsService(db).listCompanyIds()).rejects.toBe(error);
    expect(select).toHaveBeenCalledTimes(3);
  });

  it("does not replay a non-connection failure", async () => {
    const error = new Error('Failed query: select "id" from "companies"', {
      cause: Object.assign(new Error("permission denied for table companies"), { code: "42501" }),
    });
    const { db, select } = companiesDb([error, ["company-a"]]);

    await expect(instanceSettingsService(db).listCompanyIds()).rejects.toBe(error);
    expect(select).toHaveBeenCalledTimes(1);
  });

  it("does not replay inside a transaction, whose lost connection cannot recover", async () => {
    const error = droppedConnectionError();
    const { db, select } = companiesDb([error, ["company-a"]], { transaction: true });

    await expect(instanceSettingsService(db).listCompanyIds()).rejects.toBe(error);
    expect(select).toHaveBeenCalledTimes(1);
  });
});
