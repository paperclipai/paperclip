import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, heartbeatRuns } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../../__tests__/helpers/embedded-postgres.js";
import { QUEUED_RUN_AGING_MS } from "../heartbeat/queued-run-dispatch-order.js";
import { aliasedRun, queuedRunStalledSql } from "./stalled-queued-run-sql.js";

const support = await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("queuedRunStalledSql idle-agent watchdog", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("stalled-queued-run-sql-");
    db = createDb(database.connectionString);
  }, 60_000);

  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  });

  async function seedAgent(status: "idle" | "running" | "paused") {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const suffix = companyId.slice(0, 6).toUpperCase();
    await db.insert(companies).values({
      id: companyId,
      name: `Stalled SQL Co ${suffix}`,
      issuePrefix: `S${suffix}`,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Queue Agent",
      role: "engineer",
      adapterType: "process",
      status,
    });
    return { companyId, agentId };
  }

  async function isStalled(runId: string, at: Date): Promise<boolean> {
    const [row] = await db
      .select({ stalled: queuedRunStalledSql(aliasedRun("heartbeat_runs"), at) })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId));
    return Boolean(row?.stalled);
  }

  it("flags an aged queued run on an idle agent with zero running runs even when no other runs passed it over", async () => {
    const { companyId, agentId } = await seedAgent("idle");
    const now = new Date();
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "queued",
      invocationSource: "automation",
      triggerDetail: "system",
      createdAt: new Date(now.getTime() - QUEUED_RUN_AGING_MS - 60_000),
      updatedAt: new Date(now.getTime() - QUEUED_RUN_AGING_MS - 60_000),
    });

    expect(await isStalled(runId, now)).toBe(true);
  });

  it("does not flag a queued run whose scheduledRetryAt has not yet aged past QUEUED_RUN_AGING_MS", async () => {
    const now = new Date();
    const recentAgent = await seedAgent("idle");
    const recentDueId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: recentDueId,
      companyId: recentAgent.companyId,
      agentId: recentAgent.agentId,
      status: "queued",
      invocationSource: "automation",
      triggerDetail: "system",
      createdAt: new Date(now.getTime() - QUEUED_RUN_AGING_MS - 600_000),
      scheduledRetryAt: new Date(now.getTime() - 60_000),
    });

    const futureAgent = await seedAgent("idle");
    const futureDueId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: futureDueId,
      companyId: futureAgent.companyId,
      agentId: futureAgent.agentId,
      status: "queued",
      invocationSource: "automation",
      triggerDetail: "system",
      createdAt: new Date(now.getTime() - QUEUED_RUN_AGING_MS - 300_000),
      scheduledRetryAt: new Date(now.getTime() + 600_000),
    });

    expect(await isStalled(recentDueId, now)).toBe(false);
    expect(await isStalled(futureDueId, now)).toBe(false);
  });

  it("does not flag a queued run on a paused agent or when an idle agent already has a running run", async () => {
    const now = new Date();
    const paused = await seedAgent("paused");
    const pausedRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: pausedRunId,
      companyId: paused.companyId,
      agentId: paused.agentId,
      status: "queued",
      invocationSource: "automation",
      triggerDetail: "system",
      createdAt: new Date(now.getTime() - QUEUED_RUN_AGING_MS - 60_000),
    });
    expect(await isStalled(pausedRunId, now)).toBe(false);

    const idleWithRunning = await seedAgent("idle");
    const queuedRunId = randomUUID();
    const activeRunId = randomUUID();
    await db.insert(heartbeatRuns).values([
      {
        id: queuedRunId,
        companyId: idleWithRunning.companyId,
        agentId: idleWithRunning.agentId,
        status: "queued",
        invocationSource: "automation",
        triggerDetail: "system",
        createdAt: new Date(now.getTime() - QUEUED_RUN_AGING_MS - 60_000),
      },
      {
        id: activeRunId,
        companyId: idleWithRunning.companyId,
        agentId: idleWithRunning.agentId,
        status: "running",
        invocationSource: "assignment",
        triggerDetail: "system",
        createdAt: new Date(now.getTime() - QUEUED_RUN_AGING_MS - 120_000),
        startedAt: new Date(now.getTime() - QUEUED_RUN_AGING_MS - 120_000),
      },
    ]);
    expect(await isStalled(queuedRunId, now)).toBe(false);
  });
});
