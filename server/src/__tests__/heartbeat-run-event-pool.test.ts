import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  agents,
  afterTransactionCommit,
  companies,
  createDb,
  databaseStatementCount,
  heartbeatRunEvents,
  heartbeatRuns,
  issues,
  runEventsDb,
  subscribeDatabaseWork,
} from "@paperclipai/db";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import { DELIVERY_QUEUES } from "../services/delivery-work-notifications.js";
import { appendHeartbeatRunEvent, appendHeartbeatRunEventBatch } from "../services/heartbeat-run-events.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const externalTestDatabaseUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_ATOMIC_EVENTS_TEST_DATABASE_URL");
const embeddedPostgresSupport = externalTestDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("runEventsDb pool isolation and statement counting", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  const companyId = "30000000-0000-4000-8000-000000000101";
  const agentId = "30000000-0000-4000-8000-000000000102";
  let ordinal = 10;

  const makeRun = async (title: string) => {
    const id = `30000000-0000-4000-8000-${String(ordinal++).padStart(12, "0")}`;
    const [issue] = await db.insert(issues).values({ companyId, title }).returning();
    await db.insert(heartbeatRuns).values({
      id,
      companyId,
      agentId,
      status: "running",
      nativeIssueId: issue!.id,
      runtimeMode: "native",
    });
    return id;
  };
  const readEvents = (id: string) => db.select().from(heartbeatRunEvents)
    .where(eq(heartbeatRunEvents.runId, id)).orderBy(heartbeatRunEvents.seq);
  const nativeEvent = (runId: string, sourceSeq: number, eventType = "item.delta") => ({
    companyId,
    agentId,
    runId,
    eventType,
    stream: "system",
    level: "info",
    payload: { prpEvent: { sourceSeq } },
    nativeSource: {
      sourceInstanceId: "native-writer",
      sourceEventId: `native-writer:${sourceSeq}`,
      sourceSeq,
      protocolSchemaVersion: 1,
      canonicalPayload: { sourceSeq },
    },
  });

  beforeAll(async () => {
    if (!externalTestDatabaseUrl) temporary = await startEmbeddedPostgresTestDatabase("paperclip-run-events-pool-");
    const connectionString = externalTestDatabaseUrl ?? temporary!.connectionString;
    db = createDb(connectionString);
    await db.insert(companies).values({ id: companyId, name: "Pool isolation", issuePrefix: "PLI" }).onConflictDoNothing();
    await db.insert(agents).values({ id: agentId, companyId, name: "Pool agent" }).onConflictDoNothing();
  }, 60_000);

  afterAll(async () => {
    try {
      if (externalTestDatabaseUrl && db) {
        await db.delete(heartbeatRunEvents).where(eq(heartbeatRunEvents.companyId, companyId));
        await db.delete(heartbeatRuns).where(eq(heartbeatRuns.companyId, companyId));
        await db.delete(issues).where(eq(issues.companyId, companyId));
        await db.delete(agents).where(eq(agents.companyId, companyId));
        await db.delete(companies).where(eq(companies.id, companyId));
      }
    } finally {
      await db?.$client.end({ timeout: 1 });
      await temporary?.cleanup();
    }
  });

  it("routes top-level run event appends to runEventsDb with zero main-pool statements while keeping transactions and post-commit signals on tx", async () => {
    const connectionString = externalTestDatabaseUrl ?? temporary!.connectionString;
    const runId = await makeRun("Run events pool isolation");
    const isolatedDb = createDb(connectionString);
    const runEventsPool = runEventsDb(isolatedDb);
    expect(runEventsPool).not.toBe(isolatedDb);
    const mainMeter = meterDatabaseStatements(isolatedDb, connectionString);
    const runEventsMeter = meterDatabaseStatements(runEventsPool, connectionString);
    const wakes: string[] = [];
    const unsubscribe = subscribeDatabaseWork(isolatedDb, DELIVERY_QUEUES.chatNativeProgress, event => { wakes.push(event); });
    try {
      const mainBefore = mainMeter.read();
      const poolBefore = runEventsMeter.read();

      await appendHeartbeatRunEvent(isolatedDb, {
        companyId, agentId, runId, eventType: "run.performance.span", stream: "system", level: "info", message: "span",
        payload: { ok: true },
      });
      await appendHeartbeatRunEventBatch(isolatedDb, [
        { companyId, agentId, runId, eventType: "stdout", message: "batch-1" },
        { companyId, agentId, runId, eventType: "stdout", message: "batch-2" },
      ]);
      await appendHeartbeatRunEvent(isolatedDb, nativeEvent(runId, 1, "tool.execution.progressed"));

      const mainAfterTopLevel = mainMeter.read();
      const poolAfterTopLevel = runEventsMeter.read();
      expect(mainAfterTopLevel.statements - mainBefore.statements).toBe(0);
      expect(poolAfterTopLevel.statements - poolBefore.statements).toBe(3);
      expect(wakes).toEqual(["settled"]);
      wakes.length = 0;

      const commitOrder: string[] = [];
      await isolatedDb.transaction(async tx => {
        afterTransactionCommit(() => { commitOrder.push("afterCommit"); });
        await appendHeartbeatRunEvent(tx as unknown as typeof isolatedDb, {
          companyId, agentId, runId, eventType: "stdout", message: "tx-ordinary",
        });
        await appendHeartbeatRunEvent(tx as unknown as typeof isolatedDb, nativeEvent(runId, 2, "tool.execution.progressed"));
        commitOrder.push("insideTx");
        expect(wakes).not.toContain("settled");
      });
      expect(commitOrder).toEqual(["insideTx", "afterCommit"]);
      expect(wakes).toEqual(["intent", "settled"]);
      expect(runEventsMeter.read().statements - poolAfterTopLevel.statements).toBe(0);
      expect(mainMeter.read().statements - mainAfterTopLevel.statements).toBeGreaterThan(0);

      wakes.length = 0;
      const poolBeforeRollback = runEventsMeter.read();
      const commitBeforeRollback = commitOrder.length;
      await expect(isolatedDb.transaction(async tx => {
        afterTransactionCommit(() => { commitOrder.push("shouldNotRun"); });
        await appendHeartbeatRunEvent(tx as unknown as typeof isolatedDb, {
          companyId, agentId, runId, eventType: "stdout", message: "rolled-back",
        });
        throw new Error("rollback_tx");
      })).rejects.toThrow("rollback_tx");
      expect(runEventsMeter.read().statements - poolBeforeRollback.statements).toBe(0);
      expect(commitOrder).toHaveLength(commitBeforeRollback);
      expect((await readEvents(runId)).map(row => row.message ?? row.eventType)).toEqual([
        "span", "batch-1", "batch-2", "tool.execution.progressed", "tx-ordinary", "tool.execution.progressed",
      ]);

      const mockRow = {
        id: 999, company_id: companyId, run_id: runId, agent_id: agentId, seq: 1,
        event_type: "stdout", stream: null, level: null, color: null, message: "mock-fallback",
        payload: null, source_instance_id: null, source_event_id: null, source_seq: null,
        source_payload_sha256: null, protocol_schema_version: null, created_at: new Date(),
      };
      let mockExecuteCalls = 0;
      const mockDb = {
        execute: async () => {
          mockExecuteCalls += 1;
          return [mockRow];
        },
      } as unknown as typeof isolatedDb;
      const mockSingle = await appendHeartbeatRunEvent(mockDb, {
        companyId, agentId, runId, eventType: "stdout", message: "mock-fallback",
      });
      const mockBatch = await appendHeartbeatRunEventBatch(mockDb, [
        { companyId, agentId, runId, eventType: "stdout", message: "mock-fallback" },
      ]);
      expect(mockExecuteCalls).toBe(2);
      expect(mockSingle.row.message).toBe("mock-fallback");
      expect(mockBatch[0]?.row.message).toBe("mock-fallback");
    } finally {
      unsubscribe();
      runEventsMeter.uninstall();
      mainMeter.uninstall();
      await isolatedDb.$client.end({ timeout: 1 });
    }
  });

  it("counts $client.unsafe run event appends in databaseStatementCount without double-counting transactions", async () => {
    const connectionString = externalTestDatabaseUrl ?? temporary!.connectionString;
    const runId = await makeRun("Run events statement counting");
    const isolatedDb = createDb(connectionString);
    const mainMeter = meterDatabaseStatements(isolatedDb, connectionString);
    const poolMeter = meterDatabaseStatements(runEventsDb(isolatedDb), connectionString);
    try {
      const beforeSingle = databaseStatementCount();
      await appendHeartbeatRunEvent(isolatedDb, {
        companyId, agentId, runId, eventType: "stdout", message: "single-unsafe",
      });
      expect(databaseStatementCount() - beforeSingle).toBe(1);

      const beforeBatch = databaseStatementCount();
      await appendHeartbeatRunEventBatch(isolatedDb, [
        { companyId, agentId, runId, eventType: "stdout", message: "batch-unsafe-1" },
        { companyId, agentId, runId, eventType: "stdout", message: "batch-unsafe-2" },
        { companyId, agentId, runId, eventType: "stdout", message: "batch-unsafe-3" },
      ]);
      expect(databaseStatementCount() - beforeBatch).toBe(1);

      const beforeNative = databaseStatementCount();
      await appendHeartbeatRunEvent(isolatedDb, nativeEvent(runId, 1, "item.delta"));
      expect(databaseStatementCount() - beforeNative).toBe(1);

      const poolBeforeTx = poolMeter.read().statements;
      const beforeTxCount = databaseStatementCount();
      await isolatedDb.transaction(async tx => {
        await appendHeartbeatRunEvent(tx as unknown as typeof isolatedDb, {
          companyId, agentId, runId, eventType: "stdout", message: "tx-counted-once",
        });
      });
      expect(poolMeter.read().statements - poolBeforeTx).toBe(0);
      expect(databaseStatementCount() - beforeTxCount).toBe(1);
      expect(mainMeter.read().statements).toBeGreaterThanOrEqual(3);
    } finally {
      poolMeter.uninstall();
      mainMeter.uninstall();
      await isolatedDb.$client.end({ timeout: 1 });
    }
  });
});
