import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { companies, createDb, environmentLeases } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { getCompanyStopStatus } from "../services/company-emergency-stop.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres stop-status perf tests: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("getCompanyStopStatus single-pass unconfirmed lease scan", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db!: ReturnType<typeof createDb>;
  let prefixCounter = 0;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-stop-status-perf-");
    db = createDb(database.connectionString);
  }, 90000);

  afterAll(async () => {
    await database?.cleanup();
  });

  async function createStoppedCompany(stoppedAt: Date | null = new Date()) {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: `Stop status perf ${++prefixCounter}`,
      issuePrefix: `SP${prefixCounter}`,
      status: "paused",
      pauseReason: "emergency_stop",
      stoppedAt,
    });
    return companyId;
  }

  async function captureQueries<T>(fn: () => Promise<T>): Promise<{ result: T; queries: string[] }> {
    const clientOptions = (
      db.$client as unknown as { options: { debug?: (_conn: unknown, query: string) => void } }
    ).options;
    const previousDebug = clientOptions.debug;
    const queries: string[] = [];
    clientOptions.debug = (_conn: unknown, query: string) => {
      queries.push(query);
    };
    try {
      const result = await fn();
      return { result, queries };
    } finally {
      clientOptions.debug = previousDebug;
    }
  }

  function countUnconfirmedLeaseScans(queries: string[]): number {
    return queries.filter(
      (q) =>
        q.includes('"environment_leases"') &&
        !q.includes("'remoteExecutionTermination'"),
    ).length;
  }

  function countAllLeaseQueries(queries: string[]): number {
    return queries.filter((q) => q.includes('"environment_leases"')).length;
  }

  async function insertUnconfirmedLeases(companyId: string, totalCount: number) {
    const baseTime = Date.now() - totalCount * 1000;
    const rows = Array.from({ length: totalCount }, (_, index) => {
      const updatedAt = new Date(baseTime + index * 1000);
      const kind = index % 4;
      if (kind === 0) {
        return {
          id: randomUUID(),
          companyId,
          status: "active",
          provider: "daytona",
          providerLeaseId: `sbx-active-${index}`,
          cleanupStatus: "pending",
          updatedAt,
        };
      }
      if (kind === 1) {
        return {
          id: randomUUID(),
          companyId,
          status: "pending_cleanup",
          provider: "daytona",
          providerLeaseId: `sbx-pending-${index}`,
          cleanupStatus: "pending",
          updatedAt,
        };
      }
      if (kind === 2) {
        return {
          id: randomUUID(),
          companyId,
          status: "retained",
          provider: "daytona",
          providerLeaseId: `sbx-retained-${index}`,
          cleanupStatus: "pending",
          updatedAt,
        };
      }
      return {
        id: randomUUID(),
        companyId,
        status: "released",
        provider: "daytona",
        providerLeaseId: `sbx-failed-${index}`,
        cleanupStatus: "failed",
        failureReason: "teardown_failed",
        updatedAt,
      };
    });
    if (rows.length > 0) {
      await db.insert(environmentLeases).values(rows);
    }
    return rows;
  }

  it("returns zero counts and empty list in one unconfirmed-lease scan when 0 leases match", async () => {
    const stoppedAt = new Date(Date.now() - 5000);
    const companyId = await createStoppedCompany(stoppedAt);
    await db.insert(environmentLeases).values({
      companyId,
      status: "released",
      provider: "daytona",
      providerLeaseId: "sbx-done-0",
      cleanupStatus: "success",
      releasedAt: new Date(stoppedAt.getTime() + 1000),
    });

    const { result, queries } = await captureQueries(() => getCompanyStopStatus(db, companyId));

    expect(result.unconfirmedLeaseCount).toBe(0);
    expect(result.liveProviderSandboxes).toBe(0);
    expect(result.unconfirmedLeases).toEqual([]);
    expect(result.terminationReceipts).toBe(1);
    expect(result.verifiedStopped).toBe(true);
    expect(countUnconfirmedLeaseScans(queries)).toBe(1);
    expect(countAllLeaseQueries(queries)).toBe(2);
  });

  it("returns all 5 matching leases and exact counts in one unconfirmed-lease scan", async () => {
    const companyId = await createStoppedCompany();
    const inserted = await insertUnconfirmedLeases(companyId, 5);

    const { result, queries } = await captureQueries(() => getCompanyStopStatus(db, companyId));

    expect(result.unconfirmedLeaseCount).toBe(5);
    expect(result.liveProviderSandboxes).toBe(5);
    expect(result.unconfirmedLeases).toHaveLength(5);
    expect(result.unconfirmedLeases[0]?.leaseId).toBe(inserted[4]?.id);
    expect(result.unconfirmedLeases[4]?.leaseId).toBe(inserted[0]?.id);
    expect(result.verifiedStopped).toBe(false);
    expect(countUnconfirmedLeaseScans(queries)).toBe(1);
    expect(countAllLeaseQueries(queries)).toBe(2);
  });

  it("reflects all 30 matching leases in aggregate counts while capping unconfirmedLeases at 25 in one scan", async () => {
    const companyId = await createStoppedCompany();
    const inserted = await insertUnconfirmedLeases(companyId, 30);

    const { result, queries } = await captureQueries(() => getCompanyStopStatus(db, companyId));

    expect(result.unconfirmedLeaseCount).toBe(30);
    expect(result.liveProviderSandboxes).toBe(30);
    expect(result.unconfirmedLeases).toHaveLength(25);
    expect(result.unconfirmedLeases[0]?.leaseId).toBe(inserted[29]?.id);
    expect(result.unconfirmedLeases[24]?.leaseId).toBe(inserted[5]?.id);
    expect(result.verifiedStopped).toBe(false);
    expect(countUnconfirmedLeaseScans(queries)).toBe(1);
    expect(countAllLeaseQueries(queries)).toBe(2);
  });

  it("throws 404 when the company does not exist", async () => {
    await expect(getCompanyStopStatus(db, randomUUID())).rejects.toMatchObject({
      status: 404,
      message: "Company not found",
    });
  });
});
