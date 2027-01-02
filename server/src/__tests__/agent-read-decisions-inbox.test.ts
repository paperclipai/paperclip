import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  activityLog,
  agents,
  approvals,
  authUsers,
  companies,
  companyDecisionModels,
  companyMemberships,
  createDb,
  decisions,
  decisionTargetIssues,
  heartbeatRuns,
  inboxDismissals,
  invites,
  issueApprovals,
  issues,
  issueThreadInteractions,
  joinRequests,
  principalPermissionGrants,
  userAttentionScores,
  userDecisionBehaviorEvents,
  userDecisionProfiles,
  userInboxAgentPolicies,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { attentionRoutes } from "../routes/attention.js";
import { inboxDismissalRoutes } from "../routes/inbox-dismissals.js";
import { buildOpenApiSpec } from "../routes/openapi.js";
import { sidebarPreferenceRoutes } from "../routes/sidebar-preferences.js";
import { invalidateAttentionSummaryCache } from "../services/attention.js";
import { cardChangeFingerprint } from "../services/decision-prioritization.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { sidebarPreferenceService } from "../services/sidebar-preferences.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("agent read access to user decisions, prioritization, and inbox state", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-agent-read-decisions-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(async () => {
    await db.delete(userAttentionScores);
    await db.delete(userDecisionBehaviorEvents);
    await db.delete(userDecisionProfiles);
    await db.delete(companyDecisionModels);
    await db.delete(userInboxAgentPolicies);
    await db.delete(inboxDismissals);
    await db.delete(decisionTargetIssues);
    await db.delete(decisions);
    await db.delete(issueApprovals);
    await db.delete(approvals);
    await db.delete(issueThreadInteractions);
    await db.delete(joinRequests);
    await db.delete(invites);
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(activityLog);
    await db.delete(principalPermissionGrants);
    await db.delete(companyMemberships);
    await db.delete(agents);
    await db.delete(companies);
    await db.delete(authUsers);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  function appFor(actor: Express.Request["actor"]) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = actor;
      next();
    });
    app.use("/api", attentionRoutes(db));
    app.use("/api", inboxDismissalRoutes(db));
    app.use("/api", sidebarPreferenceRoutes(db));
    app.use(errorHandler);
    return app;
  }

  async function seedBase() {
    const companyId = randomUUID();
    const prefix = `AG${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`;
    const ownerUserId = `user-owner-${randomUUID()}`;
    const otherUserId = `user-other-${randomUUID()}`;
    const agentId = randomUUID();
    const joinApproverAgentId = randomUUID();
    const now = new Date();

    await db.insert(companies).values({
      id: companyId,
      name: `Agent Read ${prefix}`,
      issuePrefix: prefix,
    });
    await db.insert(authUsers).values([
      {
        id: ownerUserId,
        name: "Owner User",
        email: `${ownerUserId}@example.com`,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: otherUserId,
        name: "Other User",
        email: `${otherUserId}@example.com`,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      },
    ]);
    await db.insert(companyMemberships).values([
      {
        companyId,
        principalType: "user",
        principalId: ownerUserId,
        status: "active",
        membershipRole: "owner",
      },
      {
        companyId,
        principalType: "user",
        principalId: otherUserId,
        status: "active",
        membershipRole: "operator",
      },
      {
        companyId,
        principalType: "agent",
        principalId: joinApproverAgentId,
        status: "active",
        membershipRole: "member",
      },
    ]);
    await db.insert(agents).values([
      {
        id: agentId,
        companyId,
        name: "Chief of Staff",
        role: "general",
        status: "idle",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
      {
        id: joinApproverAgentId,
        companyId,
        name: "Ops Approver",
        role: "general",
        status: "idle",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
    ]);
    await db.insert(principalPermissionGrants).values({
      companyId,
      principalType: "agent",
      principalId: joinApproverAgentId,
      permissionKey: "joins:approve",
    });

    const boardOwner: Express.Request["actor"] = {
      type: "board",
      source: "session",
      userId: ownerUserId,
      companyIds: [companyId],
      isInstanceAdmin: false,
      memberships: [{ companyId, status: "active", membershipRole: "owner" }],
    };
    const agentForOwner: Express.Request["actor"] = {
      type: "agent",
      source: "agent_key",
      companyId,
      agentId,
      onBehalfOfUserId: ownerUserId,
      onBehalfOfMemberships: [{ companyId, status: "active", membershipRole: "owner" }],
    };
    const joinApproverForOwner: Express.Request["actor"] = {
      type: "agent",
      source: "agent_key",
      companyId,
      agentId: joinApproverAgentId,
      onBehalfOfUserId: ownerUserId,
      onBehalfOfMemberships: [{ companyId, status: "active", membershipRole: "owner" }],
    };

    return {
      companyId,
      prefix,
      ownerUserId,
      otherUserId,
      agentId,
      joinApproverAgentId,
      boardOwner,
      agentForOwner,
      joinApproverForOwner,
    };
  }

  it("lets an active agent read its responsible user's decisions, prioritization profile, dismissals, and sidebar preferences without enqueueing scoring jobs or allowing mutations", async () => {
    const { companyId, prefix, ownerUserId, agentId, boardOwner, agentForOwner } = await seedBase();

    const issueId = randomUUID();
    const interactionId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      identifier: `${prefix}-1`,
      title: "Approve launch checklist",
      status: "in_progress",
      assigneeAgentId: agentId,
    });
    await db.insert(issueThreadInteractions).values({
      id: interactionId,
      companyId,
      issueId,
      kind: "ask_user_questions",
      status: "pending",
      title: "Pick launch tier",
      summary: "Which launch tier should we target?",
      createdByAgentId: agentId,
      addresseeUserId: ownerUserId,
      payload: {
        version: 1,
        questions: [
          {
            id: "tier",
            prompt: "Which launch tier?",
            options: [{ id: "t1", label: "Tier 1" }, { id: "t2", label: "Tier 2" }],
          },
        ],
      } as never,
    });

    await instanceSettingsService(db).updateExperimental({
      enableDecisionPrioritization: true,
    });
    await db.insert(companyDecisionModels).values({
      companyId,
      connectionId: randomUUID(),
      grantId: randomUUID(),
      enabled: true,
      allowBackground: true,
      provider: "anthropic",
      model: "claude-haiku-4-5",
    });

    await db.insert(userDecisionProfiles).values({
      companyId,
      userId: ownerUserId,
      profileText: "Prioritizes customer-facing launch blockers; SECRET_PRIVATE_PROJECT_DO_NOT_LEAK.",
      profileSource: "llm",
      profileVersion: 3,
      sourceActionCount: 14,
    });
    await db.insert(userDecisionBehaviorEvents).values([
      {
        companyId,
        userId: ownerUserId,
        sourceKind: "issue_thread_interaction",
        sourceId: interactionId,
        action: "resolved",
        cardType: "question",
        title: "Pick launch tier",
        projectName: "Public Launch",
        requesterLabel: "Chief of Staff",
        skippedAboveCount: 0,
        latencySeconds: 120,
      },
      {
        companyId,
        userId: ownerUserId,
        sourceKind: "issue_thread_interaction",
        sourceId: interactionId,
        action: "claimed",
        cardType: "question",
        title: "Pick launch tier",
        projectName: "Public Launch",
        requesterLabel: "Chief of Staff",
        skippedAboveCount: 0,
        latencySeconds: 60,
      },
    ]);

    await db.insert(inboxDismissals).values({
      companyId,
      userId: ownerUserId,
      itemKey: "issue_thread_interaction:00000000-0000-4000-8000-000000000001",
      kind: "dismiss",
    });

    const projectA = randomUUID();
    const projectB = randomUUID();
    await sidebarPreferenceService(db).upsertProjectOrder(companyId, ownerUserId, [projectA, projectB]);
    await sidebarPreferenceService(db).upsertPinnedNavigation(companyId, ownerUserId, ["/decisions", "/issues"]);

    // First read via board to capture the card's exact changeFingerprint, then seed a cached score.
    const boardFeed = await request(appFor(boardOwner))
      .get(`/api/companies/${companyId}/attention?view=mine`)
      .expect(200);
    const boardCard = boardFeed.body.items.find((item: { id: string }) => item.id.includes(interactionId));
    expect(boardCard).toBeDefined();

    // Clear any pending rows board read may have enqueued, then insert a scored cache entry.
    await db.delete(userAttentionScores);
    await db.insert(userAttentionScores).values({
      companyId,
      userId: ownerUserId,
      sourceKind: boardCard.sourceKind,
      sourceId: boardCard.subject.id,
      changeFingerprint: cardChangeFingerprint(boardCard),
      status: "scored",
      priorityScore: 0.91,
      quickUnblockProb: 0.84,
      profileVersion: 3,
      scoredAt: new Date(),
    });

    // Agent reads the priority-sorted attention feed.
    const agentFeed = await request(appFor(agentForOwner))
      .get(`/api/companies/${companyId}/attention?view=mine&sort=priority`)
      .expect(200);
    expect(agentFeed.body.items).toHaveLength(1);
    expect(agentFeed.body.items[0].id).toBe(boardCard.id);
    expect(agentFeed.body.items[0].priority?.score).toBe(0.91);
    expect(agentFeed.body.prioritization).toBeDefined();

    // Agent read of an unscored card must NOT enqueue background LLM scoring jobs.
    const secondIssueId = randomUUID();
    const secondInteractionId = randomUUID();
    await db.insert(issues).values({
      id: secondIssueId,
      companyId,
      identifier: `${prefix}-2`,
      title: "Unscored follow-up",
      status: "in_progress",
      assigneeAgentId: agentId,
    });
    await db.insert(issueThreadInteractions).values({
      id: secondInteractionId,
      companyId,
      issueId: secondIssueId,
      kind: "request_confirmation",
      status: "pending",
      title: "Confirm rollout",
      summary: "Proceed with rollout?",
      createdByAgentId: agentId,
      addresseeUserId: ownerUserId,
      payload: { prompt: "Proceed?" } as never,
    });
    await request(appFor(agentForOwner))
      .get(`/api/companies/${companyId}/attention?view=mine&sort=priority`)
      .expect(200);
    const pendingScores = await db
      .select()
      .from(userAttentionScores)
      .where(eq(userAttentionScores.sourceId, secondInteractionId));
    expect(pendingScores).toHaveLength(0);

    // Board reads full distilled prioritization profile; agent receives a scoped digest
    // built strictly from behavior events whose sources the agent can read.
    const boardProfileRes = await request(appFor(boardOwner))
      .get(`/api/companies/${companyId}/attention/prioritization`)
      .expect(200);
    expect(boardProfileRes.body.userId).toBe(ownerUserId);
    expect(boardProfileRes.body.status).toEqual({
      active: true,
      experimentalEnabled: true,
      decisionModelReady: true,
    });
    expect(boardProfileRes.body.profile?.profileSource).toBe("llm");
    expect(boardProfileRes.body.profile?.profileText).toContain("SECRET_PRIVATE_PROJECT_DO_NOT_LEAK");

    const profileRes = await request(appFor(agentForOwner))
      .get(`/api/companies/${companyId}/attention/prioritization`)
      .expect(200);
    expect(profileRes.body.userId).toBe(ownerUserId);
    expect(profileRes.body.status).toEqual({
      active: true,
      experimentalEnabled: true,
      decisionModelReady: true,
    });
    expect(profileRes.body.profile?.profileSource).toBe("scoped");
    expect(profileRes.body.profile?.profileText).toContain("Public Launch");
    expect(profileRes.body.profile?.profileText).not.toContain("SECRET_PRIVATE_PROJECT_DO_NOT_LEAK");
    expect(profileRes.body.profile?.profileVersion).toBe(3);

    // Agent reads summary, tasks, history, run-history.
    const summaryRes = await request(appFor(agentForOwner))
      .get(`/api/companies/${companyId}/attention/summary`)
      .expect(200);
    expect(summaryRes.body.totalCount).toBeGreaterThanOrEqual(2);

    const tasksRes = await request(appFor(agentForOwner))
      .get(`/api/companies/${companyId}/attention/tasks`)
      .expect(200);
    expect(tasksRes.body.taskIds).toEqual(expect.arrayContaining([issueId, secondIssueId]));

    await request(appFor(agentForOwner))
      .get(`/api/companies/${companyId}/attention/history`)
      .expect(200);

    await request(appFor(agentForOwner))
      .get(`/api/companies/${companyId}/attention/run-history`)
      .expect(200);

    // Agent reads dismissals and sidebar preferences.
    const dismissalsRes = await request(appFor(agentForOwner))
      .get(`/api/companies/${companyId}/inbox-dismissals`)
      .expect(200);
    expect(dismissalsRes.body).toHaveLength(1);
    expect(dismissalsRes.body[0].itemKey).toBe("issue_thread_interaction:00000000-0000-4000-8000-000000000001");

    const orderRes = await request(appFor(agentForOwner))
      .get(`/api/companies/${companyId}/sidebar-preferences/me`)
      .expect(200);
    expect(orderRes.body.orderedIds).toEqual([projectA, projectB]);

    const pinsRes = await request(appFor(agentForOwner))
      .get(`/api/companies/${companyId}/sidebar-preferences/me/pins`)
      .expect(200);
    expect(pinsRes.body.pins).toEqual(["/decisions", "/issues"]);

    // All mutations remain strictly board-only (403 for agents).
    await request(appFor(agentForOwner))
      .post(`/api/companies/${companyId}/attention/prioritization/reset`)
      .send({})
      .expect(403);
    await request(appFor(agentForOwner))
      .post(`/api/companies/${companyId}/inbox-dismissals`)
      .send({ itemKey: "attention:test" })
      .expect(403);
    await request(appFor(agentForOwner))
      .put(`/api/companies/${companyId}/sidebar-preferences/me`)
      .send({ orderedIds: [projectB, projectA] })
      .expect(403);
    await request(appFor(agentForOwner))
      .put(`/api/companies/${companyId}/sidebar-preferences/me/pins`)
      .send({ pins: ["/decisions"] })
      .expect(403);
  });

  it("omits private issue interactions, private-issue approvals, private-target decisions, and unpermitted join requests from agent reads", async () => {
    const {
      companyId,
      prefix,
      ownerUserId,
      otherUserId,
      agentId,
      boardOwner,
      agentForOwner,
      joinApproverForOwner,
    } = await seedBase();

    const publicIssueId = randomUUID();
    const privateIssueId = randomUUID();
    const publicInteractionId = randomUUID();
    const privateInteractionId = randomUUID();
    const privateApprovalId = randomUUID();
    const privateDecisionId = randomUUID();
    const originRunId = randomUUID();
    const inviteId = randomUUID();
    const joinRequestId = randomUUID();

    await db.insert(issues).values([
      {
        id: publicIssueId,
        companyId,
        identifier: `${prefix}-10`,
        title: "Public task",
        status: "in_progress",
      },
      {
        id: privateIssueId,
        companyId,
        identifier: `${prefix}-11`,
        title: "Confidential HR task",
        status: "in_progress",
        visibility: "private",
        privacyRootIssueId: privateIssueId,
        responsibleUserId: otherUserId,
      },
    ]);

    await db.insert(issueThreadInteractions).values([
      {
        id: publicInteractionId,
        companyId,
        issueId: publicIssueId,
        kind: "request_confirmation",
        status: "pending",
        title: "Public confirmation",
        summary: "OK to ship?",
        addresseeUserId: ownerUserId,
        payload: { prompt: "Ship?" } as never,
      },
      {
        id: privateInteractionId,
        companyId,
        issueId: privateIssueId,
        kind: "request_confirmation",
        status: "pending",
        title: "Private confirmation",
        summary: "Secret comp decision",
        addresseeUserId: ownerUserId,
        payload: { prompt: "Approve?" } as never,
      },
    ]);

    await db.insert(approvals).values({
      id: privateApprovalId,
      companyId,
      type: "approve_ceo_strategy",
      requestedByAgentId: agentId,
      status: "pending",
      payload: { title: "Private approval" },
    });
    await db.insert(issueApprovals).values({
      companyId,
      issueId: privateIssueId,
      approvalId: privateApprovalId,
    });

    const privateErroredAgentId = randomUUID();
    const publicFailedRunId = randomUUID();
    const privateFailedRunId = randomUUID();

    // Seed a private errored agent owned by otherUserId; agentForOwner must not see it in feed or summary.
    await db.insert(agents).values({
      id: privateErroredAgentId,
      companyId,
      name: "SECRET_PRIVATE_AGENT",
      role: "engineer",
      status: "error",
      errorReason: "Confidential crash detail",
      visibility: "private",
      privacyOwnerUserId: otherUserId,
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: {},
    });

    await db.insert(heartbeatRuns).values([
      {
        id: originRunId,
        companyId,
        agentId,
        invocationSource: "on_demand",
        status: "succeeded",
      },
      {
        id: publicFailedRunId,
        companyId,
        agentId,
        invocationSource: "on_demand",
        status: "succeeded",
        scopeKind: "issue",
        issueId: publicIssueId,
      },
      {
        id: privateFailedRunId,
        companyId,
        agentId,
        invocationSource: "on_demand",
        status: "succeeded",
        scopeKind: "issue",
        issueId: privateIssueId,
      },
    ]);
    await db.insert(decisions).values({
      id: privateDecisionId,
      companyId,
      originAgentId: agentId,
      originIssueId: publicIssueId,
      originRunId,
      title: "Mutate confidential target issue",
      body: "Changes a private issue",
      options: [{ id: "yes", label: "Yes", effects: [] }] as never,
      status: "open",
      expiresAt: new Date("2099-01-01T00:00:00.000Z"),
      signedSpec: "test-spec",
      targetSnapshots: {},
    });
    await db.insert(decisionTargetIssues).values({
      decisionId: privateDecisionId,
      issueId: privateIssueId,
      companyId,
    });

    // Seed a decision receipt for ownerUserId handled by otherUserId on privateDecisionId
    // (public originIssueId, private target issue) and behavior events on both public & private items.
    await db.insert(activityLog).values({
      companyId,
      actorType: "user",
      actorId: otherUserId,
      action: "attention.closed",
      entityType: "decision",
      entityId: privateDecisionId,
      details: {
        handledForUserId: ownerUserId,
        receipt: {
          outcome: "answered",
          sourceKind: "decision",
          sourceId: privateDecisionId,
          title: "SECRET_DECISION_RECEIPT",
          reason: "Private comp change approved",
          actorUserId: otherUserId,
          issueId: publicIssueId,
        },
      },
    });
    await db.insert(userDecisionBehaviorEvents).values([
      {
        companyId,
        userId: ownerUserId,
        sourceKind: "issue_thread_interaction",
        sourceId: publicInteractionId,
        action: "resolved",
        cardType: "confirmation",
        title: "Public confirmation",
        projectName: "Visible Project",
        requesterLabel: "Chief of Staff",
        skippedAboveCount: 0,
        latencySeconds: 60,
      },
      {
        companyId,
        userId: ownerUserId,
        sourceKind: "issue_thread_interaction",
        sourceId: publicInteractionId,
        action: "claimed",
        cardType: "confirmation",
        title: "Public confirmation",
        projectName: "Visible Project",
        requesterLabel: "Chief of Staff",
        skippedAboveCount: 0,
        latencySeconds: 45,
      },
      {
        companyId,
        userId: ownerUserId,
        sourceKind: "issue_thread_interaction",
        sourceId: privateInteractionId,
        action: "resolved",
        cardType: "confirmation",
        title: "SECRET_COMP_TITLE",
        projectName: "Secret Comp Project",
        requesterLabel: "HR Lead",
        skippedAboveCount: 0,
        latencySeconds: 30,
      },
      {
        companyId,
        userId: ownerUserId,
        sourceKind: "issue_thread_interaction",
        sourceId: privateInteractionId,
        action: "claimed",
        cardType: "confirmation",
        title: "SECRET_COMP_TITLE",
        projectName: "Secret Comp Project",
        requesterLabel: "HR Lead",
        skippedAboveCount: 0,
        latencySeconds: 25,
      },
      {
        companyId,
        userId: ownerUserId,
        sourceKind: "decision",
        sourceId: privateDecisionId,
        action: "resolved",
        cardType: "decision",
        title: "SECRET_DECISION_EVENT",
        projectName: "Secret Target Project",
        requesterLabel: "HR Lead",
        skippedAboveCount: 0,
        latencySeconds: 45,
      },
      {
        companyId,
        userId: ownerUserId,
        sourceKind: "failed_run",
        sourceId: publicFailedRunId,
        action: "resolved",
        cardType: "problem",
        title: "Public failed run",
        projectName: "Visible Run Project",
        requesterLabel: "Chief of Staff",
        skippedAboveCount: 0,
        latencySeconds: 50,
      },
      {
        companyId,
        userId: ownerUserId,
        sourceKind: "failed_run",
        sourceId: privateFailedRunId,
        action: "resolved",
        cardType: "problem",
        title: "SECRET_PRIVATE_RUN",
        projectName: "Secret Run Project",
        requesterLabel: "HR Lead",
        skippedAboveCount: 0,
        latencySeconds: 50,
      },
    ]);

    await db.insert(invites).values({
      id: inviteId,
      companyId,
      inviteType: "company_join",
      tokenHash: `hash-${inviteId}`,
      allowedJoinTypes: "human",
      expiresAt: new Date("2099-01-01T00:00:00.000Z"),
    });
    await db.insert(joinRequests).values({
      id: joinRequestId,
      inviteId,
      companyId,
      requestType: "human",
      status: "pending_approval",
      requestIp: "127.0.0.1",
      requestEmailSnapshot: "candidate@example.com",
    });

    invalidateAttentionSummaryCache(db, companyId);

    // Regular agent without joins:approve and without access to otherUserId's private issue
    // or private errored agent sees ONLY the public interaction (not private items, private agent, or join_request).
    const agentFeed = await request(appFor(agentForOwner))
      .get(`/api/companies/${companyId}/attention?view=all`)
      .expect(200);
    const agentItemIds: string[] = agentFeed.body.items.map((item: { id: string }) => item.id);
    expect(agentItemIds.some((id) => id.includes(publicInteractionId))).toBe(true);
    expect(agentItemIds.some((id) => id.includes(privateInteractionId))).toBe(false);
    expect(agentItemIds.some((id) => id.includes(privateApprovalId))).toBe(false);
    expect(agentItemIds.some((id) => id.includes(privateDecisionId))).toBe(false);
    expect(agentItemIds.some((id) => id.includes(joinRequestId))).toBe(false);
    expect(agentItemIds.some((id) => id.includes(privateErroredAgentId))).toBe(false);
    expect(JSON.stringify(agentFeed.body.items)).not.toContain("SECRET_PRIVATE_AGENT");

    const agentSummary = await request(appFor(agentForOwner))
      .get(`/api/companies/${companyId}/attention/summary`)
      .expect(200);
    expect(agentSummary.body.totalCount).toBe(1);

    const agentTasks = await request(appFor(agentForOwner))
      .get(`/api/companies/${companyId}/attention/tasks`)
      .expect(200);
    expect(agentTasks.body.taskIds).toEqual([publicIssueId]);

    // Agent WITH joins:approve sees the join_request too, and summary cache does not collide.
    const approverFeed = await request(appFor(joinApproverForOwner))
      .get(`/api/companies/${companyId}/attention?view=all`)
      .expect(200);
    const approverItemIds: string[] = approverFeed.body.items.map((item: { id: string }) => item.id);
    expect(approverItemIds.some((id) => id.includes(publicInteractionId))).toBe(true);
    expect(approverItemIds.some((id) => id.includes(joinRequestId))).toBe(true);
    expect(approverItemIds.some((id) => id.includes(privateInteractionId))).toBe(false);
    expect(approverItemIds.some((id) => id.includes(privateApprovalId))).toBe(false);
    expect(approverItemIds.some((id) => id.includes(privateDecisionId))).toBe(false);

    const approverSummary = await request(appFor(joinApproverForOwner))
      .get(`/api/companies/${companyId}/attention/summary`)
      .expect(200);
    expect(approverSummary.body.totalCount).toBe(2);

    // Agent's view=mine receipts must not leak private-target decision receipts, and
    // prioritization profile must only summarize events whose sources the agent can read.
    const agentMineFeed = await request(appFor(agentForOwner))
      .get(`/api/companies/${companyId}/attention?view=mine`)
      .expect(200);
    expect(JSON.stringify(agentMineFeed.body.receipts ?? [])).not.toContain("SECRET_DECISION_RECEIPT");
    expect(JSON.stringify(agentMineFeed.body.receipts ?? [])).not.toContain(privateDecisionId);

    const agentScopedProfile = await request(appFor(agentForOwner))
      .get(`/api/companies/${companyId}/attention/prioritization`)
      .expect(200);
    expect(agentScopedProfile.body.profile?.profileSource).toBe("scoped");
    expect(agentScopedProfile.body.profile?.sourceActionCount).toBe(3);
    expect(agentScopedProfile.body.profile?.profileText).toContain("Visible Project");
    expect(agentScopedProfile.body.profile?.profileText).toContain("Visible Run Project");
    expect(agentScopedProfile.body.profile?.profileText).not.toContain("Secret Comp Project");
    expect(agentScopedProfile.body.profile?.profileText).not.toContain("Secret Target Project");
    expect(agentScopedProfile.body.profile?.profileText).not.toContain("Secret Run Project");
    expect(agentScopedProfile.body.profile?.profileText).not.toContain("SECRET_COMP_TITLE");
    expect(agentScopedProfile.body.profile?.profileText).not.toContain("SECRET_PRIVATE_RUN");

    // Board owner sees join_request too.
    const boardSummary = await request(appFor(boardOwner))
      .get(`/api/companies/${companyId}/attention/summary`)
      .expect(200);
    expect(boardSummary.body.totalCount).toBeGreaterThanOrEqual(2);
  });

  it("enforces inbox agent policies and cross-user boundaries fail-closed", async () => {
    const { companyId, ownerUserId, otherUserId, agentId, boardOwner, agentForOwner } = await seedBase();

    // Board user cannot read another user's inbox/preferences via ?userId=.
    await request(appFor(boardOwner))
      .get(`/api/companies/${companyId}/attention?userId=${encodeURIComponent(otherUserId)}`)
      .expect(403);
    await request(appFor(boardOwner))
      .get(`/api/companies/${companyId}/attention/prioritization?userId=${encodeURIComponent(otherUserId)}`)
      .expect(403);
    await request(appFor(boardOwner))
      .get(`/api/companies/${companyId}/inbox-dismissals?userId=${encodeURIComponent(otherUserId)}`)
      .expect(403);
    await request(appFor(boardOwner))
      .get(`/api/companies/${companyId}/sidebar-preferences/me?userId=${encodeURIComponent(otherUserId)}`)
      .expect(403);

    // Agent cannot read another user's inbox/preferences by default (no cross-user policy/grant).
    await request(appFor(agentForOwner))
      .get(`/api/companies/${companyId}/attention?userId=${encodeURIComponent(otherUserId)}`)
      .expect(403);
    await request(appFor(agentForOwner))
      .get(`/api/companies/${companyId}/attention/prioritization?userId=${encodeURIComponent(otherUserId)}`)
      .expect(403);

    // Once otherUserId explicitly allowlists this agent, cross-user read succeeds.
    await db.insert(userInboxAgentPolicies).values({
      companyId,
      userId: otherUserId,
      mode: "allowlist",
      allowedAgentIds: [agentId],
    });
    const crossUserProfile = await request(appFor(agentForOwner))
      .get(`/api/companies/${companyId}/attention/prioritization?userId=${encodeURIComponent(otherUserId)}`)
      .expect(200);
    expect(crossUserProfile.body.userId).toBe(otherUserId);

    // When ownerUserId disables agent inbox access, agent is denied on all personal read routes.
    await db.insert(userInboxAgentPolicies).values({
      companyId,
      userId: ownerUserId,
      mode: "disabled",
      allowedAgentIds: [],
    });
    await request(appFor(agentForOwner))
      .get(`/api/companies/${companyId}/attention`)
      .expect(403);
    await request(appFor(agentForOwner))
      .get(`/api/companies/${companyId}/attention/prioritization`)
      .expect(403);
    await request(appFor(agentForOwner))
      .get(`/api/companies/${companyId}/attention/summary`)
      .expect(403);
    await request(appFor(agentForOwner))
      .get(`/api/companies/${companyId}/inbox-dismissals`)
      .expect(403);
    await request(appFor(agentForOwner))
      .get(`/api/companies/${companyId}/sidebar-preferences/me`)
      .expect(403);
    await request(appFor(agentForOwner))
      .get(`/api/companies/${companyId}/sidebar-preferences/me/pins`)
      .expect(403);
  });

  it("omits unreadable private requester names from agent prioritization digests even when truncated or renamed", async () => {
    const { companyId, ownerUserId, otherUserId, agentId, agentForOwner } = await seedBase();
    const publicIssueId = randomUUID();
    const privateLongNameAgentId = randomUUID();
    const privateInteractionId = randomUUID();
    const publicInteractionId = randomUUID();
    const longPrivateAgentName =
      `SECRET_LONG_PRIVATE_AGENT_${"X".repeat(120)}_SUFFIX`;
    const truncatedPrivateLabel = longPrivateAgentName.slice(0, 120);

    await db.insert(agents).values({
      id: privateLongNameAgentId,
      companyId,
      name: longPrivateAgentName,
      role: "engineer",
      status: "idle",
      adapterType: "process",
      visibility: "private",
      privacyOwnerUserId: otherUserId,
    });
    await db.insert(issues).values({
      id: publicIssueId,
      companyId,
      title: "Public task with private requester",
      status: "in_progress",
      priority: "high",
    });
    await db.insert(issueThreadInteractions).values([
      {
        id: privateInteractionId,
        companyId,
        issueId: publicIssueId,
        kind: "request_confirmation",
        status: "resolved",
        title: "Private requester confirmation",
        createdByAgentId: privateLongNameAgentId,
        payload: { prompt: "Confirm?" } as never,
      },
      {
        id: publicInteractionId,
        companyId,
        issueId: publicIssueId,
        kind: "request_confirmation",
        status: "resolved",
        title: "Public requester confirmation",
        createdByAgentId: agentId,
        payload: { prompt: "Confirm?" } as never,
      },
    ]);
    await db.insert(userDecisionBehaviorEvents).values([
      {
        companyId,
        userId: ownerUserId,
        sourceKind: "issue_thread_interaction",
        sourceId: privateInteractionId,
        action: "resolved",
        cardType: "confirmation",
        title: "Private requester confirmation",
        projectName: "Shared Project",
        requesterLabel: truncatedPrivateLabel,
        skippedAboveCount: 0,
        latencySeconds: 30,
      },
      {
        companyId,
        userId: ownerUserId,
        sourceKind: "issue_thread_interaction",
        sourceId: privateInteractionId,
        action: "claimed",
        cardType: "confirmation",
        title: "Private requester confirmation",
        projectName: "Shared Project",
        requesterLabel: "STALE_OLD_PRIVATE_AGENT_NAME",
        skippedAboveCount: 0,
        latencySeconds: 20,
      },
      {
        companyId,
        userId: ownerUserId,
        sourceKind: "issue_thread_interaction",
        sourceId: publicInteractionId,
        action: "resolved",
        cardType: "confirmation",
        title: "Public requester confirmation",
        projectName: "Shared Project",
        requesterLabel: "Chief of Staff",
        skippedAboveCount: 0,
        latencySeconds: 25,
      },
    ]);

    const res = await request(appFor(agentForOwner))
      .get(`/api/companies/${companyId}/attention/prioritization`)
      .expect(200);

    expect(res.body.profile?.profileSource).toBe("scoped");
    expect(res.body.profile?.profileText).toContain("Shared Project");
    expect(res.body.profile?.profileText).toContain("Chief of Staff");
    expect(res.body.profile?.profileText).not.toContain("SECRET_LONG_PRIVATE_AGENT");
    expect(res.body.profile?.profileText).not.toContain("STALE_OLD_PRIVATE_AGENT_NAME");
  });

  it("exposes agent-readable attention, prioritization, dismissal, and sidebar preference GET operations in the OpenAPI spec while keeping mutations board-only", () => {
    const spec = buildOpenApiSpec() as any;
    const paths = spec.paths as Record<string, Record<string, any>>;

    for (const path of [
      "/api/companies/{companyId}/attention",
      "/api/companies/{companyId}/attention/summary",
      "/api/companies/{companyId}/attention/tasks",
      "/api/companies/{companyId}/attention/prioritization",
      "/api/companies/{companyId}/attention/history",
      "/api/companies/{companyId}/attention/run-history",
      "/api/companies/{companyId}/inbox-dismissals",
      "/api/companies/{companyId}/sidebar-preferences/me",
      "/api/companies/{companyId}/sidebar-preferences/me/pins",
    ]) {
      expect(paths[path]?.get?.["x-paperclip-authorization"], `GET ${path}`).toEqual({ actor: "board_or_agent" });
    }

    // Verify /attention/prioritization OpenAPI status schema matches runtime response.
    const prioritizationStatusProps =
      paths["/api/companies/{companyId}/attention/prioritization"]?.get?.responses?.["200"]?.content?.[
        "application/json"
      ]?.schema?.properties?.status?.properties;
    expect(Object.keys(prioritizationStatusProps ?? {}).sort()).toEqual([
      "active",
      "decisionModelReady",
      "experimentalEnabled",
    ]);

    // Mutations remain board-only in the OpenAPI spec.
    for (const path of [
      "/api/companies/{companyId}/attention/prioritization/reset",
      "/api/companies/{companyId}/attention/{sourceKind}/{sourceId}/claim",
      "/api/companies/{companyId}/attention/{sourceKind}/{sourceId}/close",
      "/api/companies/{companyId}/attention/{sourceKind}/{sourceId}/transfer",
    ]) {
      expect(paths[path]?.post?.["x-paperclip-authorization"], `POST ${path}`).toEqual({ actor: "board" });
    }
  });
});
