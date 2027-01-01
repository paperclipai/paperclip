import { randomBytes, randomUUID } from "node:crypto";
import {
  agents,
  approvals,
  authUsers,
  budgetIncidents,
  budgetPolicies,
  companies,
  companyMemberships,
  createDb,
  decisionQueueItems,
  decisionQueues,
  decisions,
  heartbeatRuns,
  invites,
  issueApprovals,
  issueRecoveryActions,
  issueThreadInteractions,
  issues,
  joinRequests,
  projectAccessMembers,
  projects,
} from "@paperclipai/db";
import type { AttentionSourceKind } from "@paperclipai/shared";
import type { AuthorizationActor } from "../../services/authorization.js";
import { expect } from "vitest";
import { meterDatabaseStatements } from "./database-statement-meter.js";
import { captureClientQueries, explainGenericPlanTree, flattenPlan } from "./query-plan.js";
import {
  decisionSourceKey,
  resolveReadableDecisionSourceKeys,
  type DecisionSourceRef,
} from "../../services/decision-source-visibility.js";

export type ScaleVisibilityFixture = {
  companyId: string;
  agentId: string;
  otherAgentId: string;
  lowTrustAgentId: string;
  foreignAgentId: string;
  alertAgentIds: string[];
  openIssueIds: string[];
  lowTrustProjectIssueIds: string[];
  privateProjectIssueIds: string[];
  memberOwnedPrivateIssueIds: string[];
  otherOwnedPrivateIssueIds: string[];
  hiddenIssueIds: string[];
  memberDashboardIssueId: string;
  issueLevelLowTrustBlockedId: string;
  foreignIssueId: string;
  interactionOpenIds: string[];
  interactionLowTrustIds: string[];
  interactionHiddenIds: string[];
  unlinkedApprovalIds: string[];
  openLinkedApprovalIds: string[];
  hiddenLinkedApprovalIds: string[];
  tieBreakCreatedAtFirstPrivateApprovalId: string;
  tieBreakSameTimestampUuidOrderApprovalId: string;
  decisionHiddenIds: string[];
  recoveryOpenIds: string[];
  recoveryLowTrustIds: string[];
  recoveryHiddenIds: string[];
  ownUnkeyedRunIds: string[];
  otherUnkeyedRunIds: string[];
  taskIdKeyedRunId: string;
  uppercaseKeyedRunId: string;
  emptyStringIssueRunId: string;
  malformedIssueRunId: string;
  nullSnapshotOwnRunId: string;
  hiddenIssueRunId: string;
  joinRequestIds: string[];
  budgetIncidentIds: string[];
  allSources: DecisionSourceRef[];
  queueItemCount: number;
  actors: {
    localBoard: AuthorizationActor;
    memberBoard: AuthorizationActor;
    viewerBoard: AuthorizationActor;
    outsiderBoard: AuthorizationActor;
    agentForMember: AuthorizationActor;
    agentForViewer: AuthorizationActor;
    lowTrustAgent: AuthorizationActor;
  };
};

