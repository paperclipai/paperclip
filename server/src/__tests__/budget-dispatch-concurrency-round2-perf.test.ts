import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  accountingDb,
  agents,
  budgetPolicies,
  companies,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  issues,
} from "@paperclipai/db";
import { and, eq, sql } from "drizzle-orm";
import {
  DATABASE_WORK_CHANNEL,
  databaseWorkPending,
  enableDatabaseWorkNotifications,
  reconcileDatabaseWork,
  signalDatabaseWork,
  subscribeDatabaseWork,
  withSingleStatementDatabaseWork,
} from "@paperclipai/db/work-signals";
import { createPostgresRunDispatchAdapter } from "../modules/run-dispatch/adapters/postgres.js";
import { reserveRunBudget } from "../services/budget-reservations.js";
import { DELIVERY_QUEUES } from "../services/delivery-work-notifications.js";
import {
  createRound2IntakeAdmitHarness,
  getRound2IntakeAdmitDatabaseSupport,
  type Round2IntakeAdmitHarness,
} from "./helpers/round2-intake-admit-fixture.js";

const { externalDatabaseUrl, supported } = await getRound2IntakeAdmitDatabaseSupport();

describe.skipIf(!supported)("Round 2 budget reservation and dispatch concurrency, work-signal fences, and adapter locks", () => {
  let harness: Round2IntakeAdmitHarness;

  beforeAll(async () => {
    harness = await createRound2IntakeAdmitHarness(
      externalDatabaseUrl,
      "paperclip-budget-dispatch-conc-r2-",
    );
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await harness?.teardown();
  });

  it("reserves nonzero reservationCents when policy publication overlaps reserveRunBudget", async () => {
    const { db, databaseUrl, seedFixture } = harness;
    const fixture = await seedFixture({ runStatus: "running" });
    const writerDb = createDb(databaseUrl, { maxConnections: 2 });
    let releasePolicyTx!: () => void;
    const policyTxGate = new Promise<void>((resolve) => {
      releasePolicyTx = resolve;
    });
    let resolveLocksHeld!: () => void;
    const locksHeldPromise = new Promise<void>((resolve) => {
      resolveLocksHeld = resolve;
    });

    try {
      const policyPublishPromise = writerDb.transaction(async (tx) => {
        await tx
          .select({ id: companies.id })
          .from(companies)
          .where(eq(companies.id, fixture.companyId))
          .for("no key update");
        await tx
          .select({ id: agents.id })
          .from(agents)
          .where(and(eq(agents.companyId, fixture.companyId), eq(agents.id, fixture.agentId)))
          .for("no key update");
        await tx.insert(budgetPolicies).values({
          companyId: fixture.companyId,
          scopeType: "agent",
          scopeId: fixture.agentId,
          metric: "billed_cents",
          windowKind: "calendar_month_utc",
          amount: 1000,
          reservationCents: "400",
          warnPercent: 80,
          hardStopEnabled: true,
          notifyEnabled: true,
          isActive: true,
        });
        await tx
          .update(companies)
          .set({ updatedAt: sql`clock_timestamp()` })
          .where(eq(companies.id, fixture.companyId));
        resolveLocksHeld();
        await policyTxGate;
      });

      await locksHeldPromise;
      const acctConn = accountingDb(db);
      const prevAcctTx = acctConn.transaction;
      let fallbackTxEntered = 0;
      acctConn.transaction = (async function (this: unknown, ...args: Parameters<typeof prevAcctTx>) {
        fallbackTxEntered += 1;
        releasePolicyTx();
        return prevAcctTx.apply(this, args);
      }) as typeof prevAcctTx;

      try {
        const reservePromise = reserveRunBudget(
          db,
          fixture.companyId,
          fixture.runId,
          null,
          {},
          undefined,
          fixture.agentId,
        );
        const [, reservation] = await Promise.all([policyPublishPromise, reservePromise]);
        expect(fallbackTxEntered).toBe(1);
        expect(Number(reservation.amountCents)).toBe(400);
      } finally {
        acctConn.transaction = prevAcctTx;
      }
    } finally {
      releasePolicyTx();
      await writerDb.$client.end({ timeout: 1 });
    }
  });

  it("registers real pre-write work-signal intent and retains uncertain single-statement writes until the statement fence lock releases", async () => {
    const { db, databaseUrl } = harness;
    const events: string[] = [];
    const topic = DELIVERY_QUEUES.budgetEnforcement;
    const unsub = subscribeDatabaseWork(accountingDb(db), topic, (event) => {
      events.push(event);
    });
    const holderDb = createDb(databaseUrl, { maxConnections: 1 });
    let releaseBackendLock!: () => void;
    const backendLockGate = new Promise<void>((resolve) => {
      releaseBackendLock = resolve;
    });
    let resolveBackendHeld!: () => void;
    const backendHeldPromise = new Promise<void>((resolve) => {
      resolveBackendHeld = resolve;
    });

    try {
      let capturedToken = "";
      let backendHolderPromise: Promise<void> | null = null;
      await expect(
        withSingleStatementDatabaseWork(
          accountingDb(db),
          async (workConn, { statementFenceToken }) => {
            capturedToken = statementFenceToken;
            await signalDatabaseWork(workConn, topic, "company-hint");
            backendHolderPromise = holderDb.transaction(async (tx) => {
              await tx.execute(
                sql`select pg_advisory_xact_lock(hashtextextended(${statementFenceToken}, 0))`,
              );
              resolveBackendHeld();
              await backendLockGate;
            });
            await backendHeldPromise;
            throw new Error("simulated connection reset during CTE execution");
          },
        ),
      ).rejects.toThrow("simulated connection reset during CTE execution");

      expect(capturedToken).toBeTruthy();
      expect(events).toEqual(["intent"]);
      expect(databaseWorkPending(accountingDb(db), topic)).toBe(true);

      await reconcileDatabaseWork(accountingDb(db), topic);
      expect(databaseWorkPending(accountingDb(db), topic)).toBe(true);
      expect(events).toEqual(["intent"]);

      releaseBackendLock();
      await backendHolderPromise;
      await reconcileDatabaseWork(accountingDb(db), topic);
      expect(databaseWorkPending(accountingDb(db), topic)).toBe(false);
      expect(events).toEqual(["intent", "settled"]);

      events.length = 0;
      await expect(
        withSingleStatementDatabaseWork(accountingDb(db), async (workConn) => {
          await signalDatabaseWork(workConn, topic, "aborted-hint");
          await accountingDb(db).execute(sql`select 1 from "nonexistent_table_for_work_signal_abort_test"`);
        }),
      ).rejects.toThrow();
      expect(databaseWorkPending(accountingDb(db), topic)).toBe(false);
      expect(events).toEqual(["intent", "settled"]);
    } finally {
      releaseBackendLock();
      unsub();
      await holderDb.$client.end({ timeout: 1 });
    }
  });

  it("falls back cleanly across Drizzle error.cause 55P03 on held-row NOWAIT conflicts in dispatchResolvedInteractionIfCurrent and keeps legacy http runs on held-lock dispatch", async () => {
    const { db, databaseUrl, primaryMeter, readCombinedMeter, seedFixture } = harness;
    const fixture = await seedFixture({ runStatus: "running" });
    await db.update(issues).set({ executionRunId: fixture.runId }).where(eq(issues.id, fixture.issueId));
    const reservation = await reserveRunBudget(
      db,
      fixture.companyId,
      fixture.runId,
      null,
      { issueId: fixture.issueId },
      undefined,
      fixture.agentId,
    );

    const holderDb = createDb(databaseUrl, { maxConnections: 1 });
    const adapter = createPostgresRunDispatchAdapter(db);
    try {
      let releaseDispatchHold!: () => void;
      const dispatchHoldGate = new Promise<void>((resolve) => {
        releaseDispatchHold = resolve;
      });
      let resolveDispatchHeld!: () => void;
      const dispatchHeldPromise = new Promise<void>((resolve) => {
        resolveDispatchHeld = resolve;
      });

      const holdTxPromise = holderDb.transaction(async (tx) => {
        await tx
          .select({ id: companies.id })
          .from(companies)
          .where(eq(companies.id, fixture.companyId))
          .for("update");
        resolveDispatchHeld();
        await dispatchHoldGate;
      });
      await dispatchHeldPromise;

      const acctConn = accountingDb(db);
      const prevAcctTx = acctConn.transaction;
      let dispatchFallbackEntered = 0;
      acctConn.transaction = (async function (this: unknown, ...args: Parameters<typeof prevAcctTx>) {
        dispatchFallbackEntered += 1;
        releaseDispatchHold();
        return prevAcctTx.apply(this, args);
      }) as typeof prevAcctTx;

      try {
        const [, outcome] = await Promise.all([
          holdTxPromise,
          adapter.dispatchResolvedInteractionIfCurrent({
            companyId: fixture.companyId,
            runId: fixture.runId,
            expectedStatus: "running",
            reservationId: reservation.id,
            enforceContinuationOwnership: false,
            now: new Date(),
            dispatch: async () => "dispatched-after-55p03-fallback",
          }),
        ]);
        expect(dispatchFallbackEntered).toBeGreaterThanOrEqual(1);
        expect(outcome.dispatched).toBe(true);
        if (outcome.dispatched) {
          expect(await outcome.resultPromise).toBe("dispatched-after-55p03-fallback");
        }
      } finally {
        releaseDispatchHold();
        acctConn.transaction = prevAcctTx;
      }
    } finally {
      await holderDb.$client.end({ timeout: 1 });
    }

    const httpFixture = await seedFixture({
      runStatus: "running",
      adapterType: "http",
      runtimeMode: "legacy",
    });
    await db
      .update(issues)
      .set({ executionRunId: httpFixture.runId })
      .where(eq(issues.id, httpFixture.issueId));
    const httpReservation = await reserveRunBudget(
      db,
      httpFixture.companyId,
      httpFixture.runId,
      null,
      { issueId: httpFixture.issueId },
      undefined,
      httpFixture.agentId,
    );
    let loggedBeforeDispatchEntry: string[] = [];
    primaryMeter.startLog();
    const beforeGate = readCombinedMeter();
    const httpOutcome = await adapter.dispatchResolvedInteractionIfCurrent({
      companyId: httpFixture.companyId,
      runId: httpFixture.runId,
      expectedStatus: "running",
      reservationId: httpReservation.id,
      enforceContinuationOwnership: false,
      now: new Date(),
      dispatch: async () => {
        loggedBeforeDispatchEntry = primaryMeter.stopLog().map((entry) => entry.sql.trim());
        return "http-dispatched-under-lock";
      },
    });
    const afterGate = readCombinedMeter();
    expect(httpOutcome.dispatched).toBe(true);
    if (httpOutcome.dispatched) {
      expect(await httpOutcome.resultPromise).toBe("http-dispatched-under-lock");
    }
    expect(afterGate.transactions - beforeGate.transactions).toBeGreaterThanOrEqual(2);
    expect(
      loggedBeforeDispatchEntry.some((stmt) => /for\s+update/i.test(stmt) && /"heartbeat_runs"/i.test(stmt)),
    ).toBe(true);
    expect(loggedBeforeDispatchEntry.at(-1) ?? "").toMatch(/^update\s+"heartbeat_runs"/i);
  });

  it("returns 1 CTE row from reserveRunBudget and emits commit-bound notifications when DB work notifications are enabled", async () => {
    const { databaseUrl, seedFixture } = harness;
    const fixture = await seedFixture({ runStatus: "running" });
    const notifyDb = createDb(databaseUrl);
    const notifyAccDb = accountingDb(notifyDb);
    const listener = createDb(databaseUrl, { maxConnections: 1 });
    enableDatabaseWorkNotifications(notifyDb);

    const receivedPayloads: Array<{ topic: string; hints?: string[] }> = [];
    const listenSub = await listener.$client.listen(DATABASE_WORK_CHANNEL, (payload) => {
      receivedPayloads.push(JSON.parse(payload) as { topic: string; hints?: string[] });
    });

    const observedReserveCteRowCounts: number[] = [];
    const origAccExecute = notifyAccDb.execute.bind(notifyAccDb);
    const accSpy = vi
      .spyOn(notifyAccDb, "execute")
      .mockImplementation((async (...args: Parameters<typeof origAccExecute>) => {
        const res = await origAccExecute(...args);
        const rows = Array.isArray(res)
          ? res
          : ((res as { rows?: unknown[] } | null | undefined)?.rows ?? []);
        if (
          rows.length > 0 &&
          typeof rows[0] === "object" &&
          rows[0] !== null &&
          "amount_cents" in (rows[0] as Record<string, unknown>) &&
          "provider_started_at" in (rows[0] as Record<string, unknown>)
        ) {
          observedReserveCteRowCounts.push(rows.length);
        }
        return res;
      }) as typeof notifyAccDb.execute);

    try {
      const reservation = await reserveRunBudget(
        notifyDb,
        fixture.companyId,
        fixture.runId,
        null,
        { issueId: fixture.issueId },
        undefined,
        fixture.agentId,
      );
      expect(reservation.reused).toBe(false);
      await vi.waitFor(
        () =>
          expect(
            receivedPayloads.some(
              (p) =>
                p.topic === DELIVERY_QUEUES.budgetEnforcement &&
                (p.hints ?? []).includes(fixture.companyId),
            ),
          ).toBe(true),
        { timeout: 5_000 },
      );
      expect(observedReserveCteRowCounts).toEqual([1]);
    } finally {
      accSpy.mockRestore();
      await listenSub.unlisten();
      await notifyDb.$client.end({ timeout: 1 });
      await listener.$client.end({ timeout: 1 });
    }
  });
});
