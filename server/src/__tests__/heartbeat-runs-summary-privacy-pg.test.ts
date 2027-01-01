import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { agentRoutes } from "../routes/agents.js";
import { errorHandler } from "../middleware/index.js";

const externalDatabaseUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_RUN_LOG_PRIVACY_TEST_DATABASE_URL");
const embeddedPostgresSupport = externalDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("heartbeat-runs board SQL pushdown privacy parity", { concurrent: false }, () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const previousPrivacyMode = process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;

  beforeAll(async () => {
    if (!externalDatabaseUrl) tempDb = await startEmbeddedPostgresTestDatabase("paperclip-runs-summary-pg-");
    db = createDb(externalDatabaseUrl ?? tempDb!.connectionString);
    process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = "enforce";
  }, 120_000);

  afterEach(async () => {
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(companyMemberships);
    await db.delete(companies);
    await db.delete(authUsers);
  });

  afterAll(async () => {
    if (previousPrivacyMode === undefined) delete process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
    else process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = previousPrivacyMode;
    await tempDb?.cleanup();
    if (externalDatabaseUrl) await db.$client.end({ timeout: 1 });
  });

  function createBoardApp(companyId: string, userId: string) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = {
        type: "board",
        userId,
        source: "cloud_tenant",
        isInstanceAdmin: false,
        companyIds: [companyId],
      };
      next();
    });
    app.use("/api", agentRoutes(db));
    app.use(errorHandler);
    return app;
  }

  async function seedRuns() {
    const companyId = randomUUID();
    const privateAgentId = randomUUID();
    const maintenanceAgentId = randomUUID();
    const ownerUserId = `owner-${randomUUID()}`;
    const memberUserId = `member-${randomUUID()}`;
    const privateIssueId = randomUUID();
    const privateRunId = randomUUID();
    const companyRunId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Board Pushdown Parity",
      issuePrefix: "BPP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(authUsers).values([ownerUserId, memberUserId].map((id) => ({
      id,
      name: id === ownerUserId ? "Owner User" : "Member User",
      email: `${id}@example.test`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    })));
    await db.insert(companyMemberships).values([ownerUserId, memberUserId].map((principalId) => ({
      companyId,
      principalType: "user",
      principalId,
      status: "active",
      membershipRole: "operator",
    })));
    await db.insert(agents).values([
      {
        id: privateAgentId,
        companyId,
        name: "Private Worker",
        role: "engineer",
        adapterType: "process",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
      {
        id: maintenanceAgentId,
        companyId,
        name: "Company Worker",
        role: "engineer",
        adapterType: "process",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
    ]);
    await db.insert(issues).values({
      id: privateIssueId,
      companyId,
      title: "Private Board Task",
      status: "in_progress",
      visibility: "private",
      createdByUserId: ownerUserId,
      issueNumber: 1,
      identifier: "BPP-1",
    });
    const now = new Date();
    await db.insert(heartbeatRuns).values([
      {
        id: privateRunId,
        companyId,
        agentId: privateAgentId,
        scopeKind: "issue",
        issueId: privateIssueId,
        invocationSource: "assignment",
        status: "failed",
        error: "private issue failure details",
        contextSnapshot: { issueId: privateIssueId, wakeReason: "issue_assigned" },
        resultJson: { summary: "private issue summary text" },
        createdAt: new Date(now.getTime() - 1000),
        updatedAt: now,
      },
      {
        id: companyRunId,
        companyId,
        agentId: maintenanceAgentId,
        scopeKind: "company",
        issueId: null,
        invocationSource: "timer",
        status: "failed",
        error: "company maintenance failure details",
        contextSnapshot: { wakeReason: "scheduled_check" },
        resultJson: { summary: "company maintenance summary text" },
        createdAt: now,
        updatedAt: now,
      },
    ]);

    return { companyId, ownerUserId, memberUserId, privateRunId, companyRunId };
  }

  it.each([
    ["summary", "?summary=true&limit=50"],
    ["latestFailuresOnly", "?summary=true&latestFailuresOnly=true&limit=50"],
    ["full", "?limit=50"],
  ])("enforces private-issue redaction for non-owner board members in %s mode while keeping company runs readable", async (_mode, query) => {
    const fixture = await seedRuns();
    const memberApp = createBoardApp(fixture.companyId, fixture.memberUserId);
    const ownerApp = createBoardApp(fixture.companyId, fixture.ownerUserId);

    const memberRes = await request(memberApp)
      .get(`/api/companies/${fixture.companyId}/heartbeat-runs${query}`)
      .expect(200);

    const memberPrivateRow = memberRes.body.find((row: { id: string }) => row.id === fixture.privateRunId);
    const memberCompanyRow = memberRes.body.find((row: { id: string }) => row.id === fixture.companyRunId);

    expect(memberPrivateRow).toBeDefined();
    expect(memberPrivateRow.redacted).toBe(true);
    expect(memberPrivateRow.error).toBeUndefined();
    expect(memberPrivateRow.resultJson).toBeUndefined();

    expect(memberCompanyRow).toBeDefined();
    expect(memberCompanyRow.redacted).toBeUndefined();
    expect(memberCompanyRow.error).toBe("company maintenance failure details");
    expect(memberCompanyRow.resultJson).toEqual({ summary: "company maintenance summary text" });

    const ownerRes = await request(ownerApp)
      .get(`/api/companies/${fixture.companyId}/heartbeat-runs${query}`)
      .expect(200);

    const ownerPrivateRow = ownerRes.body.find((row: { id: string }) => row.id === fixture.privateRunId);
    expect(ownerPrivateRow).toBeDefined();
    expect(ownerPrivateRow.redacted).toBeUndefined();
    expect(ownerPrivateRow.error).toBe("private issue failure details");
    expect(ownerPrivateRow.resultJson).toEqual({ summary: "private issue summary text" });
  });
});