export async function seedDecisionQueueVisibilityScaleFixture(
  db: ReturnType<typeof createDb>,
  companyId: string,
  agentId: string,
): Promise<ScaleVisibilityFixture> {
  const otherCompanyId = randomUUID();
  const otherAgentId = randomUUID();
  const lowTrustAgentId = randomUUID();
  const foreignAgentId = randomUUID();
  const alertAgentIds = Array.from({ length: 18 }, () => randomUUID());
  const openProjectId = randomUUID();
  const privateProjectId = randomUUID();
  const lowTrustProjectId = randomUUID();
  const memberUserId = `member-user-${randomUUID()}`;
  const viewerUserId = `viewer-user-${randomUUID()}`;
  const outsiderUserId = `outsider-user-${randomUUID()}`;
  const now = new Date("2026-08-01T12:00:00.000Z");

  await db.insert(companies).values({ id: otherCompanyId, name: "Foreign Co", issuePrefix: "FGN" });
  await db.insert(authUsers).values(
    [memberUserId, viewerUserId, outsiderUserId].map((id, idx) => ({
      id,
      name: `Scale User ${idx}`,
      email: `${id}@example.test`,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    })),
  );
  await db.insert(companyMemberships).values([
    { companyId, principalType: "user", principalId: memberUserId, status: "active", membershipRole: "member", updatedAt: now },
    { companyId, principalType: "user", principalId: viewerUserId, status: "active", membershipRole: "viewer", updatedAt: now },
  ]);

  const incompressible24Kb = randomBytes(12_288).toString("hex");
  const incompressible18Kb = randomBytes(9_216).toString("hex");

  await db.insert(projects).values([
    { id: openProjectId, companyId, name: "Open Eng", visibility: "open", executionWorkspacePolicy: { enabled: true, workspaceRuntime: { blob: incompressible18Kb } } },
    { id: privateProjectId, companyId, name: "Private Deals", visibility: "private", executionWorkspacePolicy: { enabled: true, workspaceRuntime: { blob: incompressible18Kb } } },
    { id: lowTrustProjectId, companyId, name: "Sandbox Review", visibility: "open" },
  ]);
  await db.insert(projectAccessMembers).values([
    { companyId, projectId: privateProjectId, subjectType: "user", subjectId: memberUserId },
    { companyId, projectId: privateProjectId, subjectType: "agent", subjectId: agentId },
  ]);

  const makeAgent = (
    id: string,
    targetCompanyId: string,
    name: string,
    status: string,
    permissions: Record<string, unknown> = {},
  ): typeof agents.$inferInsert => ({
    id,
    companyId: targetCompanyId,
    name,
    role: "engineer",
    status,
    adapterType: "codex_local",
    adapterConfig: {},
    runtimeConfig: {},
    permissions,
  });

  await db.insert(agents).values([
    makeAgent(otherAgentId, companyId, "Other Engineer", "idle"),
    makeAgent(lowTrustAgentId, companyId, "Low Trust Reviewer", "idle", {
      trustPreset: "low_trust_review",
      authorizationPolicy: {
        trustPreset: "low_trust_review",
        trustBoundary: { mode: "low_trust_review", projectIds: [lowTrustProjectId], allowedAgentIds: [alertAgentIds[0]!] },
      },
    }),
    makeAgent(foreignAgentId, otherCompanyId, "Foreign Agent", "error"),
    ...alertAgentIds.map((id, idx) => makeAgent(id, companyId, `Scale Alert Agent ${idx + 1}`, "error")),
  ]);

  const openIssueIds = Array.from({ length: 2_050 }, () => randomUUID());
  const lowTrustProjectIssueIds = Array.from({ length: 40 }, () => randomUUID());
  const privateProjectIssueIds = Array.from({ length: 40 }, () => randomUUID());
  const memberOwnedPrivateIssueIds = Array.from({ length: 20 }, () => randomUUID());
  const otherOwnedPrivateIssueIds = Array.from({ length: 20 }, () => randomUUID());
  const hiddenIssueIds = Array.from({ length: 30 }, () => randomUUID());
  const memberDashboardIssueId = randomUUID();
  const issueLevelLowTrustBlockedId = randomUUID();
  const foreignIssueId = randomUUID();
  const heavyExecutionPolicy = { mode: "normal", commentRequired: true, stages: [{ id: "stage-1", notes: incompressible24Kb }] };

  const makeIssue = (id: string, prefix: string, idx: number, extra: Partial<typeof issues.$inferInsert> = {}): typeof issues.$inferInsert => ({
    id,
    companyId,
    projectId: openProjectId,
    identifier: `${prefix}-${idx + 1}`,
    title: `${prefix} ${idx + 1}`,
    status: "in_review",
    visibility: "open",
    executionPolicy: heavyExecutionPolicy,
    ...extra,
  });

  const allIssueRows: Array<typeof issues.$inferInsert> = [
    ...openIssueIds.map((id, idx) => makeIssue(id, "DQC-OPEN", idx)),
    ...lowTrustProjectIssueIds.map((id, idx) => makeIssue(id, "DQC-LT", idx, { projectId: lowTrustProjectId })),
    ...privateProjectIssueIds.map((id, idx) => makeIssue(id, "DQC-PRIVPROJ", idx, { projectId: privateProjectId })),
    ...memberOwnedPrivateIssueIds.map((id, idx) => makeIssue(id, "DQC-PRIVMEM", idx, { visibility: "private", responsibleUserId: memberUserId, assigneeAgentId: agentId })),
    ...otherOwnedPrivateIssueIds.map((id, idx) => makeIssue(id, "DQC-PRIVOTH", idx, { visibility: "private", responsibleUserId: outsiderUserId, assigneeAgentId: otherAgentId })),
    ...hiddenIssueIds.map((id, idx) => makeIssue(id, "DQC-HID", idx, { hiddenAt: now })),
    makeIssue(memberDashboardIssueId, "DQC-DASH", 0, {
      projectId: null,
      status: "in_progress",
      originKind: "responsibility_dashboard",
      originId: memberUserId,
      responsibleUserId: memberUserId,
      assigneeAgentId: agentId,
    }),
    makeIssue(issueLevelLowTrustBlockedId, "DQC-ISS-LT", 0, {
      executionPolicy: { ...heavyExecutionPolicy, reviewPreset: { id: "low_trust_review", version: 1, rawOutputDisposition: "quarantined" } },
    }),
    { id: foreignIssueId, companyId: otherCompanyId, identifier: "FGN-1", title: "Foreign issue", status: "in_review", visibility: "open" },
  ];

  for (let offset = 0; offset < allIssueRows.length; offset += 500) {
    await db.insert(issues).values(allIssueRows.slice(offset, offset + 500));
  }

  const makeInteraction = (issId: string) => ({
    id: randomUUID(),
    companyId,
    issueId: issId,
    kind: "ask_user_questions" as const,
    status: "pending" as const,
    payload: { version: 1, questions: [] } as never,
  });
  const interactionOpenRows = openIssueIds.slice(0, 320).map(makeInteraction);
  const interactionLowTrustRows = lowTrustProjectIssueIds.slice(0, 10).map(makeInteraction);
  const interactionPrivateProjRows = privateProjectIssueIds.slice(0, 10).map(makeInteraction);
  const interactionHiddenRows = hiddenIssueIds.slice(0, 10).map(makeInteraction);
  await db.insert(issueThreadInteractions).values([
    ...interactionOpenRows,
    ...interactionLowTrustRows,
    ...interactionPrivateProjRows,
    ...interactionHiddenRows,
  ]);

  const unlinkedApprovalIds = Array.from({ length: 40 }, () => randomUUID());
  const openLinkedApprovalIds = Array.from({ length: 40 }, () => randomUUID());
  const hiddenLinkedApprovalIds = Array.from({ length: 10 }, () => randomUUID());
  const tieBreakCreatedAtFirstPrivateApprovalId = randomUUID();
  const tieBreakSameTimestampUuidOrderApprovalId = randomUUID();

  await db.insert(approvals).values(
    [
      ...unlinkedApprovalIds,
      ...openLinkedApprovalIds,
      ...hiddenLinkedApprovalIds,
      tieBreakCreatedAtFirstPrivateApprovalId,
      tieBreakSameTimestampUuidOrderApprovalId,
    ].map((id) => ({ id, companyId, type: "request_board_approval", status: "pending", payload: {} })),
  );

  const lowUuidOpenIssueId = "00000000-0000-4000-8000-000000000001";
  const highUuidPrivateIssueId = "ffffffff-ffff-4fff-bfff-ffffffffffff";
  await db.insert(issues).values([
    { id: lowUuidOpenIssueId, companyId, projectId: openProjectId, identifier: "DQC-TIE-LOW", title: "Low UUID", status: "in_review", visibility: "open" },
    { id: highUuidPrivateIssueId, companyId, projectId: openProjectId, identifier: "DQC-TIE-HIGH", title: "High UUID", status: "in_review", visibility: "private", responsibleUserId: outsiderUserId, assigneeAgentId: otherAgentId },
  ]);

  await db.insert(issueApprovals).values([
    ...openLinkedApprovalIds.map((approvalId, idx) => ({ companyId, approvalId, issueId: openIssueIds[320 + idx]!, createdAt: now })),
    ...hiddenLinkedApprovalIds.map((approvalId, idx) => ({ companyId, approvalId, issueId: hiddenIssueIds[idx]!, createdAt: now })),
    { companyId, approvalId: tieBreakCreatedAtFirstPrivateApprovalId, issueId: otherOwnedPrivateIssueIds[0]!, createdAt: new Date("2026-08-01T10:00:00.000Z") },
    { companyId, approvalId: tieBreakCreatedAtFirstPrivateApprovalId, issueId: openIssueIds[0]!, createdAt: new Date("2026-08-01T11:00:00.000Z") },
    { companyId, approvalId: tieBreakSameTimestampUuidOrderApprovalId, issueId: highUuidPrivateIssueId, createdAt: now },
    { companyId, approvalId: tieBreakSameTimestampUuidOrderApprovalId, issueId: lowUuidOpenIssueId, createdAt: now },
  ]);

  const anchorRunId = randomUUID();
  const ownUnkeyedRunIds = Array.from({ length: 15 }, () => randomUUID());
  const otherUnkeyedRunIds = Array.from({ length: 15 }, () => randomUUID());
  const openKeyedRunIds = Array.from({ length: 40 }, () => randomUUID());
  const taskIdKeyedRunId = randomUUID();
  const uppercaseKeyedRunId = randomUUID();
  const emptyStringIssueRunId = randomUUID();
  const malformedIssueRunId = randomUUID();
  const nullSnapshotOwnRunId = randomUUID();
  const hiddenIssueRunId = randomUUID();
  const privateProjRunId = randomUUID();

  const makeFailedRun = (id: string, ownerId: string, contextSnapshot: Record<string, unknown> | null): typeof heartbeatRuns.$inferInsert => ({
    id,
    companyId,
    agentId: ownerId,
    status: "failed",
    contextSnapshot,
  });

  await db.insert(heartbeatRuns).values([
    { id: anchorRunId, companyId, agentId, status: "succeeded", contextSnapshot: {} },
    ...ownUnkeyedRunIds.map((id) => makeFailedRun(id, agentId, { blob: incompressible18Kb })),
    ...otherUnkeyedRunIds.map((id) => makeFailedRun(id, otherAgentId, { blob: incompressible18Kb })),
    ...openKeyedRunIds.map((id, idx) => makeFailedRun(id, otherAgentId, { issueId: openIssueIds[400 + idx]!, blob: incompressible18Kb })),
    makeFailedRun(taskIdKeyedRunId, otherAgentId, { taskId: lowTrustProjectIssueIds[0]!, blob: incompressible18Kb }),
    makeFailedRun(uppercaseKeyedRunId, otherAgentId, { issueId: openIssueIds[450]!.toUpperCase(), blob: incompressible18Kb }),
    makeFailedRun(emptyStringIssueRunId, agentId, { issueId: "", blob: incompressible18Kb }),
    makeFailedRun(malformedIssueRunId, agentId, { issueId: "not-a-valid-uuid", blob: incompressible18Kb }),
    makeFailedRun(nullSnapshotOwnRunId, agentId, null),
    makeFailedRun(hiddenIssueRunId, agentId, { issueId: hiddenIssueIds[0]!, blob: incompressible18Kb }),
    makeFailedRun(privateProjRunId, agentId, { issueId: privateProjectIssueIds[0]!, blob: incompressible18Kb }),
  ]);

  const decisionOpenIds = Array.from({ length: 50 }, () => randomUUID());
  const decisionPrivProjIds = Array.from({ length: 5 }, () => randomUUID());
  const decisionHiddenIds = Array.from({ length: 5 }, () => randomUUID());
  const makeDecision = (id: string, originIssueId: string): typeof decisions.$inferInsert => ({
    id,
    companyId,
    originAgentId: agentId,
    originIssueId,
    originRunId: anchorRunId,
    title: "Decision",
    body: "Choose option",
    options: [],
    expiresAt: new Date("2026-09-01T00:00:00.000Z"),
    signedSpec: "sig",
    targetSnapshots: {},
  });
  await db.insert(decisions).values([
    ...decisionOpenIds.map((id, idx) => makeDecision(id, openIssueIds[500 + idx]!)),
    ...decisionPrivProjIds.map((id, idx) => makeDecision(id, privateProjectIssueIds[idx]!)),
    ...decisionHiddenIds.map((id, idx) => makeDecision(id, hiddenIssueIds[idx]!)),
  ]);

  const recoveryOpenIds = Array.from({ length: 50 }, () => randomUUID());
  const recoveryLowTrustIds = Array.from({ length: 5 }, () => randomUUID());
  const recoveryHiddenIds = Array.from({ length: 5 }, () => randomUUID());
  const makeRecovery = (id: string, sourceIssueId: string, fp: string): typeof issueRecoveryActions.$inferInsert => ({
    id,
    companyId,
    sourceIssueId,
    kind: "stranded_assigned_issue",
    status: "escalated",
    ownerType: "board",
    cause: "fixture",
    fingerprint: fp,
    nextAction: "Inspect",
  });
  await db.insert(issueRecoveryActions).values([
    ...recoveryOpenIds.map((id, idx) => makeRecovery(id, openIssueIds[600 + idx]!, `rec-open-${idx}`)),
    ...recoveryLowTrustIds.map((id, idx) => makeRecovery(id, lowTrustProjectIssueIds[idx]!, `rec-lt-${idx}`)),
    ...recoveryHiddenIds.map((id, idx) => makeRecovery(id, hiddenIssueIds[idx]!, `rec-hid-${idx}`)),
  ]);

  const inviteIds = Array.from({ length: 15 }, () => randomUUID());
  const joinRequestIds = Array.from({ length: 15 }, () => randomUUID());
  await db.insert(invites).values(inviteIds.map((id, idx) => ({ id, companyId, tokenHash: `tok-${id}-${idx}`, expiresAt: new Date("2026-09-01T00:00:00.000Z") })));
  await db.insert(joinRequests).values(joinRequestIds.map((id, idx) => ({ id, inviteId: inviteIds[idx]!, companyId, requestType: "agent", status: "pending_approval", requestIp: "127.0.0.1" })));

  const budgetPolicyId = randomUUID();
  const budgetIncidentIds = Array.from({ length: 15 }, () => randomUUID());
  await db.insert(budgetPolicies).values({ id: budgetPolicyId, companyId, scopeType: "company", scopeId: companyId, metric: "billed_cents", windowKind: "monthly", amount: 10_000 });
  await db.insert(budgetIncidents).values(
    budgetIncidentIds.map((id, idx) => ({
      id,
      companyId,
      policyId: budgetPolicyId,
      scopeType: "company",
      scopeId: companyId,
      metric: "billed_cents",
      windowKind: "monthly",
      windowStart: new Date(now.getTime() + idx * 60_000),
      windowEnd: new Date(now.getTime() + (idx + 1) * 86_400_000),
      thresholdType: "hard_stop",
      amountLimit: 10_000,
      amountObserved: 12_000,
      status: "closed",
    })),
  );

  const [opsQueue, triageQueue] = await db
    .insert(decisionQueues)
    .values([
      { companyId, key: "ops-scale", title: "Ops Scale", createdByType: "system" },
      { companyId, key: "triage-scale", title: "Triage Scale", createdByType: "system" },
    ])
    .returning();

  const ref = (sourceKind: AttentionSourceKind, sourceId: string): DecisionSourceRef => ({ sourceKind, sourceId });
  const opsSources: DecisionSourceRef[] = [
    ...openIssueIds.slice(0, 1_250).map((id, idx) => ref("review", idx < 5 ? id.toUpperCase() : id)),
    ...lowTrustProjectIssueIds.map((id) => ref("review", id)),
    ...privateProjectIssueIds.map((id) => ref("review", id)),
    ...memberOwnedPrivateIssueIds.map((id) => ref("review", id)),
    ...otherOwnedPrivateIssueIds.map((id) => ref("review", id)),
    ...hiddenIssueIds.slice(0, 15).map((id) => ref("review", id)),
    ref("review", memberDashboardIssueId),
    ref("review", issueLevelLowTrustBlockedId),
    ref("review", foreignIssueId),
    ref("review", randomUUID()),
    ref("review", "invalid-uuid-token"),
    ...openIssueIds.slice(1_250, 1_700).map((id) => ref("blocker_attention", id)),
    ...hiddenIssueIds.slice(15, 25).map((id) => ref("blocker_attention", id)),
    ...openIssueIds.slice(1_700, 2_050).map((id) => ref("productivity_review", id)),
    ...hiddenIssueIds.slice(25, 30).map((id) => ref("productivity_review", id)),
    ...unlinkedApprovalIds.map((id) => ref("approval", id)),
    ...openLinkedApprovalIds.map((id, idx) => ref("approval", idx === 0 ? id.toUpperCase() : id)),
    ...hiddenLinkedApprovalIds.map((id) => ref("approval", id)),
    ref("approval", tieBreakCreatedAtFirstPrivateApprovalId),
    ref("approval", tieBreakSameTimestampUuidOrderApprovalId),
    ...decisionOpenIds.map((id) => ref("decision", id)),
    ...decisionPrivProjIds.map((id) => ref("decision", id)),
    ...decisionHiddenIds.map((id) => ref("decision", id)),
    ...recoveryOpenIds.map((id) => ref("recovery_action", id)),
    ...recoveryLowTrustIds.map((id) => ref("recovery_action", id)),
    ...recoveryHiddenIds.map((id) => ref("recovery_action", id)),
    ...ownUnkeyedRunIds.map((id) => ref("failed_run", id)),
    ...otherUnkeyedRunIds.map((id) => ref("failed_run", id)),
    ...openKeyedRunIds.map((id) => ref("failed_run", id)),
    ref("failed_run", taskIdKeyedRunId),
    ref("failed_run", uppercaseKeyedRunId),
    ref("failed_run", emptyStringIssueRunId),
    ref("failed_run", malformedIssueRunId),
    ref("failed_run", nullSnapshotOwnRunId),
    ref("failed_run", hiddenIssueRunId),
    ref("failed_run", privateProjRunId),
    ...[agentId, otherAgentId, lowTrustAgentId, foreignAgentId, ...alertAgentIds].map((id) => ref("agent_error_alert", id)),
    ...joinRequestIds.map((id) => ref("join_request", id)),
    ...budgetIncidentIds.map((id) => ref("budget_alert", id)),
  ];

  const triageSources: DecisionSourceRef[] = [
    ...interactionOpenRows.map((row) => ref("issue_thread_interaction", row.id)),
    ...interactionLowTrustRows.map((row) => ref("issue_thread_interaction", row.id)),
    ...interactionPrivateProjRows.map((row) => ref("issue_thread_interaction", row.id)),
    ...interactionHiddenRows.map((row) => ref("issue_thread_interaction", row.id)),
  ];

  const queueItemRows = [
    ...opsSources.map((s) => ({ companyId, queueId: opsQueue!.id, sourceKind: s.sourceKind, sourceId: s.sourceId, addedByType: "system" })),
    ...triageSources.map((s) => ({ companyId, queueId: triageQueue!.id, sourceKind: s.sourceKind, sourceId: s.sourceId, addedByType: "system" })),
  ];
  for (let offset = 0; offset < queueItemRows.length; offset += 1_000) {
    await db.insert(decisionQueueItems).values(queueItemRows.slice(offset, offset + 1_000));
  }

  await db.$client.unsafe(
    "VACUUM ANALYZE issues, approvals, issue_approvals, decisions, issue_thread_interactions, issue_recovery_actions, heartbeat_runs, agents, join_requests, budget_incidents, decision_queue_items",
  );

  const baseAgentActor = (targetAgentId: string): AuthorizationActor => ({
    type: "agent",
    source: "agent_key",
    companyId,
    agentId: targetAgentId,
    keyId: null,
    keyScope: { kind: "standard" },
    runId: null,
  });

  return {
    companyId,
    agentId,
    otherAgentId,
    lowTrustAgentId,
    foreignAgentId,
    alertAgentIds,
    openIssueIds,
    lowTrustProjectIssueIds,
    privateProjectIssueIds,
    memberOwnedPrivateIssueIds,
    otherOwnedPrivateIssueIds,
    hiddenIssueIds,
    memberDashboardIssueId,
    issueLevelLowTrustBlockedId,
    foreignIssueId,
    interactionOpenIds: interactionOpenRows.map((r) => r.id),
    interactionLowTrustIds: interactionLowTrustRows.map((r) => r.id),
    interactionHiddenIds: interactionHiddenRows.map((r) => r.id),
    unlinkedApprovalIds,
    openLinkedApprovalIds,
    hiddenLinkedApprovalIds,
    tieBreakCreatedAtFirstPrivateApprovalId,
    tieBreakSameTimestampUuidOrderApprovalId,
    decisionHiddenIds,
    recoveryOpenIds,
    recoveryLowTrustIds,
    recoveryHiddenIds,
    ownUnkeyedRunIds,
    otherUnkeyedRunIds,
    taskIdKeyedRunId,
    uppercaseKeyedRunId,
    emptyStringIssueRunId,
    malformedIssueRunId,
    nullSnapshotOwnRunId,
    hiddenIssueRunId,
    joinRequestIds,
    budgetIncidentIds,
    allSources: [...opsSources, ...triageSources],
    queueItemCount: queueItemRows.length,
    actors: {
      localBoard: { type: "board", source: "local_implicit", userId: memberUserId, companyIds: [companyId], isInstanceAdmin: false },
      memberBoard: { type: "board", source: "session", userId: memberUserId, companyIds: [companyId], isInstanceAdmin: false },
      viewerBoard: { type: "board", source: "session", userId: viewerUserId, companyIds: [companyId], isInstanceAdmin: false },
      outsiderBoard: { type: "board", source: "session", userId: outsiderUserId, companyIds: [companyId], isInstanceAdmin: false },
      agentForMember: { ...baseAgentActor(agentId), authorizingUserId: memberUserId },
      agentForViewer: { ...baseAgentActor(agentId), authorizingUserId: viewerUserId },
      lowTrustAgent: { ...baseAgentActor(lowTrustAgentId), authorizingUserId: memberUserId },
    },
  };
}

