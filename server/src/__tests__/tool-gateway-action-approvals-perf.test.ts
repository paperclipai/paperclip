import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  approvals,
  createDb,
  heartbeatRuns,
  issues,
  issueThreadInteractions,
  projects,
  toolActionRequests,
  toolInvocations,
  toolPolicies,
} from "@paperclipai/db";
import { DELIVERY_QUEUES, subscribeDeliveryWork } from "../services/delivery-work-notifications.js";
import { canonicalToolArguments, signToolArguments, summarizeToolValue } from "../services/tool-content-guards.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import {
  createRemoteMcpToolFixture,
  createRunFixture,
  createTestToolGatewayService,
  createToolGatewayDbHarness,
  describeToolGatewayEmbeddedPostgres,
  reviewNotePolicyRow,
  runSessionInput,
  testToolActionSigningSecret,
} from "./helpers/tool-gateway-service-harness.js";

describeToolGatewayEmbeddedPostgres("tool gateway service: deferred approvals, cascade, and DB query metering", () => {
  const h = createToolGatewayDbHarness();
  let db!: ReturnType<typeof createDb>;
  let meteredDb!: ReturnType<typeof createDb>;
  let meter!: ReturnType<typeof meterDatabaseStatements>;

  beforeAll(() => {
    db = h.db;
    meteredDb = createDb(h.connectionString, {
      maxConnections: 6,
      idleTimeoutSeconds: 0,
      maxLifetimeSeconds: 0,
    });
    meter = meterDatabaseStatements(meteredDb, h.connectionString);
  });

  afterAll(async () => {
    meter?.uninstall();
    await meteredDb?.$client.end({ timeout: 1 });
  });

  it("returns immediately after durable commit when deferExecution is true on approve and decline, then completes execution in the background", async () => {
    let releaseRemote!: () => void;
    let remoteStartedResolve!: () => void;
    const remoteStarted = new Promise<void>((resolve) => { remoteStartedResolve = resolve; });
    const remoteGate = new Promise<void>((resolve) => { releaseRemote = resolve; });
    let remoteCalls = 0;

    const { company, agent, issue, run } = await createRunFixture(db);
    const { connection, catalogEntry } = await createRemoteMcpToolFixture(db, company.id);
    await db.insert(toolPolicies).values({
      companyId: company.id,
      name: "Review slow write note",
      policyType: "require_approval",
      selectors: { connectionId: connection.id, catalogEntryId: catalogEntry.id },
      priority: 10,
    });
    const settledIds: string[] = [];
    let declineReqId = "";
    let releaseDeclineDelivery!: () => void;
    const declineDeliveryGate = new Promise<void>((resolve) => { releaseDeclineDelivery = resolve; });
    let declineDeliveryStartedResolve!: () => void;
    const declineDeliveryStarted = new Promise<void>((resolve) => { declineDeliveryStartedResolve = resolve; });

    const gateway = createTestToolGatewayService(db, {
      remoteHttpRequest: async (_url, init) => {
        const body = JSON.parse(String(init.body));
        if (body.method === "tools/call") {
          remoteCalls += 1;
          remoteStartedResolve();
          await remoteGate;
        }
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "ok" }] } }),
          { headers: { "content-type": "application/json" } },
        );
      },
      onToolActionSettled: async (id) => {
        settledIds.push(id);
        if (id === declineReqId) {
          declineDeliveryStartedResolve();
          await declineDeliveryGate;
        }
      },
    });
    const session = await gateway.createSession(runSessionInput(company, agent, run));
    const slowTool = (await gateway.listToolsForSession(session.token)).find(
      (t) => t.connectionId === connection.id,
    )!;
    expect(slowTool).toBeTruthy();

    await expect(gateway.executeTool({
      sessionToken: session.token,
      tool: slowTool.name,
      parameters: { noteId: "defer-approve", body: "hello" },
    })).rejects.toMatchObject({ reasonCode: "approval_required" });
    await expect(gateway.executeTool({
      sessionToken: session.token,
      tool: slowTool.name,
      parameters: { noteId: "defer-decline", body: "bye" },
    })).rejects.toMatchObject({ reasonCode: "approval_required" });

    const pendingRequests = await db
      .select()
      .from(toolActionRequests)
      .where(eq(toolActionRequests.companyId, company.id));
    expect(pendingRequests).toHaveLength(2);
    const [approveReq, declineReq] = pendingRequests;
    declineReqId = declineReq!.id;

    // 1. Deferred approve returns while remote MCP execution is still blocked
    const approved = await gateway.approveActionRequest({
      companyId: company.id,
      actionRequestId: approveReq!.id,
      deferExecution: true,
      actor: { userId: "reviewer" },
    });
    expect(approved.status).toBe("approved");
    expect(approved.decidedByUserId).toBe("reviewer");

    const [acceptedInteraction] = await db
      .select()
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, approveReq!.interactionId!));
    expect(acceptedInteraction?.status).toBe("accepted");

    await remoteStarted;
    expect(remoteCalls).toBe(1);
    releaseRemote();

    await vi.waitFor(async () => {
      const [row] = await db
        .select()
        .from(toolActionRequests)
        .where(eq(toolActionRequests.id, approveReq!.id));
      expect(row?.status).toBe("executed");
      expect(settledIds).toContain(approveReq!.id);
    });

    // 2. Deferred decline returns before slow onToolActionSettled finishes
    const declined = await gateway.declineActionRequest({
      companyId: company.id,
      actionRequestId: declineReq!.id,
      reason: "Not needed",
      deferExecution: true,
      actor: { userId: "reviewer" },
    });
    expect(declined.status).toBe("rejected");
    const [rejectedInteraction] = await db
      .select()
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, declineReq!.interactionId!));
    expect(rejectedInteraction?.status).toBe("rejected");

    await declineDeliveryStarted;
    releaseDeclineDelivery();
    await vi.waitFor(() => {
      expect(settledIds).toContain(declineReq!.id);
    });
    expect(issue.id).toBeTruthy();
  });

  it("still rejects invalid approvals synchronously when deferExecution is true", async () => {
    const { company, agent, issue, run } = await createRunFixture(db);
    await db.insert(toolPolicies).values(reviewNotePolicyRow(company));
    const gateway = createTestToolGatewayService(db);
    const session = await gateway.createSession(runSessionInput(company, agent, run));

    await expect(gateway.executeTool({
      sessionToken: session.token,
      tool: "mcp-remote-fixture:update_note",
      parameters: { noteId: "n1", body: "stale-check" },
    })).rejects.toMatchObject({ reasonCode: "approval_required" });

    const [req] = await db
      .select()
      .from(toolActionRequests)
      .where(eq(toolActionRequests.companyId, company.id));
    await db
      .update(issues)
      .set({ status: "done" })
      .where(eq(issues.id, issue.id));

    await expect(gateway.approveActionRequest({
      companyId: company.id,
      actionRequestId: req!.id,
      deferExecution: true,
      actor: { userId: "reviewer" },
    })).rejects.toMatchObject({ reasonCode: "action_task_closed" });

    const [stillPending] = await db
      .select()
      .from(toolActionRequests)
      .where(eq(toolActionRequests.id, req!.id));
    expect(stillPending?.status).toBe("pending");
  });

  it("notifies tool review recovery when deferred background execution fails", async () => {
    const { company, agent, run } = await createRunFixture(db);
    const { connection, catalogEntry } = await createRemoteMcpToolFixture(db, company.id);
    await db.insert(toolPolicies).values({
      companyId: company.id,
      name: "Review failing deferred call",
      policyType: "require_approval",
      selectors: { connectionId: connection.id, catalogEntryId: catalogEntry.id },
      priority: 10,
    });

    const settledIds: string[] = [];
    const gateway = createTestToolGatewayService(db, {
      remoteHttpRequest: async (_url, init) => {
        const body = JSON.parse(String(init.body));
        if (body.method === "tools/call") {
          throw new Error("Simulated upstream failure");
        }
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "ok" }] } }),
          { headers: { "content-type": "application/json" } },
        );
      },
      onToolActionSettled: async (id) => {
        settledIds.push(id);
      },
    });
    const session = await gateway.createSession(runSessionInput(company, agent, run));
    const remoteTool = (await gateway.listToolsForSession(session.token)).find(
      (t) => t.connectionId === connection.id,
    )!;

    await expect(gateway.executeTool({
      sessionToken: session.token,
      tool: remoteTool.name,
      parameters: { noteId: "defer-fail", body: "boom" },
    })).rejects.toMatchObject({ reasonCode: "approval_required" });

    const [req] = await db
      .select()
      .from(toolActionRequests)
      .where(eq(toolActionRequests.companyId, company.id));

    const recoveryNotified = vi.fn();
    const unsubscribe = subscribeDeliveryWork(db, DELIVERY_QUEUES.toolReviewRecovery, recoveryNotified);
    try {
      const approved = await gateway.approveActionRequest({
        companyId: company.id,
        actionRequestId: req!.id,
        deferExecution: true,
        actor: { userId: "reviewer" },
      });
      expect(approved.status).toBe("approved");

      await vi.waitFor(async () => {
        const [row] = await db
          .select()
          .from(toolActionRequests)
          .where(eq(toolActionRequests.id, req!.id));
        expect(row?.status).toBe("failed");
        expect(settledIds).toContain(req!.id);
      });
      expect(recoveryNotified).toHaveBeenCalled();
    } finally {
      unsubscribe();
    }
  });

  it("cascade-approves matching pending reviews on rememberAction while preserving agent, project, formal-approval, and test-origin boundaries", async () => {
    const { company, agent: agent1, issue: issue1, run: run1 } = await createRunFixture(db);
    const [projectA, projectB] = await db
      .insert(projects)
      .values([
        { companyId: company.id, name: "Project A", status: "in_progress" },
        { companyId: company.id, name: "Project B", status: "in_progress" },
      ])
      .returning();
    await db
      .update(issues)
      .set({ projectId: projectA!.id })
      .where(eq(issues.id, issue1.id));

    const [agent2] = await db
      .insert(agents)
      .values({ companyId: company.id, name: "Other Agent", role: "engineer" })
      .returning();

    const [issue2, issue3, issue4] = await db
      .insert(issues)
      .values([
        { companyId: company.id, projectId: projectA!.id, title: "Second task same project", status: "in_progress", assigneeAgentId: agent1.id },
        { companyId: company.id, projectId: projectA!.id, title: "Other agent task", status: "in_progress", assigneeAgentId: agent2!.id },
        { companyId: company.id, projectId: projectB!.id, title: "Different project task", status: "in_progress", assigneeAgentId: agent1.id },
      ])
      .returning();

    const [run2, run3, run4] = await db
      .insert(heartbeatRuns)
      .values([
        { companyId: company.id, agentId: agent1.id, invocationSource: "assignment", status: "running", contextSnapshot: { issueId: issue2!.id } },
        { companyId: company.id, agentId: agent2!.id, invocationSource: "assignment", status: "running", contextSnapshot: { issueId: issue3!.id } },
        { companyId: company.id, agentId: agent1.id, invocationSource: "assignment", status: "running", contextSnapshot: { issueId: issue4!.id } },
      ])
      .returning();

    const { connection, catalogEntry } = await createRemoteMcpToolFixture(db, company.id);
    await db.insert(toolPolicies).values({
      companyId: company.id,
      name: "Review write note",
      policyType: "require_approval",
      selectors: { connectionId: connection.id, catalogEntryId: catalogEntry.id },
    });

    let remoteCallCount = 0;
    const settledIds: string[] = [];
    const gateway = createTestToolGatewayService(db, {
      remoteHttpRequest: async (_url, init) => {
        const body = JSON.parse(String(init.body));
        if (body.method === "tools/call") remoteCallCount += 1;
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "ok" }] } }),
          { headers: { "content-type": "application/json" } },
        );
      },
      onToolActionSettled: async (id) => {
        settledIds.push(id);
      },
    });

    const session1 = await gateway.createSession({ ...runSessionInput(company, agent1, run1), issueId: issue1.id, projectId: projectA!.id });
    const session2 = await gateway.createSession({ ...runSessionInput(company, agent1, run2!), issueId: issue2!.id, projectId: projectA!.id });
    const session3 = await gateway.createSession({ ...runSessionInput(company, agent2!, run3!), issueId: issue3!.id, projectId: projectA!.id });
    const session4 = await gateway.createSession({ ...runSessionInput(company, agent1, run4!), issueId: issue4!.id, projectId: projectB!.id });

    const remoteTool = (await gateway.listToolsForSession(session1.token)).find(
      (t) => t.connectionId === connection.id,
    )!;

    // R1: agent1, projectA, issue1 (primary)
    await expect(gateway.executeTool({
      sessionToken: session1.token,
      tool: remoteTool.name,
      parameters: { noteId: "r1", body: "primary" },
    })).rejects.toMatchObject({ reasonCode: "approval_required" });

    // R2: agent1, projectA, issue2 (matching sibling — should cascade)
    await expect(gateway.executeTool({
      sessionToken: session2.token,
      tool: remoteTool.name,
      parameters: { noteId: "r2", body: "matching sibling" },
    })).rejects.toMatchObject({ reasonCode: "approval_required" });

    // R3: agent2, projectA, issue3 (different agent — must NOT cascade)
    await expect(gateway.executeTool({
      sessionToken: session3.token,
      tool: remoteTool.name,
      parameters: { noteId: "r3", body: "other agent" },
    })).rejects.toMatchObject({ reasonCode: "approval_required" });

    // R4: agent1, projectB, issue4 (different project — must NOT cascade)
    await expect(gateway.executeTool({
      sessionToken: session4.token,
      tool: remoteTool.name,
      parameters: { noteId: "r4", body: "other project" },
    })).rejects.toMatchObject({ reasonCode: "approval_required" });

    // R5: agent1, projectA, issue1, gated by formal approval — must NOT cascade
    await expect(gateway.executeTool({
      sessionToken: session1.token,
      tool: remoteTool.name,
      parameters: { noteId: "r5", body: "formal approval" },
    })).rejects.toMatchObject({ reasonCode: "approval_required" });

    // R6: test-origin invocation for same agent1/connection/tool — must NOT cascade
    const testArgs = { noteId: "r6", body: "test-tab call" };
    const [testInvocation] = await db
      .insert(toolInvocations)
      .values({
        companyId: company.id,
        applicationId: connection.applicationId,
        connectionId: connection.id,
        catalogEntryId: catalogEntry.id,
        agentId: agent1.id,
        actorType: "user",
        actorId: "reviewer",
        runId: null,
        issueId: null,
        gatewayId: null,
        toolName: catalogEntry.toolName,
        riskLevel: "read",
        status: "awaiting_approval",
        policyDecision: "require_approval",
        approvalState: "pending",
      })
      .returning();
    const testArgsSummary = summarizeToolValue(testArgs);
    const [req6] = await db
      .insert(toolActionRequests)
      .values({
        companyId: company.id,
        invocationId: testInvocation!.id,
        issueId: issue1.id,
        status: "pending",
        requestedByUserId: "reviewer",
        canonicalArgumentsHash: testArgsSummary.sha256,
        canonicalArgumentsSummary: testArgsSummary,
        signedArguments: signToolArguments({
          invocationId: testInvocation!.id,
          toolName: catalogEntry.toolName,
          canonicalArguments: canonicalToolArguments(testArgs),
          signingSecret: testToolActionSigningSecret,
          executionOnApprove: false,
        }),
      })
      .returning();

    const allRequests = await db
      .select()
      .from(toolActionRequests)
      .where(eq(toolActionRequests.companyId, company.id));
    expect(allRequests).toHaveLength(6);

    const byIssue = (id: string) => allRequests.filter((r) => r.issueId === id && r.id !== req6!.id);
    const [req1, req5] = byIssue(issue1.id);
    const [req2] = byIssue(issue2!.id);
    const [req3] = byIssue(issue3!.id);
    const [req4] = byIssue(issue4!.id);

    const [formalApproval] = await db
      .insert(approvals)
      .values({
        companyId: company.id,
        type: "tool_action",
        status: "pending",
        requestedByAgentId: agent1.id,
        payload: { actionRequestId: req5!.id },
      })
      .returning();
    await db
      .update(toolActionRequests)
      .set({ approvalId: formalApproval!.id })
      .where(eq(toolActionRequests.id, req5!.id));

    const approved = await gateway.approveActionRequest({
      companyId: company.id,
      actionRequestId: req1!.id,
      rememberAction: true,
      actor: { userId: "reviewer" },
    });

    expect(approved.status).toBe("executed");
    expect(approved.autoApprovedActionRequestIds).toEqual([req2!.id]);

    // Cascade candidate executes in background (deferExecution: true)
    await vi.waitFor(async () => {
      const updatedRows = await db
        .select()
        .from(toolActionRequests)
        .where(eq(toolActionRequests.companyId, company.id));
      const statusById = new Map(updatedRows.map((r) => [r.id, r.status]));
      expect(statusById.get(req1!.id)).toBe("executed");
      expect(statusById.get(req2!.id)).toBe("executed");
      expect(statusById.get(req3!.id)).toBe("pending");
      expect(statusById.get(req4!.id)).toBe("pending");
      expect(statusById.get(req5!.id)).toBe("pending");
      expect(statusById.get(req6!.id)).toBe("pending");
      expect(settledIds).toContain(req2!.id);
    });
    expect(remoteCallCount).toBe(2);

    const [interaction2] = await db
      .select()
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, req2!.interactionId!));
    expect(interaction2?.status).toBe("accepted");
  });

  it("meters parallel approval reads, eliminated duplicate read/reflection work, and batched cascade context", async () => {
    const { company, agent, issue: issue1, run: run1 } = await createRunFixture(db);
    const [issue2, issue3] = await db
      .insert(issues)
      .values([
        { companyId: company.id, title: "Cascade sibling 1", status: "in_progress", assigneeAgentId: agent.id },
        { companyId: company.id, title: "Cascade sibling 2", status: "in_progress", assigneeAgentId: agent.id },
      ])
      .returning();
    const [run2, run3] = await db
      .insert(heartbeatRuns)
      .values([
        { companyId: company.id, agentId: agent.id, invocationSource: "assignment", status: "running", contextSnapshot: { issueId: issue2!.id } },
        { companyId: company.id, agentId: agent.id, invocationSource: "assignment", status: "running", contextSnapshot: { issueId: issue3!.id } },
      ])
      .returning();
    const { connection, catalogEntry } = await createRemoteMcpToolFixture(db, company.id);
    await db.insert(toolPolicies).values({
      companyId: company.id,
      name: "Review metered approval",
      policyType: "require_approval",
      selectors: { connectionId: connection.id, catalogEntryId: catalogEntry.id },
    });

    // Block remote execution during the metered window so background execution
    // queries do not mix into the synchronous approveActionRequest measurement.
    let releaseRemote!: () => void;
    const remoteGate = new Promise<void>((resolve) => { releaseRemote = resolve; });
    const settledIds: string[] = [];
    const gateway = createTestToolGatewayService(meteredDb, {
      remoteHttpRequest: async (_url, init) => {
        const body = JSON.parse(String(init.body));
        if (body.method === "tools/call") {
          await remoteGate;
        }
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "ok" }] } }),
          { headers: { "content-type": "application/json" } },
        );
      },
      onToolActionSettled: async (id) => {
        settledIds.push(id);
      },
    });

    const session1 = await gateway.createSession({ ...runSessionInput(company, agent, run1), issueId: issue1.id });
    const session2 = await gateway.createSession({ ...runSessionInput(company, agent, run2!), issueId: issue2!.id });
    const session3 = await gateway.createSession({ ...runSessionInput(company, agent, run3!), issueId: issue3!.id });
    const remoteTool = (await gateway.listToolsForSession(session1.token)).find(
      (t) => t.connectionId === connection.id,
    )!;

    // Create 1 single-approve request + 3 requests for cascade (1 primary + 2 siblings)
    await expect(gateway.executeTool({
      sessionToken: session1.token,
      tool: remoteTool.name,
      parameters: { noteId: "m-single", body: "single" },
    })).rejects.toMatchObject({ reasonCode: "approval_required" });
    await expect(gateway.executeTool({
      sessionToken: session1.token,
      tool: remoteTool.name,
      parameters: { noteId: "m-primary", body: "primary" },
    })).rejects.toMatchObject({ reasonCode: "approval_required" });
    await expect(gateway.executeTool({
      sessionToken: session2.token,
      tool: remoteTool.name,
      parameters: { noteId: "m-sib1", body: "sib1" },
    })).rejects.toMatchObject({ reasonCode: "approval_required" });
    await expect(gateway.executeTool({
      sessionToken: session3.token,
      tool: remoteTool.name,
      parameters: { noteId: "m-sib2", body: "sib2" },
    })).rejects.toMatchObject({ reasonCode: "approval_required" });

    const allRequests = await db
      .select()
      .from(toolActionRequests)
      .where(eq(toolActionRequests.companyId, company.id));
    expect(allRequests).toHaveLength(4);
    const [singleReq, primaryReq] = allRequests.filter((r) => r.issueId === issue1.id);
    const siblingReq1 = allRequests.find((r) => r.issueId === issue2!.id)!;
    const siblingReq2 = allRequests.find((r) => r.issueId === issue3!.id)!;

    // 1. Measure single deferred Allow once: parallel read wave, no duplicate
    // pre-commit tool_action_requests read, no redundant post-commit interaction reflection.
    const singleBefore = meter.read();
    meter.startLog();
    const singleApproved = await gateway.approveActionRequest({
      companyId: company.id,
      actionRequestId: singleReq!.id,
      deferExecution: true,
      actor: { userId: "reviewer" },
    });
    const singleAfter = meter.read();
    const singleStatements = meter.stopLog();

    expect(singleApproved.status).toBe("approved");
    const nonTxActionRequestSelects = singleStatements.filter(
      (s) => !s.inTransaction && /select\b[\s\S]*from "tool_action_requests"/i.test(s.sql),
    );
    const interactionUpdates = singleStatements.filter(
      (s) => /update "issue_thread_interactions"/i.test(s.sql),
    );
    // Only 1 outside-tx SELECT on tool_action_requests (commitToolActionReview reuses prefetchedActionRequest)
    expect(nonTxActionRequestSelects).toHaveLength(1);
    // Only 1 interaction update (inside commitToolActionReview; redundant reflectToolActionInteractionLifecycle removed)
    expect(interactionUpdates).toHaveLength(1);
    // Parallel context load wave keeps waits strictly below total statements
    expect(singleAfter.waits - singleBefore.waits).toBeLessThan(singleAfter.statements - singleBefore.statements);

    // 2. Measure cascade Always allow (1 primary + 2 siblings): cascade reuses
    // batched preloaded context instead of re-reading interaction/issue/request
    // rows per sibling.
    try {
      meter.startLog();
      const cascadeApproved = await gateway.approveActionRequest({
        companyId: company.id,
        actionRequestId: primaryReq!.id,
        rememberAction: true,
        deferExecution: true,
        actor: { userId: "reviewer" },
      });
      const cascadeStatements = meter.stopLog();

      expect(cascadeApproved.status).toBe("approved");
      expect(new Set(cascadeApproved.autoApprovedActionRequestIds)).toEqual(
        new Set([siblingReq1.id, siblingReq2.id]),
      );
      // Only 1 batched cascade query joining tool_action_requests + tool_invocations
      const batchedCascadeSelects = cascadeStatements.filter(
        (s) =>
          !s.inTransaction &&
          /select\b[\s\S]*from "tool_action_requests"[\s\S]*inner join "tool_invocations"/i.test(s.sql),
      );
      expect(batchedCascadeSelects).toHaveLength(1);
      // Only 1 outside-tx SELECT on issue_thread_interactions (for primaryReq;
      // both cascade siblings reuse their preloaded interaction from the batched join)
      const cascadeInteractionSelects = cascadeStatements.filter(
        (s) => !s.inTransaction && /select\b[\s\S]*from "issue_thread_interactions"/i.test(s.sql),
      );
      expect(cascadeInteractionSelects).toHaveLength(1);
    } finally {
      releaseRemote();
    }
    await vi.waitFor(async () => {
      const rows = await db
        .select()
        .from(toolActionRequests)
        .where(eq(toolActionRequests.companyId, company.id));
      expect(rows.every((r) => r.status === "executed")).toBe(true);
      expect(settledIds).toHaveLength(4);
    });
  });
});
