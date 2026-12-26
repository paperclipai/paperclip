import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, authUsers, companies, companyMemberships, createDb, heartbeatRuns, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { registerServerAdapter, unregisterServerAdapter } from "../adapters/index.ts";

vi.mock("../telemetry.js", () => ({ getTelemetryClient: () => ({ track: vi.fn() }) }));

import { heartbeatService } from "../services/heartbeat.ts";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;
const BLOCKING_ADAPTER = "foreign_queued_lock_blocking_test";

let releaseRuns: () => void = () => undefined;
const runsReleased = new Promise<void>((resolve) => { releaseRuns = resolve; });

describeEmbeddedPostgres("issue execution claim behind another agent's queued run", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-foreign-queued-lock-");
    db = createDb(tempDb.connectionString);
    registerServerAdapter({
      type: BLOCKING_ADAPTER,
      execute: async () => {
        await runsReleased;
        return { exitCode: 0, signal: null, timedOut: false, summary: "done" };
      },
      testEnvironment: async () => ({ adapterType: BLOCKING_ADAPTER, status: "pass", checks: [], testedAt: new Date().toISOString() }),
    });
  }, 30_000);

  afterAll(async () => {
    releaseRuns();
    unregisterServerAdapter(BLOCKING_ADAPTER);
    await tempDb?.cleanup();
  });

  it("starts the assignee's run although another agent's never-started run holds the task", async () => {
    const heartbeat = heartbeatService(db);
    const companyId = randomUUID();
    const developerId = randomUUID();
    const ctoId = randomUUID();
    const issueId = randomUUID();
    const ctoRunId = randomUUID();
    await db.insert(companies).values({
      id: companyId, name: "Foreign lock", issuePrefix: `F${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false, defaultResponsibleUserId: "foreign-owner",
    });
    await db.insert(authUsers).values({ id: "foreign-owner", name: "Owner", email: "foreign-owner@example.test", createdAt: new Date(), updatedAt: new Date() }).onConflictDoNothing();
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "foreign-owner", status: "active", membershipRole: "owner" });
    for (const [id, name, role] of [[developerId, "Developer", "engineer"], [ctoId, "CTO", "cto"]] as const) {
      await db.insert(agents).values({
        id, companyId, name, role, status: "idle", adapterType: BLOCKING_ADAPTER, adapterConfig: {},
        runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } }, permissions: {},
      });
    }
    await db.insert(heartbeatRuns).values({
      id: ctoRunId, companyId, agentId: ctoId, invocationSource: "automation", triggerDetail: "system", status: "queued",
      contextSnapshot: { issueId, taskId: issueId, wakeReason: "issue_continuation_needed" },
    });
    await db.insert(issues).values({
      id: issueId, companyId, title: "Delegated task", status: "todo", assigneeAgentId: developerId,
      executionRunId: ctoRunId, executionLockedAt: new Date(),
    });

    await db.insert(heartbeatRuns).values({
      companyId, agentId: ctoId, invocationSource: "automation", triggerDetail: "system", status: "running",
      startedAt: new Date(), contextSnapshot: {},
    });
    await db.insert(heartbeatRuns).values({
      companyId, agentId: developerId, invocationSource: "assignment", triggerDetail: "system", status: "queued",
      contextSnapshot: { issueId, taskId: issueId, wakeReason: "issue_assigned" },
    });

    await heartbeat.resumeQueuedRuns();

    await expect.poll(async () => (await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.agentId, developerId), eq(heartbeatRuns.status, "running")))).length,
    { timeout: 30_000, interval: 100 }).toBe(1);
    releaseRuns();
  }, 120_000);
});
