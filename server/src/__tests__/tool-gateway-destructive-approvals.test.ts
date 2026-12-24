import { and, eq } from "drizzle-orm";
import { beforeAll, expect, it } from "vitest";
import {
  activityLog,
  approvals,
  companyMemberships,
  createDb,
  toolActionRequests,
  toolCatalogEntries,
  toolInvocations,
  toolPolicies,
} from "@paperclipai/db";
import { grantLegacyPluginTools } from "./helpers/legacy-plugin-tools.js";
import {
  createRemoteMcpToolFixture,
  createRunFixture,
  createTestToolGatewayService,
  createToolGatewayDbHarness,
  describeToolGatewayEmbeddedPostgres,
  fakePluginDispatcher,
  runSessionInput,
} from "./helpers/tool-gateway-service-harness.js";

describeToolGatewayEmbeddedPostgres("tool gateway service: single-click destructive approvals", () => {
  const h = createToolGatewayDbHarness();
  let db!: ReturnType<typeof createDb>;
  beforeAll(() => {
    db = h.db;
  });

  it("atomically approves linked formal approval and executes a destructive tool in one click for an authorized human", async () => {
    const { company, agent, run } = await createRunFixture(db);
    await db.insert(companyMemberships).values({
      companyId: company.id,
      principalType: "user",
      principalId: "owner-user",
      membershipRole: "owner",
      status: "active",
    });
    const { connection, catalogEntry } = await createRemoteMcpToolFixture(db, company.id);
    await db
      .update(toolCatalogEntries)
      .set({
        name: "delete_rows",
        toolName: "delete_rows",
        riskLevel: "destructive",
        isReadOnly: false,
        isWrite: true,
        isDestructive: true,
      })
      .where(eq(toolCatalogEntries.id, catalogEntry.id));
    await db.insert(toolPolicies).values({
      companyId: company.id,
      name: "Review destructive tools",
      policyType: "require_approval",
      selectors: { connectionId: connection.id },
    });
    const remoteCalls: Array<{ name: string; arguments: unknown }> = [];
    const gateway = createTestToolGatewayService(db, {
      remoteHttpRequest: async (_url, init) => {
        const rpc = JSON.parse(String(init.body));
        remoteCalls.push({ name: rpc.params.name, arguments: rpc.params.arguments });
        return Response.json({
          jsonrpc: "2.0",
          id: rpc.id,
          result: { content: [{ type: "text", text: "Deleted 12 rows" }] },
        });
      },
    });
    const session = await gateway.createSession(runSessionInput(company, agent, run));
    const destructiveTool = (await gateway.listToolsForSession(session.token))
      .find((entry) => entry.catalogEntryId === catalogEntry.id)!;
    expect(destructiveTool.risk).toBe("destructive");

    await expect(gateway.executeTool({
      sessionToken: session.token,
      tool: destructiveTool.name,
      parameters: { range: "Leads!A30:D41" },
    })).rejects.toMatchObject({ reasonCode: "approval_required" });

    const [actionRequest] = await db.select().from(toolActionRequests);
    expect(actionRequest.approvalId).toEqual(expect.any(String));
    expect(remoteCalls).toHaveLength(0);

    const resolved = await gateway.approveActionRequest({
      companyId: company.id,
      issueId: actionRequest.issueId!,
      interactionId: actionRequest.interactionId!,
      actionRequestId: actionRequest.id,
      actor: { userId: "owner-user" },
    });
    expect(resolved.status).toBe("executed");
    expect(remoteCalls).toEqual([
      { name: "delete_rows", arguments: { range: "Leads!A30:D41" } },
    ]);

    const [formalApproval] = await db
      .select()
      .from(approvals)
      .where(eq(approvals.id, actionRequest.approvalId!));
    expect(formalApproval).toMatchObject({
      status: "approved",
      decidedByUserId: "owner-user",
      decisionNote: "Approved from tool action review",
    });
    expect(formalApproval.decidedAt).toBeInstanceOf(Date);

    const [approvalActivity] = await db
      .select()
      .from(activityLog)
      .where(and(
        eq(activityLog.companyId, company.id),
        eq(activityLog.entityType, "approval"),
        eq(activityLog.entityId, formalApproval.id),
        eq(activityLog.action, "approval.approved"),
      ));
    expect(approvalActivity).toMatchObject({
      actorType: "user",
      actorId: "owner-user",
    });

    const [invocation] = await db
      .select()
      .from(toolInvocations)
      .where(eq(toolInvocations.id, actionRequest.invocationId));
    expect(invocation.status).toBe("succeeded");
  });

  it("rejects the linked formal approval when a destructive tool action is declined in chat", async () => {
    const { company, agent, run } = await createRunFixture(db);
    await db.insert(companyMemberships).values({
      companyId: company.id,
      principalType: "user",
      principalId: "owner-user",
      membershipRole: "owner",
      status: "active",
    });
    await db.insert(toolPolicies).values({
      companyId: company.id,
      name: "Review destructive tools",
      policyType: "require_approval",
      selectors: { toolName: "fixture:delete_everything" },
    });
    const gateway = createTestToolGatewayService(db, { pluginToolDispatcher: fakePluginDispatcher() });
    await grantLegacyPluginTools(db, company.id, "fixture");
    const session = await gateway.createSession(runSessionInput(company, agent, run));

    await expect(gateway.executeTool({
      sessionToken: session.token,
      tool: "fixture:delete_everything",
      parameters: { target: "repo" },
    })).rejects.toMatchObject({ reasonCode: "approval_required" });

    const [actionRequest] = await db.select().from(toolActionRequests);
    expect(actionRequest.approvalId).toEqual(expect.any(String));

    const declined = await gateway.declineActionRequest({
      companyId: company.id,
      issueId: actionRequest.issueId!,
      interactionId: actionRequest.interactionId!,
      actionRequestId: actionRequest.id,
      reason: "Do not delete this repo",
      actor: { userId: "owner-user" },
    });
    expect(declined.status).toBe("rejected");

    const [formalApproval] = await db
      .select()
      .from(approvals)
      .where(eq(approvals.id, actionRequest.approvalId!));
    expect(formalApproval).toMatchObject({
      status: "rejected",
      decidedByUserId: "owner-user",
      decisionNote: "Do not delete this repo",
    });
    expect(formalApproval.decidedAt).toBeInstanceOf(Date);

    const [rejectionActivity] = await db
      .select()
      .from(activityLog)
      .where(and(
        eq(activityLog.companyId, company.id),
        eq(activityLog.entityType, "approval"),
        eq(activityLog.entityId, formalApproval.id),
        eq(activityLog.action, "approval.rejected"),
      ));
    expect(rejectionActivity).toMatchObject({
      actorType: "user",
      actorId: "owner-user",
    });
  });

  it("blocks unauthorized humans and agents from approving destructive tool actions", async () => {
    const { company, agent, run } = await createRunFixture(db);
    await db.insert(companyMemberships).values({
      companyId: company.id,
      principalType: "user",
      principalId: "viewer-user",
      membershipRole: "viewer",
      status: "active",
    });
    await db.insert(toolPolicies).values({
      companyId: company.id,
      name: "Review destructive tools",
      policyType: "require_approval",
      selectors: { toolName: "fixture:delete_everything" },
    });
    const gateway = createTestToolGatewayService(db, { pluginToolDispatcher: fakePluginDispatcher() });
    await grantLegacyPluginTools(db, company.id, "fixture");
    const session = await gateway.createSession(runSessionInput(company, agent, run));

    await expect(gateway.executeTool({
      sessionToken: session.token,
      tool: "fixture:delete_everything",
      parameters: { target: "repo" },
    })).rejects.toMatchObject({ reasonCode: "approval_required" });

    const [actionRequest] = await db.select().from(toolActionRequests);

    await expect(gateway.approveActionRequest({
      companyId: company.id,
      actionRequestId: actionRequest.id,
      actor: { userId: "viewer-user" },
    })).rejects.toMatchObject({ status: 403, reasonCode: "formal_approval_forbidden" });

    await expect(gateway.approveActionRequest({
      companyId: company.id,
      actionRequestId: actionRequest.id,
      actor: { userId: "outsider-user" },
    })).rejects.toMatchObject({ status: 403, reasonCode: "formal_approval_forbidden" });

    await expect(gateway.approveActionRequest({
      companyId: company.id,
      actionRequestId: actionRequest.id,
      actor: { agentId: agent.id, userId: null },
    })).rejects.toMatchObject({ status: 403, reasonCode: "human_review_required" });

    const [formalApproval] = await db
      .select()
      .from(approvals)
      .where(eq(approvals.id, actionRequest.approvalId!));
    expect(formalApproval.status).toBe("pending");
    const [stillPending] = await db
      .select()
      .from(toolActionRequests)
      .where(eq(toolActionRequests.id, actionRequest.id));
    expect(stillPending.status).toBe("pending");
  });
});
