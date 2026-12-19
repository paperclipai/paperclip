import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  assets,
  closeRegisteredClients,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueAttachments,
  issueComments,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { ensureHumanRoleDefaultGrants } from "../services/principal-access-compatibility.js";

const runningRun = vi.hoisted(() => ({
  id: "",
  companyId: "",
  agentId: "",
  runtimeMode: "legacy" as const,
  status: "running" as const,
  contextSnapshot: { issueId: "" },
  resultJson: {},
}));

vi.mock("../services/heartbeat.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/heartbeat.js")>();
  return {
    ...actual,
    heartbeatService: () => ({
      getRun: async () => runningRun,
      getRunIssueControl: async () => runningRun,
      getActiveRunForAgent: async () => null,
      getActiveRunIssueControlForAgent: async () => null,
      getQueuedAssignmentRunForIssue: async () => null,
      cancelRun: async () => runningRun,
      wakeup: async () => ({ id: "wake-1" }),
    }),
  };
});

const externalTestDatabaseUrl = process.env.PAPERCLIP_TEST_DATABASE_URL?.trim();
const embeddedPostgresSupport = externalTestDatabaseUrl
  ? { supported: true as const }
  : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("rejected reassignment handoff persistence", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    if (externalTestDatabaseUrl) db = createDb(externalTestDatabaseUrl);
    else {
      tempDb = await startEmbeddedPostgresTestDatabase("paperclip-handoff-rollback-");
      db = createDb(tempDb.connectionString);
    }
  }, 90_000);

  afterAll(async () => {
    if (externalTestDatabaseUrl) await closeRegisteredClients(externalTestDatabaseUrl);
    await tempDb?.cleanup();
  });

  it("removes the saved handoff comment and unbinds its attachment when the run stop stays unconfirmed", async () => {
    const companyId = randomUUID();
    const issueId = randomUUID();
    const ownerAgentId = randomUUID();
    const peerAgentId = randomUUID();
    const runId = randomUUID();
    const assetId = randomUUID();
    const attachmentId = randomUUID();
    runningRun.id = runId;
    runningRun.companyId = companyId;
    runningRun.agentId = ownerAgentId;
    runningRun.contextSnapshot = { issueId };

    await db.insert(companies).values({
      id: companyId,
      name: "Handoff rollback",
      issuePrefix: `H${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values([
      { id: ownerAgentId, companyId, name: "Owner", role: "engineer", status: "active",
        adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} },
      { id: peerAgentId, companyId, name: "Peer", role: "engineer", status: "active",
        adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} },
    ]);
    await db.insert(issues).values({
      id: issueId, companyId, title: "Handoff", status: "in_progress", priority: "medium",
      assigneeAgentId: ownerAgentId,
    });
    await db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId: ownerAgentId, status: "running",
      contextSnapshot: { issueId },
    });
    await db.update(issues).set({ executionRunId: runId, checkoutRunId: runId }).where(eq(issues.id, issueId));
    await db.insert(companyMemberships).values({
      companyId, principalType: "user", principalId: "board-user-1",
      status: "active", membershipRole: "owner", updatedAt: new Date(),
    });
    await ensureHumanRoleDefaultGrants(db, {
      companyId, principalId: "board-user-1", membershipRole: "owner", grantedByUserId: null,
    });
    await db.insert(assets).values({
      id: assetId, companyId, provider: "local_disk", objectKey: `${companyId}/note.txt`,
      contentType: "text/plain", byteSize: 4, sha256: "a".repeat(64),
      originalFilename: "note.txt", createdByUserId: "board-user-1",
    });
    await db.insert(issueAttachments).values({
      id: attachmentId, companyId, issueId, assetId, issueLevel: false,
    });

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as Express.Request & { actor: unknown }).actor = {
        type: "board",
        userId: "board-user-1",
        companyIds: [companyId],
        memberships: [{ companyId, membershipRole: "owner", status: "active" }],
        source: "cloud_tenant",
        isInstanceAdmin: false,
      };
      next();
    });
    app.use("/api", issueRoutes(db, {} as never));
    app.use(errorHandler);

    const res = await request(app)
      .patch(`/api/issues/${issueId}`)
      .send({
        comment: "Handing this to the peer.",
        attachmentIds: [attachmentId],
        status: "todo",
        assigneeAgentId: peerAgentId,
        assigneeUserId: null,
      });

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.code ?? res.body.details?.code).toBe("runner_goal_reassignment_stop_unconfirmed");
    expect(await db.select().from(issueComments).where(eq(issueComments.issueId, issueId))).toEqual([]);
    const [attachment] = await db.select().from(issueAttachments).where(eq(issueAttachments.id, attachmentId));
    expect(attachment?.issueCommentId).toBeNull();
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(issue?.assigneeAgentId).toBe(ownerAgentId);
  }, 30_000);
});
