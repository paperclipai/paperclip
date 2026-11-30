import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agentWakeupRequests,
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueComments,
  issueRelations,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { runningProcesses } from "../adapters/index.ts";
import { issueRoutes } from "../routes/issues.js";
import { heartbeatService } from "../services/heartbeat.js";
import { ensureHumanRoleDefaultGrants } from "../services/principal-access-compatibility.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";

const mockAdapterExecute = vi.hoisted(() =>
  vi.fn(async () => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
    errorMessage: null,
    summary: "Reassign-with-comment route test run.",
    provider: "test",
    model: "test-model",
  })),
);

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return {
    ...actual,
    getServerAdapter: vi.fn(() => ({
      supportsLocalAgentJwt: false,
      execute: mockAdapterExecute,
    })),
  };
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres reassign-with-comment route tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

// A board comment sent together with a reassignment must reach the new
// assignee even while the task has an open blocker, the same way a plain
// comment does. Before the fix only an `issue_assigned` wake was queued, the
// dependency gate held it, and the comment was never delivered.
describeEmbeddedPostgres("reassign with a comment on a blocked issue", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-reassign-comment-blocked-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    mockAdapterExecute.mockClear();
    runningProcesses.clear();
    await drainHeartbeatRunsToQuiescence(db, heartbeatService(db));
    // Each case owns the whole disposable database.
    await db.execute(sql`TRUNCATE TABLE companies CASCADE`);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  function createApp(companyId: string) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).actor = {
        type: "board",
        userId: "board-user-1",
        companyIds: [companyId],
        memberships: [{ companyId, membershipRole: "owner", status: "active" }],
        source: "session",
        isInstanceAdmin: false,
      };
      next();
    });
    app.use("/api", issueRoutes(db, {} as any, {}));
    app.use(errorHandler);
    return app;
  }

  async function seedBlockedIssue() {
    const companyId = randomUUID();
    // The responsible user must exist for the run to pass execution setup.
    await db.insert(authUsers).values({
      id: "board-user-1",
      name: "Board",
      email: "board-user-1@fixture.invalid",
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    }).onConflictDoNothing();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `R${randomUUID().replace(/-/g, "").slice(0, 5).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "board-user-1",
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: "board-user-1",
      status: "active",
      membershipRole: "owner",
      updatedAt: new Date(),
    });
    await ensureHumanRoleDefaultGrants(db, {
      companyId,
      principalId: "board-user-1",
      membershipRole: "owner",
      grantedByUserId: null,
    });
    const [previousAgentId, nextAgentId] = [randomUUID(), randomUUID()];
    await db.insert(agents).values([previousAgentId, nextAgentId].map((id, index) => ({
      id,
      companyId,
      name: index === 0 ? "Previous Owner" : "Next Owner",
      role: "engineer",
      status: "active",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true } },
      permissions: {},
    })));
    const blockerId = randomUUID();
    const blockedIssueId = randomUUID();
    await db.insert(issues).values([
      { id: blockerId, companyId, title: "Open blocker", status: "todo", priority: "medium" },
      {
        id: blockedIssueId,
        companyId,
        title: "Blocked task",
        status: "blocked",
        priority: "high",
        assigneeAgentId: previousAgentId,
        createdAt: new Date(Date.now() - 60 * 60 * 1000),
      },
    ]);
    await db.insert(issueRelations).values({
      companyId,
      issueId: blockerId,
      relatedIssueId: blockedIssueId,
      type: "blocks",
    });
    return { companyId, previousAgentId, nextAgentId, blockerId, blockedIssueId };
  }

  async function runsFor(agentId: string, issueId: string) {
    return db
      .select({ id: heartbeatRuns.id, status: heartbeatRuns.status, contextSnapshot: heartbeatRuns.contextSnapshot })
      .from(heartbeatRuns)
      .where(and(
        eq(heartbeatRuns.agentId, agentId),
        sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`,
      ));
  }

  it("delivers the comment to the new assignee as a dependency-blocked interaction run", async () => {
    const seeded = await seedBlockedIssue();
    const app = createApp(seeded.companyId);

    const res = await request(app)
      .patch(`/api/issues/${seeded.blockedIssueId}`)
      .send({ assigneeAgentId: seeded.nextAgentId, comment: "Please take this over and tell me what is left." });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await drainHeartbeatRunsToQuiescence(db, heartbeatService(db));

    const [comment] = await db
      .select({ id: issueComments.id })
      .from(issueComments)
      .where(and(eq(issueComments.issueId, seeded.blockedIssueId), eq(issueComments.authorUserId, "board-user-1")));
    expect(comment).toBeDefined();

    const runs = await runsFor(seeded.nextAgentId, seeded.blockedIssueId);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.status).toBe("succeeded");
    expect(runs[0]!.contextSnapshot).toMatchObject({
      wakeCommentId: comment!.id,
      dependencyBlockedInteraction: true,
      unresolvedBlockerIssueIds: [seeded.blockerId],
    });
  });

  it("still holds a bare reassignment behind the blocker and records why", async () => {
    const seeded = await seedBlockedIssue();
    const app = createApp(seeded.companyId);

    const res = await request(app)
      .patch(`/api/issues/${seeded.blockedIssueId}`)
      .send({ assigneeAgentId: seeded.nextAgentId });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await drainHeartbeatRunsToQuiescence(db, heartbeatService(db));

    expect(await runsFor(seeded.nextAgentId, seeded.blockedIssueId)).toHaveLength(0);
    const held = await db
      .select({ status: agentWakeupRequests.status, reason: agentWakeupRequests.reason })
      .from(agentWakeupRequests)
      .where(and(
        eq(agentWakeupRequests.agentId, seeded.nextAgentId),
        sql`${agentWakeupRequests.payload} ->> 'issueId' = ${seeded.blockedIssueId}`,
      ));
    expect(held).toEqual([{ status: "skipped", reason: "issue_dependencies_blocked" }]);
  });
});
