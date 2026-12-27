import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { accountingDb, companies, createDb } from "@paperclipai/db";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import {
  pendingCompanyAccountingQueueCount,
  withAccountingTransaction,
  withOperationAccountingTransaction,
  withPipelinedCompanyLockAccountingTransaction,
} from "../services/accounting-transaction.js";
import { subscribeCompanyLiveEvents } from "../services/live-events.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

describeEmbeddedPostgres("accountingDb pool isolation and per-company queue", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  const companyId = randomUUID();
  const secondCompanyId = randomUUID();

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-accounting-pool-");
    db = createDb(temporary.connectionString);
    await db.insert(companies).values([
      { id: companyId, name: "Accounting pool company", issuePrefix: "APC" },
      { id: secondCompanyId, name: "Accounting pool second", issuePrefix: "APS" },
    ]);
  }, 60_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await temporary?.cleanup();
  });

  it("routes top-level accounting transactions to accountingDb with zero primary-pool waits or statements and leaves foreground reads unblocked under contention", async () => {
    const connectionString = temporary!.connectionString;
    const isolatedDb = createDb(connectionString, { maxConnections: 2 });
    const accountingPool = accountingDb(isolatedDb);
    expect(accountingPool).not.toBe(isolatedDb);
    const mainMeter = meterDatabaseStatements(isolatedDb, connectionString);
    const accountingMeter = meterDatabaseStatements(accountingPool, connectionString);
    try {
      const mainBefore = mainMeter.read();
      const accountingBefore = accountingMeter.read();

      await withAccountingTransaction(isolatedDb, companyId, async (tx) => {
        await tx.execute(sql`select 1`);
      });
      await withOperationAccountingTransaction(isolatedDb, companyId, async (tx) => {
        await tx.execute(sql`select 1`);
      });
      await withPipelinedCompanyLockAccountingTransaction(
        isolatedDb,
        companyId,
        async (tx) => {
          const [company] = await tx.select({ id: companies.id }).from(companies).where(eq(companies.id, companyId));
          return { company };
        },
        async (tx) => {
          await tx.execute(sql`select 1`);
        },
      );

      const mainAfterHelpers = mainMeter.read();
      const accountingAfterHelpers = accountingMeter.read();
      expect(mainAfterHelpers.statements - mainBefore.statements).toBe(0);
      expect(mainAfterHelpers.waits - mainBefore.waits).toBe(0);
      expect(accountingAfterHelpers.statements - accountingBefore.statements).toBeGreaterThan(0);
      expect(accountingAfterHelpers.waits - accountingBefore.waits).toBeGreaterThan(0);

      let enteredFirst!: () => void;
      const firstEntered = new Promise<void>((resolve) => {
        enteredFirst = resolve;
      });
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      const order: number[] = [];
      let activeSameCompany = 0;
      let peakSameCompany = 0;

      const first = withAccountingTransaction(isolatedDb, companyId, async (tx) => {
        activeSameCompany += 1;
        peakSameCompany = Math.max(peakSameCompany, activeSameCompany);
        order.push(0);
        await tx.execute(sql`select 1`);
        enteredFirst();
        await firstGate;
        activeSameCompany -= 1;
        return 0;
      });

      const contending = Array.from({ length: 11 }, (_, idx) =>
        withAccountingTransaction(isolatedDb, companyId, async (tx) => {
          activeSameCompany += 1;
          peakSameCompany = Math.max(peakSameCompany, activeSameCompany);
          order.push(idx + 1);
          await tx.execute(sql`select 1`);
          activeSameCompany -= 1;
          return idx + 1;
        }),
      );

      try {
        await firstEntered;
        expect(pendingCompanyAccountingQueueCount(isolatedDb)).toBe(1);

        const fgMainBefore = mainMeter.read();
        const fgAccBefore = accountingMeter.read();
        const rows = await isolatedDb.select({ id: companies.id }).from(companies).where(eq(companies.id, companyId));
        expect(rows).toHaveLength(1);
        expect(mainMeter.read().statements - fgMainBefore.statements).toBe(1);
        expect(mainMeter.read().waits - fgMainBefore.waits).toBe(1);
        expect(accountingMeter.read().statements - fgAccBefore.statements).toBe(0);
        expect(accountingMeter.read().waits - fgAccBefore.waits).toBe(0);

        const settlementMainBefore = mainMeter.read();
        await Promise.all([
          withOperationAccountingTransaction(isolatedDb, companyId, async (tx) => {
            await tx.execute(sql`select 1`);
          }),
          withOperationAccountingTransaction(isolatedDb, secondCompanyId, async (tx) => {
            await tx.execute(sql`select 1`);
          }),
        ]);
        expect(mainMeter.read().statements - settlementMainBefore.statements).toBe(0);
        expect(mainMeter.read().waits - settlementMainBefore.waits).toBe(0);
      } finally {
        releaseFirst();
      }

      const results = await Promise.all([first, ...contending]);
      expect(results).toEqual(Array.from({ length: 12 }, (_, i) => i));
      expect(order).toEqual(Array.from({ length: 12 }, (_, i) => i));
      expect(peakSameCompany).toBe(1);
      expect(pendingCompanyAccountingQueueCount(isolatedDb)).toBe(0);
    } finally {
      accountingMeter.uninstall();
      mainMeter.uninstall();
      await isolatedDb.$client.end({ timeout: 1 });
    }
  });

  it("keeps PgTransaction callers on their caller transaction, preserves post-commit publication semantics, and drains queue keys on errors", async () => {
    const connectionString = temporary!.connectionString;
    const isolatedDb = createDb(connectionString);
    const accountingPool = accountingDb(isolatedDb);
    const mainMeter = meterDatabaseStatements(isolatedDb, connectionString);
    const accountingMeter = meterDatabaseStatements(accountingPool, connectionString);
    const publishedActions: string[] = [];
    const unsubscribe = subscribeCompanyLiveEvents(companyId, (event) => {
      if (event.type === "activity.logged" && typeof event.payload.action === "string") {
        publishedActions.push(event.payload.action);
      }
    });
    try {
      const accBeforeTx = accountingMeter.read();
      const mainBeforeTx = mainMeter.read();

      await isolatedDb.transaction(async (tx) => {
        await withAccountingTransaction(tx as unknown as typeof isolatedDb, companyId, async (innerTx, publications) => {
          await innerTx.execute(sql`select 1`);
          publications.push({
            companyId,
            payload: { actorType: "system", actorId: "test", action: "accounting.tx_committed", entityType: "company", entityId: companyId },
            pluginEvent: null,
          });
        });
        await withOperationAccountingTransaction(tx as unknown as typeof isolatedDb, companyId, async (innerTx, publications) => {
          await innerTx.execute(sql`select 1`);
          publications.push({
            companyId,
            payload: { actorType: "system", actorId: "test", action: "accounting.op_tx_committed", entityType: "company", entityId: companyId },
            pluginEvent: null,
          });
        });
      });

      expect(accountingMeter.read().statements - accBeforeTx.statements).toBe(0);
      expect(accountingMeter.read().waits - accBeforeTx.waits).toBe(0);
      expect(mainMeter.read().statements - mainBeforeTx.statements).toBeGreaterThan(0);
      expect(mainMeter.read().waits - mainBeforeTx.waits).toBeGreaterThan(0);
      expect(publishedActions).toEqual(["accounting.tx_committed", "accounting.op_tx_committed"]);

      publishedActions.length = 0;
      await expect(
        withAccountingTransaction(isolatedDb, companyId, async (_tx, publications) => {
          publications.push({
            companyId,
            payload: { actorType: "system", actorId: "test", action: "accounting.rolled_back", entityType: "company", entityId: companyId },
            pluginEvent: null,
          });
          throw new Error("rollback_accounting");
        }),
      ).rejects.toThrow("rollback_accounting");
      expect(publishedActions).toEqual([]);
      expect(pendingCompanyAccountingQueueCount(isolatedDb)).toBe(0);

      let insidePublishedCount = -1;
      await withAccountingTransaction(isolatedDb, companyId, async (_tx, publications) => {
        publications.push({
          companyId,
          payload: { actorType: "system", actorId: "test", action: "accounting.top_level_committed", entityType: "company", entityId: companyId },
          pluginEvent: null,
        });
        insidePublishedCount = publishedActions.length;
      });
      expect(insidePublishedCount).toBe(0);
      expect(publishedActions).toEqual(["accounting.top_level_committed"]);
      expect(pendingCompanyAccountingQueueCount(isolatedDb)).toBe(0);

      const originalTx = isolatedDb.transaction.bind(isolatedDb);
      let reentered = false;
      const txSpy = vi.spyOn(isolatedDb, "transaction").mockImplementation(async (callback, config) => {
        const value = await originalTx(callback, config);
        if (!reentered) {
          reentered = true;
          await withAccountingTransaction(isolatedDb, companyId, async (innerTx) => {
            await innerTx.execute(sql`select 1`);
          });
        }
        return value;
      });
      try {
        const accBeforeSpy = accountingMeter.read();
        const mainBeforeSpy = mainMeter.read();
        await withAccountingTransaction(isolatedDb, companyId, async (innerTx) => {
          await innerTx.execute(sql`select 1`);
        });
        await withOperationAccountingTransaction(isolatedDb, companyId, async (innerTx) => {
          await innerTx.execute(sql`select 1`);
        });
        expect(reentered).toBe(true);
        expect(accountingMeter.read().statements - accBeforeSpy.statements).toBe(0);
        expect(mainMeter.read().statements - mainBeforeSpy.statements).toBeGreaterThan(0);
      } finally {
        txSpy.mockRestore();
      }
    } finally {
      unsubscribe();
      accountingMeter.uninstall();
      mainMeter.uninstall();
      await isolatedDb.$client.end({ timeout: 1 });
    }
  });
});
