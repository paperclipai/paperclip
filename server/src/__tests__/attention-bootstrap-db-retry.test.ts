import { describe, expect, it, vi } from "vitest";
import { getTableName } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { dismissalByKey, loadCompanyAttentionConfig } from "../services/attention.js";

const companyId = "00000000-0000-4000-8000-000000000001";
const userId = "paperclip-id:00000000-0000-4000-8000-000000000002";

/**
 * The cause chain Sentry recorded for PAPERCLIP-BACKEND-CG: Drizzle wraps the
 * AggregateError that Node raises when every database address fails to
 * connect. Node copies the first attempt's code onto the AggregateError.
 */
function connectTimedOut() {
  const attempts = [
    Object.assign(new Error("connect ETIMEDOUT 203.0.113.10:5432"), { code: "ETIMEDOUT" }),
    Object.assign(new Error("connect ENETUNREACH 2001:db8::10:5432 - Local (:::0)"), { code: "ENETUNREACH" }),
  ];
  const aggregate = Object.assign(new AggregateError(attempts), { code: "ETIMEDOUT" });
  return new Error("Failed query: select ... from \"inbox_dismissals\"", { cause: aggregate });
}

function fakeDb(rowsByTable: Record<string, unknown[]>, failures: Record<string, Error[]>) {
  const attempts = new Map<string, number>();
  const select = vi.fn(() => ({
    from(table: Parameters<typeof getTableName>[0]) {
      const name = getTableName(table);
      const run = async () => {
        const attempt = attempts.get(name) ?? 0;
        attempts.set(name, attempt + 1);
        const failure = failures[name]?.[attempt];
        if (failure) throw failure;
        return rowsByTable[name] ?? [];
      };
      const query = {
        where() { return query; },
        then<T, R>(resolve: (rows: unknown[]) => T, reject?: (error: unknown) => R) {
          return run().then(resolve, reject);
        },
      };
      return query;
    },
  }));
  return { db: { select } as unknown as Db, attempts };
}

describe("attention bootstrap reads replay after a transient connection failure", () => {
  it("replays the inbox dismissal read when the database connect times out", async () => {
    const dismissedAt = new Date("2026-12-23T17:00:00.000Z");
    const { db, attempts } = fakeDb(
      {
        inbox_dismissals: [
          { itemKey: "approval:abc", kind: "dismiss", dismissedAt, snoozedUntil: null, fingerprint: "fp-1" },
        ],
      },
      { inbox_dismissals: [connectTimedOut()] },
    );

    const dismissals = await dismissalByKey(db, companyId, userId);

    expect(attempts.get("inbox_dismissals")).toBe(2);
    expect(dismissals.get("approval:abc")).toEqual({
      kind: "dismiss",
      dismissedAt,
      snoozedUntil: null,
      fingerprint: "fp-1",
    });
  });

  it("replays the company attention config read when the database connect times out", async () => {
    const { db, attempts } = fakeDb(
      {
        companies: [{ issuePrefix: "ACME", defaultDecisionOwnerUserId: "user-1", budgetOwnerUserId: null }],
      },
      { companies: [connectTimedOut()] },
    );

    const config = await loadCompanyAttentionConfig(db, companyId);

    expect(attempts.get("companies")).toBe(2);
    expect(config).toEqual({ prefix: "ACME", defaultDecisionOwnerUserId: "user-1", budgetOwnerUserId: null });
  });

  it("does not replay a non-connection failure", async () => {
    const failure = new Error("Failed query", {
      cause: Object.assign(new Error("permission denied for table inbox_dismissals"), { code: "42501" }),
    });
    const { db, attempts } = fakeDb({}, { inbox_dismissals: [failure] });

    await expect(dismissalByKey(db, companyId, userId)).rejects.toBe(failure);
    expect(attempts.get("inbox_dismissals")).toBe(1);
  });

  it("gives up after three attempts when the database stays unreachable", async () => {
    const { db, attempts } = fakeDb(
      {},
      { inbox_dismissals: [connectTimedOut(), connectTimedOut(), connectTimedOut()] },
    );

    await expect(dismissalByKey(db, companyId, userId)).rejects.toThrow("Failed query");
    expect(attempts.get("inbox_dismissals")).toBe(3);
  });

  it("does not read when there is no user", async () => {
    const { db, attempts } = fakeDb({}, {});

    expect((await dismissalByKey(db, companyId, null)).size).toBe(0);
    expect(attempts.size).toBe(0);
  });
});
