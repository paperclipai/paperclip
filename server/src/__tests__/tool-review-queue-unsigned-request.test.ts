// Regression: the tool review queue must not cancel an ask-first action request
// that the gateway has created but not signed yet.
//
// The gateway builds a require-approval action request in two steps: it first
// inserts the row with a null signature, then signs the row a moment later. A
// review-queue read (listActionRequests) that lands inside that window must hide
// the unsigned row from the queue, but must leave it pending. If the read
// cancels the row, the following approve call fails with action_not_pending.
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issues,
  toolApplications,
  toolActionRequests,
  toolCatalogEntries,
  toolConnections,
  toolInvocations,
} from "@paperclipai/db";
import { toolAccessService } from "../services/tool-access.js";
import { createToolGatewayService } from "../services/tool-gateway.js";
import { canonicalToolArguments, signToolArguments } from "../services/tool-content-guards.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;
const signingSecret = "review-queue-regression-secret";

describeEmbeddedPostgres("tool review queue vs unsigned ask-first request", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-review-queue-unsigned-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("hides an unsigned pending request from the queue, keeps it pending, and lets approve succeed once it is signed", async () => {
    vi.stubEnv("PAPERCLIP_TOOL_ACTION_SIGNING_SECRET", signingSecret);
    const [company] = await db.insert(companies).values({
      name: `Review Queue ${randomUUID()}`,
      issuePrefix: `RQ${randomUUID().slice(0, 6).toUpperCase()}`,
    }).returning();
    const [application] = await db.insert(toolApplications).values({
      companyId: company.id,
      name: `Review Queue app ${randomUUID()}`,
      type: "mcp_http",
      status: "active",
    }).returning();
    const [connection] = await db.insert(toolConnections).values({
      companyId: company.id,
      applicationId: application.id,
      name: `Review Queue connection ${randomUUID()}`,
      uid: `test/${randomUUID()}`,
      transport: "mcp_remote",
      status: "active",
      enabled: true,
      config: { url: "https://fixture.example/mcp" },
    }).returning();
    const [catalogEntry] = await db.insert(toolCatalogEntries).values({
      companyId: company.id,
      applicationId: application.id,
      connectionId: connection.id,
      name: "sheets:update_cell",
      toolName: "sheets:update_cell",
      title: "Update sheet cell",
      riskLevel: "write",
      isWrite: true,
      status: "active",
      versionHash: "v1",
      schemaHash: "s1",
    }).returning();

    const parameters = { cell: "B1", value: "first" };
    const canonicalArguments = canonicalToolArguments(parameters);

    // A test-origin ask-first invocation, exactly as recordInvocation records it.
    const [invocation] = await db.insert(toolInvocations).values({
      companyId: company.id,
      actorType: "user",
      actorId: "board",
      agentId: null,
      runId: null,
      issueId: null,
      applicationId: application.id,
      connectionId: connection.id,
      catalogEntryId: catalogEntry.id,
      toolName: "sheets:update_cell",
      argumentsHash: "args-hash",
      argumentsSummary: { summary: canonicalArguments, sha256: "args-hash", sizeBytes: canonicalArguments.length },
      policyDecision: "require_approval",
      approvalState: "pending",
      status: "awaiting_approval",
    }).returning();

    // Step one of the two-step create: the row exists, pending, not yet signed.
    const [actionRequest] = await db.insert(toolActionRequests).values({
      companyId: company.id,
      invocationId: invocation.id,
      status: "pending",
      canonicalArgumentsHash: "args-hash",
      canonicalArgumentsSummary: { summary: canonicalArguments, sha256: "args-hash", sizeBytes: canonicalArguments.length },
      signedArguments: null,
    }).returning();

    // A concurrent review-queue read lands inside the create window.
    const listedDuringCreate = await toolAccessService(db).listActionRequests(company.id, "pending");
    expect(listedDuringCreate.map((item) => item.request.id)).not.toContain(actionRequest.id);

    const [afterRead] = await db
      .select()
      .from(toolActionRequests)
      .where(eq(toolActionRequests.id, actionRequest.id));
    expect(afterRead.status).toBe("pending");

    // Step two of the create: the gateway signs the row.
    const signedArguments = signToolArguments({
      invocationId: invocation.id,
      toolName: invocation.toolName,
      canonicalArguments,
      executionOnApprove: true,
      signingSecret,
    });
    await db
      .update(toolActionRequests)
      .set({ signedArguments, updatedAt: new Date() })
      .where(eq(toolActionRequests.id, actionRequest.id));

    // The queue now shows the signed request.
    const listedAfterSign = await toolAccessService(db).listActionRequests(company.id, "pending");
    expect(listedAfterSign.map((item) => item.request.id)).toContain(actionRequest.id);

    // Approve no longer races a cancelled row.
    const gateway = createToolGatewayService(db, { toolActionSigningSecret: signingSecret });
    await expect(
      gateway.approveActionRequest({
        companyId: company.id,
        actionRequestId: actionRequest.id,
        actor: { userId: "board" },
      }),
    ).resolves.toBeTruthy();

    const [afterApprove] = await db
      .select()
      .from(toolActionRequests)
      .where(eq(toolActionRequests.id, actionRequest.id));
    expect(["approved", "executed", "failed"]).toContain(afterApprove.status);
  });

  it("enriches pending action requests with requesting agent, responsible user, and originating task provenance", async () => {
    vi.stubEnv("PAPERCLIP_TOOL_ACTION_SIGNING_SECRET", signingSecret);
    const [company] = await db.insert(companies).values({
      name: `Review Provenance ${randomUUID()}`,
      issuePrefix: `RP${randomUUID().slice(0, 5).toUpperCase()}`,
    }).returning();
    const [agent] = await db.insert(agents).values({
      companyId: company.id,
      name: "Mayer Reviewer",
      role: "engineer",
      status: "active",
    }).returning();
    const now = new Date();
    const userId = `user-${randomUUID()}`;
    await db.insert(authUsers).values({
      id: userId,
      name: "Alex Morgan",
      email: `alex-${randomUUID().slice(0, 6)}@example.com`,
      emailVerified: true,
      image: "https://cdn.example.com/avatars/alex.png",
      createdAt: now,
      updatedAt: now,
    });
    const fallbackUserId = `user-${randomUUID()}`;
    await db.insert(authUsers).values({
      id: fallbackUserId,
      name: "Sam Rivera",
      email: `sam-${randomUUID().slice(0, 6)}@example.com`,
      emailVerified: true,
      image: null,
      createdAt: now,
      updatedAt: now,
    });
    const [taskWithRun] = await db.insert(issues).values({
      companyId: company.id,
      title: "Assess pull request #412",
      identifier: `${company.issuePrefix}-42`,
      status: "in_progress",
      responsibleUserId: fallbackUserId,
    }).returning();
    const [taskFallback] = await db.insert(issues).values({
      companyId: company.id,
      title: "Sync quarterly metrics",
      identifier: `${company.issuePrefix}-43`,
      status: "todo",
      responsibleUserId: fallbackUserId,
    }).returning();
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: company.id,
      agentId: agent.id,
      invocationSource: "assignment",
      status: "running",
      responsibleUserId: userId,
    }).returning();
    const [application] = await db.insert(toolApplications).values({
      companyId: company.id,
      name: "GitHub bot",
      type: "mcp_http",
      status: "active",
    }).returning();
    const [connection] = await db.insert(toolConnections).values({
      companyId: company.id,
      applicationId: application.id,
      name: "GitHub bot",
      uid: `github/${randomUUID()}`,
      transport: "mcp_remote",
      status: "active",
      enabled: true,
      config: { url: "https://fixture.example/mcp" },
    }).returning();
    const [catalogEntry] = await db.insert(toolCatalogEntries).values({
      companyId: company.id,
      applicationId: application.id,
      connectionId: connection.id,
      name: "github:start_pr_assessment",
      toolName: "github:start_pr_assessment",
      title: "Start a pull request assessment",
      riskLevel: "write",
      isWrite: true,
      status: "active",
      versionHash: "v1",
      schemaHash: "s1",
    }).returning();

    const canonicalArguments = canonicalToolArguments({ pr: 412 });

    // Request 1: has run responsibleUserId (overrides issue responsibleUserId) + avatar + agent + task
    const [inv1] = await db.insert(toolInvocations).values({
      companyId: company.id,
      actorType: "agent",
      actorId: agent.id,
      agentId: agent.id,
      runId: run.id,
      issueId: taskWithRun.id,
      applicationId: application.id,
      connectionId: connection.id,
      catalogEntryId: catalogEntry.id,
      toolName: "github:start_pr_assessment",
      argumentsHash: "hash-1",
      argumentsSummary: { summary: canonicalArguments, sha256: "hash-1", sizeBytes: canonicalArguments.length },
      policyDecision: "require_approval",
      approvalState: "pending",
      status: "awaiting_approval",
    }).returning();
    const [req1] = await db.insert(toolActionRequests).values({
      companyId: company.id,
      invocationId: inv1.id,
      issueId: taskWithRun.id,
      requestedByAgentId: agent.id,
      status: "pending",
      canonicalArgumentsHash: "hash-1",
      canonicalArgumentsSummary: { summary: canonicalArguments, sha256: "hash-1", sizeBytes: canonicalArguments.length },
      signedArguments: signToolArguments({
        invocationId: inv1.id,
        toolName: inv1.toolName,
        canonicalArguments,
        executionOnApprove: true,
        signingSecret,
      }),
    }).returning();

    // Request 2: no runId, falls back to issue.responsibleUserId (with null avatar) and invocation.agentId
    const [inv2] = await db.insert(toolInvocations).values({
      companyId: company.id,
      actorType: "agent",
      actorId: agent.id,
      agentId: agent.id,
      runId: null,
      issueId: taskFallback.id,
      applicationId: application.id,
      connectionId: connection.id,
      catalogEntryId: catalogEntry.id,
      toolName: "github:start_pr_assessment",
      argumentsHash: "hash-2",
      argumentsSummary: { summary: canonicalArguments, sha256: "hash-2", sizeBytes: canonicalArguments.length },
      policyDecision: "require_approval",
      approvalState: "pending",
      status: "awaiting_approval",
    }).returning();
    const [req2] = await db.insert(toolActionRequests).values({
      companyId: company.id,
      invocationId: inv2.id,
      issueId: taskFallback.id,
      requestedByAgentId: null,
      status: "pending",
      canonicalArgumentsHash: "hash-2",
      canonicalArgumentsSummary: { summary: canonicalArguments, sha256: "hash-2", sizeBytes: canonicalArguments.length },
      signedArguments: signToolArguments({
        invocationId: inv2.id,
        toolName: inv2.toolName,
        canonicalArguments,
        executionOnApprove: true,
        signingSecret,
      }),
    }).returning();

    const list = await toolAccessService(db).listActionRequests(company.id, "pending");
    const item1 = list.find((entry) => entry.request.id === req1.id);
    const item2 = list.find((entry) => entry.request.id === req2.id);

    expect(item1).toBeDefined();
    expect(item1?.requestedByAgent).toMatchObject({
      id: agent.id,
      name: "Mayer Reviewer",
      urlKey: "mayer-reviewer",
      status: "active",
    });
    expect(item1?.requestedByAgent?.avatarUrl).toBeTruthy();
    expect(item1?.responsibleUser).toEqual({
      id: userId,
      name: "Alex Morgan",
      avatarUrl: "https://cdn.example.com/avatars/alex.png",
    });
    expect(item1?.task).toMatchObject({
      id: taskWithRun.id,
      identifier: `${company.issuePrefix}-42`,
      title: "Assess pull request #412",
      status: "in_progress",
    });
    expect(item1?.runId).toBe(run.id);

    expect(item2).toBeDefined();
    expect(item2?.requestedByAgentId).toBeNull();
    expect(item2?.requestedByAgent?.id).toBe(agent.id);
    expect(item2?.responsibleUser).toEqual({
      id: fallbackUserId,
      name: "Sam Rivera",
      avatarUrl: null,
    });
    expect(item2?.task).toMatchObject({
      id: taskFallback.id,
      identifier: `${company.issuePrefix}-43`,
      title: "Sync quarterly metrics",
      status: "todo",
    });
    expect(item2?.runId).toBeNull();
  });

  it("does not attribute human-initiated test calls to the target agent or expose requestedByAgentId", async () => {
    vi.stubEnv("PAPERCLIP_TOOL_ACTION_SIGNING_SECRET", signingSecret);
    const [company] = await db.insert(companies).values({
      name: `Human Test Call Review ${randomUUID()}`,
      issuePrefix: `HT${randomUUID().slice(0, 5).toUpperCase()}`,
    }).returning();
    const [agent] = await db.insert(agents).values({
      companyId: company.id,
      name: "Target Test Agent",
      role: "engineer",
      status: "active",
    }).returning();
    const now = new Date();
    const testerUserId = `user-tester-${randomUUID()}`;
    await db.insert(authUsers).values({
      id: testerUserId,
      name: "Jordan Tester",
      email: `jordan-${randomUUID().slice(0, 6)}@example.com`,
      emailVerified: true,
      image: null,
      createdAt: now,
      updatedAt: now,
    });
    const [application] = await db.insert(toolApplications).values({
      companyId: company.id,
      name: "GitHub bot",
      type: "mcp_http",
      status: "active",
    }).returning();
    const [connection] = await db.insert(toolConnections).values({
      companyId: company.id,
      applicationId: application.id,
      name: "GitHub bot",
      uid: `github/${randomUUID()}`,
      transport: "mcp_remote",
      status: "active",
      enabled: true,
      config: { url: "https://fixture.example/mcp" },
    }).returning();
    const [catalogEntry] = await db.insert(toolCatalogEntries).values({
      companyId: company.id,
      applicationId: application.id,
      connectionId: connection.id,
      name: "github:start_pr_assessment",
      toolName: "github:start_pr_assessment",
      title: "Start a pull request assessment",
      riskLevel: "write",
      isWrite: true,
      status: "active",
      versionHash: "v1",
      schemaHash: "s1",
    }).returning();

    const canonicalArguments = canonicalToolArguments({ pr: 7 });
    const [invocation] = await db.insert(toolInvocations).values({
      companyId: company.id,
      actorType: "user",
      actorId: testerUserId,
      agentId: agent.id,
      runId: null,
      issueId: null,
      applicationId: application.id,
      connectionId: connection.id,
      catalogEntryId: catalogEntry.id,
      toolName: "github:start_pr_assessment",
      argumentsHash: "hash-test-call",
      argumentsSummary: { summary: canonicalArguments, sha256: "hash-test-call", sizeBytes: canonicalArguments.length },
      policyDecision: "require_approval",
      approvalState: "pending",
      status: "awaiting_approval",
    }).returning();
    const [actionReq] = await db.insert(toolActionRequests).values({
      companyId: company.id,
      invocationId: invocation.id,
      requestedByAgentId: null,
      requestedByUserId: testerUserId,
      status: "pending",
      canonicalArgumentsHash: "hash-test-call",
      canonicalArgumentsSummary: { summary: canonicalArguments, sha256: "hash-test-call", sizeBytes: canonicalArguments.length },
      signedArguments: signToolArguments({
        invocationId: invocation.id,
        toolName: invocation.toolName,
        canonicalArguments,
        executionOnApprove: true,
        signingSecret,
      }),
    }).returning();

    const list = await toolAccessService(db).listActionRequests(company.id, "pending");
    const item = list.find((entry) => entry.request.id === actionReq.id);
    expect(item).toBeDefined();
    expect(item?.requestedByAgentId).toBeNull();
    expect(item?.requestedByAgent).toBeNull();
    expect(item?.responsibleUser).toEqual({
      id: testerUserId,
      name: "Jordan Tester",
      avatarUrl: null,
    });
  });

  it("hides private task details from company members who cannot read the task on GET /tools/action-requests", async () => {
    vi.stubEnv("PAPERCLIP_TOOL_ACTION_SIGNING_SECRET", signingSecret);
    const [company] = await db.insert(companies).values({
      name: `Private Task Review ${randomUUID()}`,
      issuePrefix: `PR${randomUUID().slice(0, 5).toUpperCase()}`,
    }).returning();
    const [agent] = await db.insert(agents).values({
      companyId: company.id,
      name: "Scoped Agent",
      role: "engineer",
      status: "active",
    }).returning();
    const now = new Date();
    const ownerUserId = `user-owner-${randomUUID()}`;
    const otherUserId = `user-other-${randomUUID()}`;
    await db.insert(authUsers).values([
      {
        id: ownerUserId,
        name: "Owner User",
        email: `owner-${randomUUID().slice(0, 6)}@example.com`,
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: otherUserId,
        name: "Other Member",
        email: `other-${randomUUID().slice(0, 6)}@example.com`,
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      },
    ]);
    await db.insert(companyMemberships).values([
      {
        companyId: company.id,
        principalType: "user",
        principalId: ownerUserId,
        status: "active",
        membershipRole: "member",
      },
      {
        companyId: company.id,
        principalType: "user",
        principalId: otherUserId,
        status: "active",
        membershipRole: "member",
      },
    ]);
    const secretTitle = "Confidential board compensation review";
    const secretIdentifier = `${company.issuePrefix}-99`;
    const [privateTask] = await db.insert(issues).values({
      companyId: company.id,
      title: secretTitle,
      identifier: secretIdentifier,
      status: "in_progress",
      visibility: "private",
      createdByUserId: ownerUserId,
      responsibleUserId: ownerUserId,
    }).returning();
    const [application] = await db.insert(toolApplications).values({
      companyId: company.id,
      name: "GitHub bot",
      type: "mcp_http",
      status: "active",
    }).returning();
    const [connection] = await db.insert(toolConnections).values({
      companyId: company.id,
      applicationId: application.id,
      name: "GitHub bot",
      uid: `github/${randomUUID()}`,
      transport: "mcp_remote",
      status: "active",
      enabled: true,
      config: { url: "https://fixture.example/mcp" },
    }).returning();
    const [catalogEntry] = await db.insert(toolCatalogEntries).values({
      companyId: company.id,
      applicationId: application.id,
      connectionId: connection.id,
      name: "github:start_pr_assessment",
      toolName: "github:start_pr_assessment",
      title: "Start a pull request assessment",
      riskLevel: "write",
      isWrite: true,
      status: "active",
      versionHash: "v1",
      schemaHash: "s1",
    }).returning();

    const canonicalArguments = canonicalToolArguments({ pr: 99 });
    const [invocation] = await db.insert(toolInvocations).values({
      companyId: company.id,
      actorType: "agent",
      actorId: agent.id,
      agentId: agent.id,
      issueId: privateTask.id,
      applicationId: application.id,
      connectionId: connection.id,
      catalogEntryId: catalogEntry.id,
      toolName: "github:start_pr_assessment",
      argumentsHash: "hash-private",
      argumentsSummary: { summary: canonicalArguments, sha256: "hash-private", sizeBytes: canonicalArguments.length },
      policyDecision: "require_approval",
      approvalState: "pending",
      status: "awaiting_approval",
    }).returning();
    const [actionReq] = await db.insert(toolActionRequests).values({
      companyId: company.id,
      invocationId: invocation.id,
      issueId: privateTask.id,
      requestedByAgentId: agent.id,
      status: "pending",
      canonicalArgumentsHash: "hash-private",
      canonicalArgumentsSummary: { summary: canonicalArguments, sha256: "hash-private", sizeBytes: canonicalArguments.length },
      signedArguments: signToolArguments({
        invocationId: invocation.id,
        toolName: invocation.toolName,
        canonicalArguments,
        executionOnApprove: true,
        signingSecret,
      }),
    }).returning();

    const [{ default: express }, { default: request }, { toolAccessRoutes }, { errorHandler }] = await Promise.all([
      import("express"),
      import("supertest"),
      import("../routes/tool-access.js"),
      import("../middleware/error-handler.js"),
    ]);

    const buildApp = (userId: string) => {
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        req.actor = {
          type: "board",
          userId,
          source: "session",
          isInstanceAdmin: false,
          companyIds: [company.id],
        };
        next();
      });
      app.use("/api", toolAccessRoutes(db));
      app.use(errorHandler);
      return app;
    };

    const ownerRes = await request(buildApp(ownerUserId)).get(
      `/api/companies/${company.id}/tools/action-requests?status=pending`,
    );
    expect(ownerRes.status).toBe(200);
    const ownerItem = ownerRes.body.actionRequests.find(
      (entry: { request: { id: string } }) => entry.request.id === actionReq.id,
    );
    expect(ownerItem?.task).toMatchObject({
      id: privateTask.id,
      identifier: secretIdentifier,
      title: secretTitle,
      status: "in_progress",
    });

    const otherRes = await request(buildApp(otherUserId)).get(
      `/api/companies/${company.id}/tools/action-requests?status=pending`,
    );
    expect(otherRes.status).toBe(200);
    const otherItem = otherRes.body.actionRequests.find(
      (entry: { request: { id: string } }) => entry.request.id === actionReq.id,
    );
    expect(otherItem).toBeDefined();
    expect(otherItem.task).toBeNull();
    expect(JSON.stringify(otherRes.body)).not.toContain(secretTitle);
    expect(JSON.stringify(otherRes.body)).not.toContain(secretIdentifier);
  });

  it("hides private agent details from company members who cannot read the agent on GET /tools/action-requests", async () => {
    vi.stubEnv("PAPERCLIP_TOOL_ACTION_SIGNING_SECRET", signingSecret);
    const [company] = await db.insert(companies).values({
      name: `Private Agent Review ${randomUUID()}`,
      issuePrefix: `PA${randomUUID().slice(0, 5).toUpperCase()}`,
    }).returning();
    const now = new Date();
    const ownerUserId = `user-owner-${randomUUID()}`;
    const otherUserId = `user-other-${randomUUID()}`;
    await db.insert(authUsers).values([
      {
        id: ownerUserId,
        name: "Agent Owner",
        email: `agent-owner-${randomUUID().slice(0, 6)}@example.com`,
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: otherUserId,
        name: "Other Member",
        email: `agent-other-${randomUUID().slice(0, 6)}@example.com`,
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      },
    ]);
    await db.insert(companyMemberships).values([
      {
        companyId: company.id,
        principalType: "user",
        principalId: ownerUserId,
        status: "active",
        membershipRole: "member",
      },
      {
        companyId: company.id,
        principalType: "user",
        principalId: otherUserId,
        status: "active",
        membershipRole: "member",
      },
    ]);
    const secretAgentName = "Secret M&A Acquisition Bot";
    const [privateAgent] = await db.insert(agents).values({
      companyId: company.id,
      name: secretAgentName,
      role: "engineer",
      status: "active",
      visibility: "private",
      privacyOwnerUserId: ownerUserId,
    }).returning();
    const [application] = await db.insert(toolApplications).values({
      companyId: company.id,
      name: "GitHub bot",
      type: "mcp_http",
      status: "active",
    }).returning();
    const [connection] = await db.insert(toolConnections).values({
      companyId: company.id,
      applicationId: application.id,
      name: "GitHub bot",
      uid: `github/${randomUUID()}`,
      transport: "mcp_remote",
      status: "active",
      enabled: true,
      config: { url: "https://fixture.example/mcp" },
    }).returning();
    const [catalogEntry] = await db.insert(toolCatalogEntries).values({
      companyId: company.id,
      applicationId: application.id,
      connectionId: connection.id,
      name: "github:start_pr_assessment",
      toolName: "github:start_pr_assessment",
      title: "Start a pull request assessment",
      riskLevel: "write",
      isWrite: true,
      status: "active",
      versionHash: "v1",
      schemaHash: "s1",
    }).returning();

    const canonicalArguments = canonicalToolArguments({ pr: 101 });
    const [invocation] = await db.insert(toolInvocations).values({
      companyId: company.id,
      actorType: "agent",
      actorId: privateAgent.id,
      agentId: privateAgent.id,
      applicationId: application.id,
      connectionId: connection.id,
      catalogEntryId: catalogEntry.id,
      toolName: "github:start_pr_assessment",
      argumentsHash: "hash-private-agent",
      argumentsSummary: { summary: canonicalArguments, sha256: "hash-private-agent", sizeBytes: canonicalArguments.length },
      policyDecision: "require_approval",
      approvalState: "pending",
      status: "awaiting_approval",
    }).returning();
    const [actionReq] = await db.insert(toolActionRequests).values({
      companyId: company.id,
      invocationId: invocation.id,
      requestedByAgentId: privateAgent.id,
      status: "pending",
      canonicalArgumentsHash: "hash-private-agent",
      canonicalArgumentsSummary: { summary: canonicalArguments, sha256: "hash-private-agent", sizeBytes: canonicalArguments.length },
      signedArguments: signToolArguments({
        invocationId: invocation.id,
        toolName: invocation.toolName,
        canonicalArguments,
        executionOnApprove: true,
        signingSecret,
      }),
    }).returning();

    const [{ default: express }, { default: request }, { toolAccessRoutes }, { errorHandler }] = await Promise.all([
      import("express"),
      import("supertest"),
      import("../routes/tool-access.js"),
      import("../middleware/error-handler.js"),
    ]);

    const buildApp = (userId: string) => {
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        req.actor = {
          type: "board",
          userId,
          source: "session",
          isInstanceAdmin: false,
          companyIds: [company.id],
        };
        next();
      });
      app.use("/api", toolAccessRoutes(db));
      app.use(errorHandler);
      return app;
    };

    const ownerRes = await request(buildApp(ownerUserId)).get(
      `/api/companies/${company.id}/tools/action-requests?status=pending`,
    );
    expect(ownerRes.status).toBe(200);
    const ownerItem = ownerRes.body.actionRequests.find(
      (entry: { request: { id: string } }) => entry.request.id === actionReq.id,
    );
    expect(ownerItem?.requestedByAgent).toMatchObject({
      id: privateAgent.id,
      name: secretAgentName,
      status: "active",
    });

    const otherRes = await request(buildApp(otherUserId)).get(
      `/api/companies/${company.id}/tools/action-requests?status=pending`,
    );
    expect(otherRes.status).toBe(200);
    const otherItem = otherRes.body.actionRequests.find(
      (entry: { request: { id: string } }) => entry.request.id === actionReq.id,
    );
    expect(otherItem).toBeDefined();
    expect(otherItem.requestedByAgent).toBeNull();
    expect(JSON.stringify(otherRes.body)).not.toContain(secretAgentName);
  });
});
