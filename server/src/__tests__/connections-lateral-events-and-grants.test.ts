import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  agentWakeupRequests,
  companies,
  connectionGrants,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRuns,
  issues,
  issueThreadInteractions,
  toolActionDeliveries,
  toolActionRequests,
  toolApplications,
  toolCallEvents,
  toolConnections,
  toolInvocations,
} from "@paperclipai/db";
import { listIssueReviewAttentionMap } from "../services/issue-review-attention.js";
import { loadSharedAttentionLivenessFacts } from "../services/issue-review-attention-queries.js";
import { toolAccessService } from "../services/tool-access.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { captureClientQueries, explainGenericPlan } from "./helpers/query-plan.js";

const support = await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("connections lateral tool_call_events, batched grants, and review-attention short-circuit", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("connections-lateral-grants-");
    db = createDb(database.connectionString, { maxConnections: 1 });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  });

  async function seedCompany(name: string) {
    const [company] = await db
      .insert(companies)
      .values({ name, issuePrefix: `T${randomUUID().slice(0, 5).toUpperCase()}` })
      .returning();
    const [app] = await db
      .insert(toolApplications)
      .values({
        companyId: company!.id,
        name: `App ${randomUUID().slice(0, 8)}`,
        type: "rest_api",
        status: "active",
      })
      .returning();
    return { company: company!, app: app! };
  }

  it("uses LATERAL LIMIT 1 on tool_call_events_company_connection_created_idx under force_generic_plan with exact lastUsedAt parity", async () => {
    const { company: companyA, app: appA } = await seedCompany("Lateral Co A");
    const { company: companyB, app: appB } = await seedCompany("Lateral Co B");

    const [conn1, conn2, conn3, aiConn] = await db
      .insert(toolConnections)
      .values([
        {
          companyId: companyA.id,
          applicationId: appA.id,
          name: "Conn 1",
          uid: `conn-1-${randomUUID().slice(0, 8)}`,
          transport: "rest_api",
          authKind: "none",
          status: "active",
          enabled: true,
        },
        {
          companyId: companyA.id,
          applicationId: appA.id,
          name: "Conn 2",
          uid: `conn-2-${randomUUID().slice(0, 8)}`,
          transport: "rest_api",
          authKind: "none",
          status: "active",
          enabled: true,
        },
        {
          companyId: companyA.id,
          applicationId: appA.id,
          name: "Conn 3 (unused)",
          uid: `conn-3-${randomUUID().slice(0, 8)}`,
          transport: "rest_api",
          authKind: "none",
          status: "active",
          enabled: true,
        },
        {
          companyId: companyA.id,
          applicationId: appA.id,
          name: "AI Conn",
          uid: `ai-conn-${randomUUID().slice(0, 8)}`,
          connectionPurpose: "ai",
          transport: "runtime_auth",
          authKind: "none",
          status: "active",
          enabled: true,
        },
      ])
      .returning();

    const [connB] = await db
      .insert(toolConnections)
      .values({
        companyId: companyB.id,
        applicationId: appB.id,
        name: "Other Co Conn",
        uid: `conn-b-${randomUUID().slice(0, 8)}`,
        transport: "rest_api",
        authKind: "none",
        status: "active",
        enabled: true,
      })
      .returning();

    const baseTime = new Date("2025-01-01T00:00:00.000Z").getTime();
    const eventsToInsert: Array<typeof toolCallEvents.$inferInsert> = [];
    for (let i = 0; i < 40; i++) {
      eventsToInsert.push({
        companyId: companyA.id,
        connectionId: conn1!.id,
        eventType: "call_completed",
        toolName: "list_items",
        outcome: "success",
        createdAt: new Date(baseTime + i * 1000),
      });
    }
    for (let i = 0; i < 25; i++) {
      eventsToInsert.push({
        companyId: companyA.id,
        connectionId: conn2!.id,
        eventType: "call_completed",
        toolName: "get_item",
        outcome: "success",
        createdAt: new Date(baseTime + 100_000 + i * 1000),
      });
    }
    for (let i = 0; i < 15; i++) {
      eventsToInsert.push({
        companyId: companyB.id,
        connectionId: connB!.id,
        eventType: "call_completed",
        toolName: "other_item",
        outcome: "success",
        createdAt: new Date(baseTime + 500_000 + i * 1000),
      });
    }
    await db.insert(toolCallEvents).values(eventsToInsert);
    await db.$client.unsafe("ANALYZE tool_call_events");

    const service = toolAccessService(db);
    const { result: listed, queries } = await captureClientQueries(db, () =>
      service.listConnections(companyA.id),
    );

    const byId = new Map(listed.map((c) => [c.id, c]));
    expect(new Date(byId.get(conn1!.id)!.lastUsedAt!).toISOString()).toBe(
      new Date(baseTime + 39 * 1000).toISOString(),
    );
    expect(new Date(byId.get(conn2!.id)!.lastUsedAt!).toISOString()).toBe(
      new Date(baseTime + 100_000 + 24 * 1000).toISOString(),
    );
    expect(byId.get(conn3!.id)?.lastUsedAt).toBeNull();
    expect(byId.get(aiConn!.id)?.lastUsedAt).toBeNull();

    const toolCallQueries = queries.filter((q) => q.query.includes("tool_call_events"));
    expect(toolCallQueries).toHaveLength(1);

    const plan = await explainGenericPlan(db, toolCallQueries[0]!);
    expect(
      plan.some(
        (node) =>
          node.index === "tool_call_events_company_connection_created_idx" &&
          (node.type === "Index Only Scan" || node.type === "Index Scan"),
      ),
      `expected Index (Only) Scan on tool_call_events_company_connection_created_idx, got: ${JSON.stringify(plan)}`,
    ).toBe(true);
    expect(
      plan.some((node) => node.type === "Limit"),
      `expected Limit node in LATERAL top-1 plan, got: ${JSON.stringify(plan)}`,
    ).toBe(true);
    expect(
      plan.some(
        (node) =>
          node.type === "GroupAggregate" ||
          node.type === "HashAggregate" ||
          (node.type === "Seq Scan" && node.relation === "tool_call_events"),
      ),
      `unexpected aggregate or seq scan on tool_call_events: ${JSON.stringify(plan)}`,
    ).toBe(false);
  });

  it("batches connection_grants into a single query across all four listConnections annotators with exact parity", async () => {
    const { company, app } = await seedCompany("Batched Grants Co");
    const viewerUserId = `viewer-${randomUUID()}`;
    const otherUserId = `other-${randomUUID()}`;

    const [aiConn, githubConn, personalOauthConn, draftOauthConn, consentedDraftConn] = await db
      .insert(toolConnections)
      .values([
        {
          companyId: company.id,
          applicationId: app.id,
          name: "AI Revoked",
          uid: `ai-${randomUUID().slice(0, 8)}`,
          connectionPurpose: "ai",
          transport: "runtime_auth",
          authKind: "none",
          status: "active",
          enabled: true,
        },
        {
          companyId: company.id,
          applicationId: app.id,
          name: "GitHub Personal",
          uid: `gh-${randomUUID().slice(0, 8)}`,
          transport: "rest_api",
          authKind: "oauth",
          credentialPolicy: "per_user",
          config: { sourceTemplateKey: "github" },
          status: "active",
          enabled: true,
          createdByUserId: viewerUserId,
        },
        {
          companyId: company.id,
          applicationId: app.id,
          name: "OAuth Personal Secret",
          uid: `oauth-secret-${randomUUID().slice(0, 8)}`,
          transport: "mcp_remote",
          authKind: "oauth",
          credentialPolicy: "per_user",
          status: "active",
          enabled: true,
        },
        {
          companyId: company.id,
          applicationId: app.id,
          name: "Draft Pending Sign-In",
          uid: `draft-pending-${randomUUID().slice(0, 8)}`,
          transport: "mcp_remote",
          authKind: "oauth",
          status: "draft",
          enabled: false,
        },
        {
          companyId: company.id,
          applicationId: app.id,
          name: "Draft With Consented Grant",
          uid: `draft-consented-${randomUUID().slice(0, 8)}`,
          transport: "mcp_remote",
          authKind: "oauth",
          status: "draft",
          enabled: false,
        },
      ])
      .returning();

    await db.insert(connectionGrants).values([
      {
        companyId: company.id,
        connectionId: aiConn!.id,
        kind: "organization",
        status: "revoked",
      },
      {
        companyId: company.id,
        connectionId: githubConn!.id,
        kind: "user",
        subjectUserId: viewerUserId,
        status: "active",
      },
      {
        companyId: company.id,
        connectionId: personalOauthConn!.id,
        kind: "user",
        subjectUserId: viewerUserId,
        status: "active",
        credentialSecretRefs: [
          {
            configPath: "oauth.client_secret",
            secretId: randomUUID(),
          },
        ],
      },
      {
        companyId: company.id,
        connectionId: consentedDraftConn!.id,
        kind: "organization",
        status: "active",
        providerTenant: { oauth: { consentedAt: "2025-01-01T00:00:00.000Z" } },
      },
    ]);

    const service = toolAccessService(db);
    const { result: forViewer, queries: viewerQueries } = await captureClientQueries(db, () =>
      service.listConnections(company.id, viewerUserId),
    );

    const grantQueries = viewerQueries.filter((q) => q.query.includes("connection_grants"));
    expect(grantQueries.length).toBe(1);
    expect(grantQueries[0]!.query).toContain("consentedAt");
    expect(grantQueries[0]!.query).not.toMatch(/,\s*"provider_tenant"\s*,/);

    const viewerById = new Map(forViewer.map((c) => [c.id, c]));
    expect(viewerById.get(aiConn!.id)).toMatchObject({
      healthStatus: "missing_secret",
      requiresReauthorization: true,
    });
    expect(viewerById.get(githubConn!.id)?.requiresReauthorization).toBe(false);
    expect(viewerById.get(personalOauthConn!.id)?.hasSavedOAuthClientSecret).toBe(true);
    expect(viewerById.get(draftOauthConn!.id)?.firstSignInPending).toBe(true);
    expect(viewerById.get(consentedDraftConn!.id)?.firstSignInPending).toBeUndefined();

    // Verify different viewer gets distinct per_user annotations
    const forOther = await service.listConnections(company.id, otherUserId);
    const otherById = new Map(forOther.map((c) => [c.id, c]));
    expect(otherById.get(githubConn!.id)?.requiresReauthorization).toBe(true);
    expect(otherById.get(personalOauthConn!.id)?.hasSavedOAuthClientSecret).toBe(false);

    // Verify getConnection also batches grants to <= 1 query and matches listConnections
    const { result: singleGh, queries: singleQueries } = await captureClientQueries(db, () =>
      service.getConnection(githubConn!.id, company.id, viewerUserId),
    );
    expect(singleQueries.filter((q) => q.query.includes("connection_grants")).length).toBeLessThanOrEqual(1);
    expect(singleGh.requiresReauthorization).toBe(false);

    // Verify zero connection_grants queries when no connection requires grant annotations
    const { company: plainCo, app: plainApp } = await seedCompany("Plain Co");
    await db.insert(toolConnections).values({
      companyId: plainCo.id,
      applicationId: plainApp.id,
      name: "Plain Rest",
      uid: `plain-${randomUUID().slice(0, 8)}`,
      transport: "rest_api",
      authKind: "none",
      status: "active",
      enabled: true,
    });
    const { queries: plainQueries } = await captureClientQueries(db, () =>
      service.listConnections(plainCo.id, viewerUserId),
    );
    expect(plainQueries.filter((q) => q.query.includes("connection_grants"))).toHaveLength(0);
  });

  it("short-circuits tool-action SQL in listIssueReviewAttentionMap when preloaded facts rule out tool-action candidates while preserving parity", async () => {
    const { company } = await seedCompany("Review Attention Short-Circuit Co");
    const [activeAgent, pausedAgent] = await db
      .insert(agents)
      .values([
        {
          companyId: company.id,
          name: "Active Agent",
          role: "engineer",
          status: "idle",
        },
        {
          companyId: company.id,
          name: "Paused Agent",
          role: "engineer",
          status: "paused",
        },
      ])
      .returning();

    const [unassignedReview, pausedReview, activeReview] = await db
      .insert(issues)
      .values([
        {
          companyId: company.id,
          title: "Unassigned human review",
          status: "in_review",
          assigneeUserId: "human-reviewer-1",
          assigneeAgentId: null,
        },
        {
          companyId: company.id,
          title: "Paused agent review",
          status: "in_review",
          assigneeAgentId: pausedAgent!.id,
        },
        {
          companyId: company.id,
          title: "Active agent review with tool wake",
          status: "in_review",
          assigneeAgentId: activeAgent!.id,
        },
      ])
      .returning();

    // Case 1: Only unassigned review issue -> zero tool_action_requests / tool_action_deliveries SQL
    const preloadedAgents = [
      {
        id: activeAgent!.id,
        companyId: company.id,
        name: activeAgent!.name,
        role: activeAgent!.role,
        title: activeAgent!.title,
        status: activeAgent!.status,
        reportsTo: activeAgent!.reportsTo,
      },
      {
        id: pausedAgent!.id,
        companyId: company.id,
        name: pausedAgent!.name,
        role: pausedAgent!.role,
        title: pausedAgent!.title,
        status: pausedAgent!.status,
        reportsTo: pausedAgent!.reportsTo,
      },
    ];
    const sharedEmpty = await loadSharedAttentionLivenessFacts(db, company.id, {
      loadActiveChatEndpoints: false,
    });
    const toPreloadedIssue = (row: typeof issues.$inferSelect) => ({
      id: row.id,
      companyId: row.companyId,
      identifier: row.identifier,
      title: row.title,
      status: row.status,
      projectId: row.projectId,
      goalId: row.goalId,
      parentId: row.parentId,
      assigneeAgentId: row.assigneeAgentId,
      assigneeUserId: row.assigneeUserId,
      createdByAgentId: row.createdByAgentId,
      createdByUserId: row.createdByUserId,
      conversationAgentId: row.conversationAgentId,
      conversationUserId: row.conversationUserId,
      conversationState: row.conversationState,
      executionRunId: row.executionRunId,
      executionPolicy: row.executionPolicy,
      executionState: row.executionState,
      monitorNextCheckAt: row.monitorNextCheckAt,
      monitorAttemptCount: row.monitorAttemptCount,
      lastStatusDecisionId: row.lastStatusDecisionId,
      updatedAt: row.updatedAt,
      externalConversationState: null as "active" | "waiting" | null,
    });

    const { result: unassignedPreloaded, queries: unassignedQueries } = await captureClientQueries(
      db,
      () =>
        listIssueReviewAttentionMap(db, company.id, [unassignedReview!], {
          preloaded: {
            reviewIssues: [toPreloadedIssue(unassignedReview!)],
            agents: preloadedAgents,
            activeRecoveryActions: [],
            pendingOrRevisionApprovals: [],
            pendingInteractions: [],
            activeRuns: sharedEmpty.activeRuns,
            activeWakes: sharedEmpty.activeWakes,
            livenessEscalationIssues: sharedEmpty.livenessEscalationIssues,
          },
        }),
    );
    const unassignedBaseline = await listIssueReviewAttentionMap(db, company.id, [unassignedReview!]);
    expect(unassignedPreloaded.get(unassignedReview!.id)).toEqual(
      unassignedBaseline.get(unassignedReview!.id),
    );
    expect(
      unassignedQueries.some(
        (q) => q.query.includes("tool_action_deliveries") || q.query.includes("tool_action_requests"),
      ),
    ).toBe(false);

    // Case 2: Paused agent review with no active runs -> skips undeliveredToolDeliveries join too
    const { result: pausedPreloaded, queries: pausedQueries } = await captureClientQueries(
      db,
      () =>
        listIssueReviewAttentionMap(db, company.id, [pausedReview!], {
          preloaded: {
            reviewIssues: [toPreloadedIssue(pausedReview!)],
            agents: preloadedAgents,
            activeRecoveryActions: [],
            pendingOrRevisionApprovals: [],
            pendingInteractions: [],
            activeRuns: sharedEmpty.activeRuns,
            activeWakes: sharedEmpty.activeWakes,
            livenessEscalationIssues: sharedEmpty.livenessEscalationIssues,
          },
        }),
    );
    const pausedBaseline = await listIssueReviewAttentionMap(db, company.id, [pausedReview!]);
    expect(pausedPreloaded.get(pausedReview!.id)).toEqual(pausedBaseline.get(pausedReview!.id));
    expect(pausedQueries.some((q) => q.query.includes("tool_action_deliveries"))).toBe(false);

    // Case 3: Active run linked to a tool-action continuation -> skips heartbeat_runs join when activeRuns preloaded, and matches baseline 100%
    const [run] = await db
      .insert(heartbeatRuns)
      .values({
        companyId: company.id,
        agentId: activeAgent!.id,
        invocationSource: "on_demand",
        status: "running",
        contextSnapshot: {},
      })
      .returning();
    const [interaction] = await db
      .insert(issueThreadInteractions)
      .values({
        companyId: company.id,
        issueId: activeReview!.id,
        kind: "request_confirmation",
        status: "accepted",
        createdByAgentId: activeAgent!.id,
        payload: { version: 1, prompt: "Approve tool?" },
        result: { version: 1, outcome: "accepted" },
        resolvedAt: new Date(),
      })
      .returning();
    const [invocation] = await db
      .insert(toolInvocations)
      .values({
        companyId: company.id,
        agentId: activeAgent!.id,
        issueId: activeReview!.id,
        toolName: "deploy_service",
        approvalState: "approved",
        status: "pending",
      })
      .returning();
    const [actionReq] = await db
      .insert(toolActionRequests)
      .values({
        companyId: company.id,
        invocationId: invocation!.id,
        issueId: activeReview!.id,
        interactionId: interaction!.id,
        requestedByAgentId: activeAgent!.id,
        status: "executing",
        canonicalArgumentsHash: `hash-${activeReview!.id}`,
        canonicalArgumentsSummary: { type: "object" } as never,
      })
      .returning();
    await db.insert(toolActionDeliveries).values({
      companyId: company.id,
      actionRequestId: actionReq!.id,
      issueId: activeReview!.id,
      interactionId: interaction!.id,
      deliveredAt: new Date(),
    });
    await db.insert(agentWakeupRequests).values({
      companyId: company.id,
      agentId: activeAgent!.id,
      source: "on_demand",
      reason: "tool_action_response",
      status: "claimed",
      idempotencyKey: `tool-action-response:${actionReq!.id}`,
      runId: run!.id,
      payload: {},
    });

    const sharedWithRun = await loadSharedAttentionLivenessFacts(db, company.id, {
      loadActiveChatEndpoints: false,
    });
    const { result: activePreloaded, queries: activeQueries } = await captureClientQueries(
      db,
      () =>
        listIssueReviewAttentionMap(db, company.id, [activeReview!], {
          preloaded: {
            reviewIssues: [toPreloadedIssue(activeReview!)],
            agents: preloadedAgents,
            activeRecoveryActions: [],
            pendingOrRevisionApprovals: [],
            pendingInteractions: [],
            activeRuns: sharedWithRun.activeRuns,
            activeWakes: sharedWithRun.activeWakes,
            livenessEscalationIssues: sharedWithRun.livenessEscalationIssues,
          },
        }),
    );
    const activeBaseline = await listIssueReviewAttentionMap(db, company.id, [activeReview!]);
    expect(activePreloaded.get(activeReview!.id)).toEqual(activeBaseline.get(activeReview!.id));
    expect(activePreloaded.get(activeReview!.id)?.state).toBe("covered");
    expect(activeQueries.some((q) => q.query.includes("heartbeat_runs"))).toBe(false);
  });
});