export async function withProjectsResolvedBeforeIssues<T>(
  targetDb: ReturnType<typeof createDb>,
  work: () => Promise<T>,
): Promise<T> {
  const client = targetDb.$client as unknown as {
    unsafe: (query: string, params?: unknown, opts?: unknown) => Record<string, unknown>;
  };
  const originalUnsafe = client.unsafe;
  const boundUnsafe = originalUnsafe.bind(client);
  let markProjectQueryDone!: () => void;
  let sawProjectQuery = false;
  let sawIssueQuery = false;
  const projectQueryDone = new Promise<void>((resolve) => {
    markProjectQueryDone = resolve;
  });
  const wrapPending = (raw: Record<string, unknown>, kind: "projects" | "issues"): Record<string, unknown> =>
    new Proxy(raw, {
      get(target, prop, receiver) {
        if (prop === "values" && typeof target.values === "function") {
          return (...vArgs: unknown[]) =>
            wrapPending((target.values as (...a: unknown[]) => Record<string, unknown>).apply(target, vArgs), kind);
        }
        if (prop === "then" && typeof target.then === "function") {
          const gated = new Promise<unknown>((resolve, reject) => {
            (target.then as Promise<unknown>["then"]).call(
              target,
              (rows) => {
                if (kind === "projects") {
                  markProjectQueryDone();
                  resolve(rows);
                } else {
                  projectQueryDone.then(() => resolve(rows), reject);
                }
              },
              (err) => {
                if (kind === "projects") markProjectQueryDone();
                reject(err);
              },
            );
          });
          return gated.then.bind(gated);
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  client.unsafe = (query: string, params?: unknown, opts?: unknown) => {
    const raw = boundUnsafe(query, params, opts);
    if (query.includes('from "issues"') && query.includes('left join "projects"')) {
      sawIssueQuery = true;
      return wrapPending(raw, "issues");
    }
    if (query.includes('from "projects"')) {
      sawProjectQuery = true;
      return wrapPending(raw, "projects");
    }
    return raw;
  };
  let result: T;
  try {
    result = await work();
  } finally {
    client.unsafe = originalUnsafe;
  }
  expect(sawProjectQuery).toBe(true);
  expect(sawIssueQuery).toBe(true);
  return result;
}

export async function assertDecisionQueueVisibilityScaleParityAndBudgets(input: {
  db: ReturnType<typeof createDb>;
  connectionUrl: string;
  fx: ScaleVisibilityFixture;
  fetchQueues: (actor: Record<string, unknown>, meteredDb: ReturnType<typeof createDb>) => Promise<Array<{ itemCount: number }>>;
}) {
  const { db, connectionUrl, fx, fetchQueues } = input;
  const { companyId } = fx;
  expect(fx.queueItemCount).toBeGreaterThan(2_800);

  const [toastCheck] = await db.$client.unsafe<Array<{ toast_bytes: string }>>(
    "SELECT (pg_total_relation_size('issues') - pg_relation_size('issues') - pg_indexes_size('issues'))::text AS toast_bytes",
  );
  expect(Number(toastCheck?.toast_bytes ?? 0)).toBeGreaterThan(20_000_000);

  const [localSet, memberSet, viewerSet, outsiderSet, agentMemberSet, agentViewerSet, lowTrustSet] = await Promise.all([
    resolveReadableDecisionSourceKeys(db, fx.actors.localBoard, companyId, fx.allSources),
    resolveReadableDecisionSourceKeys(db, fx.actors.memberBoard, companyId, fx.allSources),
    resolveReadableDecisionSourceKeys(db, fx.actors.viewerBoard, companyId, fx.allSources),
    resolveReadableDecisionSourceKeys(db, fx.actors.outsiderBoard, companyId, fx.allSources),
    resolveReadableDecisionSourceKeys(db, fx.actors.agentForMember, companyId, fx.allSources),
    resolveReadableDecisionSourceKeys(db, fx.actors.agentForViewer, companyId, fx.allSources),
    resolveReadableDecisionSourceKeys(db, fx.actors.lowTrustAgent, companyId, fx.allSources),
  ]);

  expect(outsiderSet.size).toBe(0);
  const neverVisibleKeys = [
    decisionSourceKey("review", fx.hiddenIssueIds[0]!),
    decisionSourceKey("blocker_attention", fx.hiddenIssueIds[15]!),
    decisionSourceKey("productivity_review", fx.hiddenIssueIds[25]!),
    decisionSourceKey("approval", fx.hiddenLinkedApprovalIds[0]!),
    decisionSourceKey("decision", fx.decisionHiddenIds[0]!),
    decisionSourceKey("recovery_action", fx.recoveryHiddenIds[0]!),
    decisionSourceKey("issue_thread_interaction", fx.interactionHiddenIds[0]!),
    decisionSourceKey("failed_run", fx.hiddenIssueRunId),
    decisionSourceKey("failed_run", fx.malformedIssueRunId),
    decisionSourceKey("review", fx.foreignIssueId),
    decisionSourceKey("agent_error_alert", fx.foreignAgentId),
    decisionSourceKey("review", "invalid-uuid-token"),
  ];
  for (const set of [localSet, memberSet, viewerSet, agentMemberSet, agentViewerSet, lowTrustSet]) {
    for (const key of neverVisibleKeys) expect(set.has(key)).toBe(false);
  }

  expect([
    memberSet.has(decisionSourceKey("review", fx.openIssueIds[0]!.toUpperCase())),
    memberSet.has(decisionSourceKey("approval", fx.openLinkedApprovalIds[0]!.toUpperCase())),
    memberSet.has(decisionSourceKey("failed_run", fx.uppercaseKeyedRunId)),
    localSet.has(decisionSourceKey("approval", fx.tieBreakCreatedAtFirstPrivateApprovalId)),
    !memberSet.has(decisionSourceKey("approval", fx.tieBreakCreatedAtFirstPrivateApprovalId)),
    !viewerSet.has(decisionSourceKey("approval", fx.tieBreakCreatedAtFirstPrivateApprovalId)),
    memberSet.has(decisionSourceKey("approval", fx.tieBreakSameTimestampUuidOrderApprovalId)),
    viewerSet.has(decisionSourceKey("approval", fx.tieBreakSameTimestampUuidOrderApprovalId)),
    agentMemberSet.has(decisionSourceKey("approval", fx.tieBreakSameTimestampUuidOrderApprovalId)),
    memberSet.has(decisionSourceKey("review", fx.privateProjectIssueIds[0]!)),
    !viewerSet.has(decisionSourceKey("review", fx.privateProjectIssueIds[0]!)),
    agentMemberSet.has(decisionSourceKey("review", fx.privateProjectIssueIds[0]!)),
    !agentViewerSet.has(decisionSourceKey("review", fx.privateProjectIssueIds[0]!)),
    memberSet.has(decisionSourceKey("review", fx.memberOwnedPrivateIssueIds[0]!)),
    !viewerSet.has(decisionSourceKey("review", fx.memberOwnedPrivateIssueIds[0]!)),
    !memberSet.has(decisionSourceKey("review", fx.otherOwnedPrivateIssueIds[0]!)),
    localSet.has(decisionSourceKey("review", fx.otherOwnedPrivateIssueIds[0]!)),
    memberSet.has(decisionSourceKey("review", fx.memberDashboardIssueId)),
    !viewerSet.has(decisionSourceKey("review", fx.memberDashboardIssueId)),
    agentMemberSet.has(decisionSourceKey("review", fx.memberDashboardIssueId)),
    !agentViewerSet.has(decisionSourceKey("review", fx.memberDashboardIssueId)),
    memberSet.has(decisionSourceKey("approval", fx.unlinkedApprovalIds[0]!)),
    viewerSet.has(decisionSourceKey("approval", fx.unlinkedApprovalIds[0]!)),
    !agentMemberSet.has(decisionSourceKey("approval", fx.unlinkedApprovalIds[0]!)),
    memberSet.has(decisionSourceKey("join_request", fx.joinRequestIds[0]!)),
    !agentMemberSet.has(decisionSourceKey("join_request", fx.joinRequestIds[0]!)),
    memberSet.has(decisionSourceKey("budget_alert", fx.budgetIncidentIds[0]!)),
    !agentMemberSet.has(decisionSourceKey("budget_alert", fx.budgetIncidentIds[0]!)),
    agentMemberSet.has(decisionSourceKey("failed_run", fx.ownUnkeyedRunIds[0]!)),
    agentMemberSet.has(decisionSourceKey("failed_run", fx.emptyStringIssueRunId)),
    agentMemberSet.has(decisionSourceKey("failed_run", fx.nullSnapshotOwnRunId)),
    !agentMemberSet.has(decisionSourceKey("failed_run", fx.otherUnkeyedRunIds[0]!)),
    memberSet.has(decisionSourceKey("failed_run", fx.otherUnkeyedRunIds[0]!)),
    memberSet.has(decisionSourceKey("review", fx.issueLevelLowTrustBlockedId)),
    !agentMemberSet.has(decisionSourceKey("review", fx.issueLevelLowTrustBlockedId)),
    lowTrustSet.has(decisionSourceKey("review", fx.lowTrustProjectIssueIds[0]!)),
    !lowTrustSet.has(decisionSourceKey("review", fx.openIssueIds[0]!)),
    lowTrustSet.has(decisionSourceKey("issue_thread_interaction", fx.interactionLowTrustIds[0]!)),
    !lowTrustSet.has(decisionSourceKey("issue_thread_interaction", fx.interactionOpenIds[0]!)),
    lowTrustSet.has(decisionSourceKey("recovery_action", fx.recoveryLowTrustIds[0]!)),
    !lowTrustSet.has(decisionSourceKey("recovery_action", fx.recoveryOpenIds[0]!)),
    lowTrustSet.has(decisionSourceKey("failed_run", fx.taskIdKeyedRunId)),
    lowTrustSet.has(decisionSourceKey("agent_error_alert", fx.lowTrustAgentId)),
    lowTrustSet.has(decisionSourceKey("agent_error_alert", fx.alertAgentIds[0]!)),
    !lowTrustSet.has(decisionSourceKey("agent_error_alert", fx.alertAgentIds[1]!)),
  ].every(Boolean)).toBe(true);
  expect([localSet.size, memberSet.size, viewerSet.size, agentMemberSet.size, agentViewerSet.size, lowTrustSet.size]).toEqual([
    2_830, 2_809, 2_732, 2_723, 2_646, 58,
  ]);

  const meteredDb = createDb(connectionUrl);
  const meter = meterDatabaseStatements(meteredDb, connectionUrl);
  const measureHttp = async <T>(work: () => Promise<T>) => {
    const before = meter.read();
    const t0 = performance.now();
    const result = await work();
    const ms = performance.now() - t0;
    const after = meter.read();
    return {
      result,
      ms,
      statements: after.statements - before.statements,
      waits: after.waits - before.waits,
      bytesReceived: after.bytesReceived - before.bytesReceived,
    };
  };

  try {
    for (const actor of [fx.actors.localBoard, fx.actors.memberBoard, fx.actors.agentForMember]) {
      await fetchQueues(actor as Record<string, unknown>, meteredDb);
    }
    const localHttp = await measureHttp(() => fetchQueues(fx.actors.localBoard as Record<string, unknown>, meteredDb));
    const memberHttp = await measureHttp(() => fetchQueues(fx.actors.memberBoard as Record<string, unknown>, meteredDb));
    const agentHttp = await measureHttp(() => fetchQueues(fx.actors.agentForMember as Record<string, unknown>, meteredDb));

    console.log(
      `[decision-queue-visibility-bench] items=${fx.queueItemCount} ` +
      `localBoard={stmts:${localHttp.statements},waits:${localHttp.waits},bytes:${localHttp.bytesReceived},ms:${localHttp.ms.toFixed(1)}} ` +
      `memberBoard={stmts:${memberHttp.statements},waits:${memberHttp.waits},bytes:${memberHttp.bytesReceived},ms:${memberHttp.ms.toFixed(1)}} ` +
      `agent={stmts:${agentHttp.statements},waits:${agentHttp.waits},bytes:${agentHttp.bytesReceived},ms:${agentHttp.ms.toFixed(1)}}`,
    );

    const sumItems = (rows: Array<{ itemCount: number }>) => rows.reduce((sum, q) => sum + q.itemCount, 0);
    expect(sumItems(memberHttp.result)).toBe(memberSet.size);
    expect(sumItems(agentHttp.result)).toBe(agentMemberSet.size);

    expect(localHttp.statements).toBeGreaterThanOrEqual(3);
    expect(localHttp.statements).toBeLessThanOrEqual(4);
    expect(localHttp.waits).toBeLessThanOrEqual(3);
    expect(localHttp.bytesReceived).toBeLessThan(1_000_000);
    expect(memberHttp.statements).toBeGreaterThanOrEqual(3);
    expect(memberHttp.statements).toBeLessThanOrEqual(6);
    expect(memberHttp.waits).toBeLessThanOrEqual(5);
    expect(memberHttp.bytesReceived).toBeLessThan(1_000_000);
    expect(agentHttp.statements).toBeGreaterThanOrEqual(4);
    expect(agentHttp.statements).toBeLessThanOrEqual(14);
    expect(agentHttp.waits).toBeLessThanOrEqual(11);
    expect(agentHttp.bytesReceived).toBeLessThan(1_800_000);

    const capturedBoard = await captureClientQueries(meteredDb, () =>
      resolveReadableDecisionSourceKeys(meteredDb, fx.actors.localBoard, companyId, fx.allSources),
    );
    const capturedAgent = await captureClientQueries(meteredDb, () =>
      resolveReadableDecisionSourceKeys(meteredDb, fx.actors.agentForMember, companyId, fx.allSources),
    );
    expect(capturedBoard.queries.length).toBe(1);
    expect(capturedAgent.queries.length).toBeLessThanOrEqual(9);

    const guarded = new Set([
      "issues", "approvals", "decisions", "issue_thread_interactions", "issue_recovery_actions",
      "heartbeat_runs", "agents", "join_requests", "budget_incidents",
    ]);
    for (const q of [...capturedBoard.queries, ...capturedAgent.queries]) {
      const defaultTree = await explainGenericPlanTree(meteredDb, q);
      expect(flattenPlan(defaultTree).filter((n) => n.type === "Seq Scan" && n.relation === "issues")).toEqual([]);
      const eligibilityTree = await explainGenericPlanTree(meteredDb, q, { disableSeqScan: true });
      expect(flattenPlan(eligibilityTree).filter((n) => n.type === "Seq Scan" && n.relation && guarded.has(n.relation))).toEqual([]);
    }
  } finally {
    meter.uninstall();
    await meteredDb.$client.end({ timeout: 1 });
  }
}
