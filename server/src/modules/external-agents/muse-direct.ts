import { randomUUID } from "node:crypto";
import {
  agents, approvals, authUsers, companyMemberships, heartbeatRuns, issueApprovals, issues, museIdleReceipts, projects,
  type Db,
} from "@paperclipai/db";
import type { AgentConnectionSubject, MuseCommand, MuseQuery } from "@paperclipai/shared";
import { and, asc, eq, gt, ilike, inArray, isNull, or, sql } from "drizzle-orm";
import { isCanonicalUuid } from "../../database-id-filter.js";
import { conflict, forbidden, HttpError, notFound, unprocessable } from "../../errors.js";
import type { ActivityPublication } from "../../services/activity-log.js";
import { filterReadableAgentsForPrivacy } from "../../services/agent-privacy.js";
import { authorizationService, type AuthorizationActor, type AuthorizationResource } from "../../services/authorization.js";
import {
  getDefaultCloudTrialInferenceController, isCloudTrialWorkGateExemptOriginKind,
} from "../../services/cloud-trial-inference.js";
import {
  readDurableIssueWakeReceipt, recordDurableIssueWakeRefusal, type DurableIssueWake,
} from "../../services/durable-issue-wakeup.js";
import { shouldWakeAssigneeForIssueComment } from "../../services/issue-comment-wakeup.js";
import { normalizeIssueExecutionPolicy, parseIssueExecutionState } from "../../services/issue-execution-policy.js";
import { resolveNewTaskParent } from "../../services/issue-hierarchy.js";
import { issueReferenceService } from "../../services/issue-references.js";
import { issueService, type IssuePostCommitAction } from "../../services/issues.js";
import { assertLowTrustTaskCreationAllowed, assertLowTrustTaskUpdateAllowed } from "../../services/low-trust-privacy.js";
import type { WakeupOptions } from "../../services/heartbeat/run-preparation.js";
import { agentTaskWorkspaceHoldRefusesStart } from "../../services/remote-workspace-writer-hold.js";
import { isPersonalDashboardConversation } from "../../services/responsibility-privacy.js";
import { resolveCoreTrustPreset } from "../../services/trust-preset-resolver.js";
import type { ExternalAdmissionTransaction } from "./admission.js";
import { assertMuseBudget, musePauseRecovery } from "./muse-direct-access.js";

type Issue = typeof issues.$inferSelect;
type DirectoryQuery = Extract<MuseQuery, { query: "agent.list" | "person.list" | "project.list" }>;
type TaskChange = Extract<MuseCommand, { command: "task.create" | "task.update" }>;
type Target = Pick<Issue, "id" | "assigneeAgentId" | "status" | "statusVersion">;

export function actorsFor(subject: AgentConnectionSubject): [AuthorizationActor, AuthorizationActor] {
  return [
    { type: "agent", agentId: subject.agentId, companyId: subject.companyId, authorizingUserId: subject.authorizingUserId },
    { type: "board", source: "session", userId: subject.authorizingUserId, ignoreInstanceAdmin: true },
  ];
}

const agentProjection = {
  id: agents.id, companyId: agents.companyId, name: agents.name, role: agents.role, title: agents.title, status: agents.status,
  visibility: agents.visibility, privacyOwnerUserId: agents.privacyOwnerUserId, ownerTeamId: agents.ownerTeamId,
};

async function readableAgents(db: Db | ExternalAdmissionTransaction, subject: AgentConnectionSubject, rows: Array<{
  id: string; companyId: string; name: string; role: string; title: string | null; status: string;
  visibility: string; privacyOwnerUserId: string | null; ownerTeamId: string | null;
}>) {
  const actors = actorsFor(subject);
  const resources = rows.map(({ id, companyId }) => ({ type: "agent" as const, companyId, agentId: id }));
  const [permissions, agentVisible, userVisible] = await Promise.all([
    authorizationService(db).decideReadsForActors(actors, resources),
    filterReadableAgentsForPrivacy(db, subject.companyId, actors[0], rows),
    filterReadableAgentsForPrivacy(db, subject.companyId, actors[1], rows),
  ]);
  const agentIds = new Set(agentVisible.map(row => row.id));
  const userIds = new Set(userVisible.map(row => row.id));
  return rows.filter((row, i) => permissions.every(actor => actor[i]?.allowed) &&
    agentIds.has(row.id) && userIds.has(row.id));
}

export async function readMuseDirectory(db: Db, subject: AgentConnectionSubject, query: DirectoryQuery) {
  const limit = query.limit ?? 20;
  const { after, queryText } = query;
  const pattern = queryText ? `%${queryText.replace(/[\\%_]/g, "\\$&")}%` : undefined;
  function page<T>(rows: T[], key: (row: T) => string) {
    return { selected: rows.slice(0, limit), next: rows.length > limit ? key(rows[limit - 1]!) : null };
  }

  if (query.query === "person.list") {
    // The company directory includes only active memberships. Return display names
    // and assignment identifiers, without exposing email or membership roles.
    const rows = await db.select({ userId: companyMemberships.principalId, name: authUsers.name })
      .from(companyMemberships)
      .leftJoin(authUsers, eq(companyMemberships.principalId, authUsers.id))
      .where(and(eq(companyMemberships.companyId, subject.companyId), eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.status, "active"), after ? gt(companyMemberships.principalId, after) : undefined,
        pattern ? ilike(authUsers.name, pattern) : undefined))
      .orderBy(asc(companyMemberships.principalId)).limit(limit + 1);
    const { selected, next } = page(rows, row => row.userId);
    return { people: selected, nextCursor: next };
  }

  if (after && !isCanonicalUuid(after)) throw unprocessable("Use the directory cursor from the preceding page.");
  const batchSize = 51;
  let cursor = after;
  if (query.query === "agent.list") {
    const visible: Array<{ id: string; name: string; role: string; title: string | null; status: string }> = [];
    while (visible.length <= limit) {
      const rows = await db.select(agentProjection).from(agents).where(and(
        eq(agents.companyId, subject.companyId), cursor ? gt(agents.id, cursor) : undefined,
        pattern ? ilike(agents.name, pattern) : undefined,
      )).orderBy(asc(agents.id)).limit(batchSize);
      for (const { id, name, role, title, status } of await readableAgents(db, subject, rows)) {
        visible.push({ id, name, role, title, status });
      }
      if (rows.length < batchSize) break;
      cursor = rows.at(-1)!.id;
    }
    const { selected, next } = page(visible, row => row.id);
    return { agents: selected, nextCursor: next };
  }

  const authorization = authorizationService(db);
  const actors = actorsFor(subject);
  const visible: Array<{ id: string; name: string; status: string }> = [];
  while (visible.length <= limit) {
    const rows = await db.select({ id: projects.id, name: projects.name, status: projects.status }).from(projects)
      .where(and(eq(projects.companyId, subject.companyId), isNull(projects.archivedAt),
        cursor ? gt(projects.id, cursor) : undefined, pattern ? ilike(projects.name, pattern) : undefined))
      .orderBy(asc(projects.id)).limit(batchSize);
    const resources = rows.map(({ id }) => ({ type: "project" as const, companyId: subject.companyId, projectId: id }));
    const decisions = await authorization.decideReadsForActors(actors, resources);
    visible.push(...rows.filter((_, i) => decisions.every(actor => actor[i]?.allowed)));
    if (rows.length < batchSize) break;
    cursor = rows.at(-1)!.id;
  }
  const { selected, next } = page(visible, row => row.id);
  return { projects: selected, nextCursor: next };
}

export function isOrdinaryMuseTask(issue: Pick<Issue, "scope" | "originKind" | "conversationAgentId" | "conversationUserId">) {
  return issue.scope !== "chat" && !issue.conversationAgentId && !issue.conversationUserId &&
    !isPersonalDashboardConversation(issue.originKind);
}

export function issueResource(issue: Issue): Extract<AuthorizationResource, { type: "issue" }> {
  return {
    type: "issue", companyId: issue.companyId, issueId: issue.id, projectId: issue.projectId, parentIssueId: issue.parentId,
    status: issue.status, assigneeAgentId: issue.assigneeAgentId, assigneeUserId: issue.assigneeUserId,
    originKind: issue.originKind, originId: issue.originId,
  };
}

async function assertDirectTaskEdit(tx: ExternalAdmissionTransaction, issue: Issue) {
  // Independent commands carry no checkout authority, even when the
  // assigned worker's run is between execution attempts.
  if (issue.status === "in_progress" && issue.assigneeAgentId) {
    throw conflict("This task is checked out. Wait or manage it in Paperclip.", { code: "MUSE_ACTIVE_EXECUTION" });
  }
  const [pendingApproval] = await tx.select({ id: approvals.id }).from(issueApprovals)
    .innerJoin(approvals, and(eq(approvals.id, issueApprovals.approvalId), eq(approvals.companyId, issueApprovals.companyId)))
    .where(and(eq(issueApprovals.companyId, issue.companyId), eq(issueApprovals.issueId, issue.id),
      inArray(approvals.status, ["pending", "revision_requested"]))).limit(1);
  if (pendingApproval || issue.status === "in_review" || parseIssueExecutionState(issue.executionState)?.status === "pending") {
    throw forbidden("Review decisions must be made in Paperclip", { code: "MUSE_REVIEW_REQUIRED" });
  }
  const [active] = await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, issue.companyId), sql`${heartbeatRuns.status} in ('queued', 'running', 'scheduled_retry')`,
    or(issue.checkoutRunId ? eq(heartbeatRuns.id, issue.checkoutRunId) : undefined,
      issue.executionRunId ? eq(heartbeatRuns.id, issue.executionRunId) : undefined,
      eq(heartbeatRuns.issueId, issue.id), eq(heartbeatRuns.nativeIssueId, issue.id),
      sql`coalesce(${heartbeatRuns.contextSnapshot}->>'issueId', ${heartbeatRuns.contextSnapshot}->>'taskId') = ${issue.id}`),
  )).limit(1);
  if (active) throw conflict("This task has active execution. Wait or manage it in Paperclip.", { code: "MUSE_ACTIVE_EXECUTION" });
}

export type MuseDirectWake = {
  receiptId: string;
  requestedAt: string;
  requestId: string;
  mutation: "create" | "update" | "comment";
  issue: Target;
  commentId?: string;
};

function directWake(requestId: string, mutation: MuseDirectWake["mutation"], target: Target, commentId?: string): MuseDirectWake {
  const { id, assigneeAgentId, status, statusVersion } = target;
  return {
    receiptId: randomUUID(), requestedAt: new Date().toISOString(), requestId, mutation,
    issue: { id, assigneeAgentId, status, statusVersion },
    ...(commentId ? { commentId } : {}),
  };
}

export function museDirectCommentWake(
  subject: AgentConnectionSubject, issue: Target, requestId: string, commentId: string,
): MuseDirectWake | null {
  if (!issue.assigneeAgentId || issue.status === "backlog" || !shouldWakeAssigneeForIssueComment({
    selfComment: issue.assigneeAgentId === subject.agentId, resumeRequested: false, issueAtCommentStart: {},
    currentStatus: issue.status, reopened: false,
  })) return null;
  return directWake(requestId, "comment", issue, commentId);
}

type DirectWakeHeartbeat = () => Promise<{ wakeup: (agentId: string, options: WakeupOptions) => Promise<unknown> }>;

// Only an effect denial after current credential and task-read checks can be
// reported with the saved change. A revoked binding must still fail closed.
export class MuseWakePermissionDenied extends HttpError {
  constructor() { super(403, "Muse no longer has permission to schedule this change."); }
}

async function queueMuseDirectTaskWake(
  db: Db, heartbeat: DirectWakeHeartbeat,
  subject: AgentConnectionSubject, wake: MuseDirectWake,
  authorize: (tx: ExternalAdmissionTransaction) => Promise<void>,
) {
  const { issue, requestId, mutation, commentId } = wake;
  if (!issue.assigneeAgentId) throw conflict("The saved Muse wake has no task assignee.");
  const durableWake: DurableIssueWake = {
    id: wake.receiptId, requestedAt: new Date(wake.requestedAt),
    companyId: subject.companyId, agentId: issue.assigneeAgentId, requestedByAgentId: subject.agentId,
    issueId: issue.id, commentId: commentId ?? null,
    idempotencyKey: `muse-direct:${subject.bindingId}:${subject.generation}:${requestId}`,
  };
  const existing = await readDurableIssueWakeReceipt(db, durableWake);
  if (existing) return existing;

  // The scheduler checks task state under lock. Avoid applying pre-admission
  // workspace or trial gates to a stale assignment.
  const [current] = await db.select({
    id: issues.id, title: issues.title, identifier: issues.identifier, originKind: issues.originKind,
  }).from(issues).where(and(
    eq(issues.companyId, subject.companyId), eq(issues.id, issue.id), eq(issues.status, issue.status),
    eq(issues.statusVersion, issue.statusVersion), eq(issues.assigneeAgentId, issue.assigneeAgentId),
    isNull(issues.hiddenAt), isNull(issues.harnessKind),
  ));
  if (!current) return recordDurableIssueWakeRefusal(db, durableWake, "issue_state_guard_mismatch");
  if (await agentTaskWorkspaceHoldRefusesStart(db, {
    companyId: subject.companyId, issueId: issue.id, agentId: issue.assigneeAgentId,
  })) {
    return recordDurableIssueWakeRefusal(db, durableWake, "issue_workspace_held");
  }
  if (mutation === "create" && !isCloudTrialWorkGateExemptOriginKind(current.originKind)) {
    const gate = await getDefaultCloudTrialInferenceController().holdIssueForWorkGate(db, subject.companyId, {
      id: issue.id, title: current.title, identifier: current.identifier, assigneeAgentId: issue.assigneeAgentId,
    });
    if (gate.held) {
      return recordDurableIssueWakeRefusal(db, durableWake, "issue_cloud_trial_held");
    }
  }
  const comment = commentId ? { commentId, wakeCommentId: commentId } : {};
  try {
    await (await heartbeat()).wakeup(issue.assigneeAgentId, {
      source: commentId ? "automation" : "assignment", triggerDetail: "system",
      reason: commentId ? "issue_commented" : "issue_assigned",
      requestedByActorType: "agent", requestedByActorId: subject.agentId, requestedByActorCompanyId: subject.companyId,
      idempotencyKey: durableWake.idempotencyKey,
      payload: { issueId: issue.id, mutation, ...comment },
      contextSnapshot: { issueId: issue.id, source: `issue.muse.${mutation}`, ...comment },
      issueStateGuard: { statuses: [issue.status], assigneeAgentId: issue.assigneeAgentId, statusVersion: issue.statusVersion },
      durableIssueWake: { ...durableWake, authorize },
    });
  } catch (error) {
    // Admission can commit before a transport or post-commit error. Only the
    // exact receipt can establish its outcome, including a competing retry.
    const receipt = await readDurableIssueWakeReceipt(db, durableWake);
    if (receipt) return receipt;
    if (error instanceof MuseWakePermissionDenied) {
      return recordDurableIssueWakeRefusal(db, durableWake, "issue_wake_permission_denied");
    }
    throw error;
  }
  const receipt = await readDurableIssueWakeReceipt(db, durableWake);
  if (receipt) return receipt;
  throw new HttpError(503, "Task change saved. Wake admission is unresolved. Retry the same request ID.", {
    code: "MUSE_TASK_WAKE_UNRESOLVED", retryable: true,
  });
}

export async function resolveMuseDirectTaskOutcome(
  db: Db, heartbeat: DirectWakeHeartbeat, subject: AgentConnectionSubject, digest: string,
  result: { outcome: Record<string, unknown>; wake: MuseDirectWake | null },
  authorize: (tx: ExternalAdmissionTransaction, wake: MuseDirectWake) => Promise<void>,
) {
  const { wake } = result;
  if (!wake) return result.outcome;
  // After either side of a crash the pending receipt resumes the same wake ID.
  const receipt = await queueMuseDirectTaskWake(db, heartbeat, subject, wake, tx => authorize(tx, wake));
  const outcome = ["skipped", "cancelled", "failed", "timed_out"].includes(receipt.status)
    ? { ...result.outcome, wakeAdmission: {
      status: "failed", admissionStatus: receipt.status, reason: receipt.reason, runId: receipt.runId,
      ...(receipt.status === "skipped" && receipt.reason === "issue_tree_hold_active" ? { recovery: musePauseRecovery } : {}),
    } }
    : result.outcome;
  const receiptScope = and(
    eq(museIdleReceipts.companyId, subject.companyId), eq(museIdleReceipts.bindingId, subject.bindingId),
    eq(museIdleReceipts.bindingGeneration, subject.generation), eq(museIdleReceipts.requestId, wake.requestId),
    eq(museIdleReceipts.digest, digest),
  );
  const [saved] = await db.update(museIdleReceipts).set({ outcome }).where(and(receiptScope,
    sql`${museIdleReceipts.outcome} #>> '{_pendingWake,wake,receiptId}' = ${wake.receiptId}`,
  )).returning({ outcome: museIdleReceipts.outcome });
  if (saved) return saved.outcome;

  // A concurrent retry may have seen a different scheduler status before it
  // finalized the response. Always return the first committed interpretation.
  const [winner] = await db.select({ outcome: museIdleReceipts.outcome }).from(museIdleReceipts).where(and(receiptScope,
    sql`not (${museIdleReceipts.outcome} ? '_pendingWake')`,
  ));
  if (!winner) throw conflict("The saved Muse command outcome changed. Reconcile it in Paperclip.");
  return winner.outcome;
}

export async function applyMuseDirectTaskChange(
  tx: ExternalAdmissionTransaction,
  subject: AgentConnectionSubject,
  command: TaskChange,
  options: {
    assertIssue: (id: string) => Promise<Issue>;
    assignToSelf: boolean;
    publications: ActivityPublication[];
    postCommitActions: IssuePostCommitAction[];
  },
) {
  const { companyId } = subject;
  const actors = actorsFor(subject);
  const authorization = authorizationService(tx);
  const db = tx as unknown as Db;
  const svc = issueService(db);
  async function assertAccess(action: "issue:mutate" | "project:read" | "tasks:assign", resource: AuthorizationResource) {
    for (const actor of actors) {
      const scope = resource.type === "issue" ? {
        issueId: resource.issueId, projectId: resource.projectId, parentIssueId: resource.parentIssueId,
        assigneeAgentId: resource.assigneeAgentId, assigneeUserId: resource.assigneeUserId,
      } : undefined;
      const decision = await authorization.decide({ actor, action, resource, scope });
      if (!decision.allowed) {
        if (action === "project:read") throw notFound("Project is unavailable to the current Muse agent and authorizer.");
        throw forbidden(decision.explanation);
      }
    }
  }
  async function assertAssigneeVisible(id: string) {
    const rows = await tx.select(agentProjection).from(agents).where(and(eq(agents.companyId, companyId), eq(agents.id, id)));
    if (!(await readableAgents(tx, subject, rows)).length) throw notFound("Assignee is unavailable to the current Muse agent and authorizer.");
  }
  async function ordinaryTask(id: string) {
    const issue = await options.assertIssue(id);
    if (!isOrdinaryMuseTask(issue)) throw notFound("Task is unavailable to the current Muse agent and authorizer.");
    return issue;
  }
  async function assertNoDelegationCycle(parentId: string | null, assigneeAgentId: string | null) {
    if (!parentId || !assigneeAgentId || assigneeAgentId === subject.agentId) return;
    // An ancestor in the chain may be hidden from the authorizer.
    if (await svc.findOpenAncestorCreatedByAgent(parentId, assigneeAgentId, companyId)) {
      throw conflict("This would delegate work back to an agent that delegated it. Leave it unassigned or choose another assignee.",
        { code: "delegation_cycle" });
    }
  }

  let issue: Pick<Issue, keyof Target | "identifier" | "assigneeUserId" | "priority">;
  let shouldWake: boolean;
  if (command.command === "task.create") {
    const parent = command.parentId ? await ordinaryTask(command.parentId) : null;
    if (parent) await assertAccess("issue:mutate", issueResource(parent));
    // The admission transaction holds the tree lock. Authorize both the user's
    // requested task and the parent the normal agent depth policy will write.
    const { effectiveParentId } = await resolveNewTaskParent(tx, companyId, parent?.id);
    const adjustedParent = effectiveParentId && effectiveParentId !== parent?.id
      ? await ordinaryTask(effectiveParentId) : null;
    if (adjustedParent) await assertAccess("issue:mutate", issueResource(adjustedParent));
    const projectId = command.projectId ?? parent?.projectId ?? null;
    if (projectId) await assertAccess("project:read", { type: "project", companyId, projectId });
    const assigneeAgentId = options.assignToSelf ? subject.agentId : command.assigneeAgentId ?? null;
    const assigneeUserId = options.assignToSelf ? null : command.assigneeUserId ?? null;
    if (assigneeAgentId && !options.assignToSelf) await assertAssigneeVisible(assigneeAgentId);
    const parentIds = new Set([parent?.id ?? null, effectiveParentId]);
    for (const parentIssueId of parentIds) {
      await assertAccess("tasks:assign", { type: "issue", companyId, projectId, parentIssueId,
        assigneeAgentId, assigneeUserId });
    }
    await assertNoDelegationCycle(parent?.id ?? null, assigneeAgentId);

    const projectIds = [...new Set([projectId, parent?.projectId, adjustedParent?.projectId]
      .filter((id): id is string => !!id))];
    const [[agent], policies] = await Promise.all([
      tx.select({ companyId: agents.companyId, permissions: agents.permissions })
        .from(agents).where(and(eq(agents.id, subject.agentId), eq(agents.companyId, companyId))),
      projectIds.length ? tx.select({ id: projects.id, companyId: projects.companyId, executionWorkspacePolicy: projects.executionWorkspacePolicy })
        .from(projects).where(and(inArray(projects.id, projectIds), eq(projects.companyId, companyId))) : Promise.resolve([]),
    ]);
    if (policies.length !== projectIds.length) throw notFound("Project is unavailable to the current Muse agent and authorizer.");
    // A child can have a different project from its root. Never let an
    // explicit destination or depth adjustment shed a restricted project.
    for (const source of policies) {
      if (source.id === projectId) continue;
      const policy = resolveCoreTrustPreset({ companyId, project: source });
      if (policy.kind !== "standard") throw forbidden("Cannot place a Muse task outside its restricted parent project.");
    }
    const project = policies.find(p => p.id === projectId);
    let trust = resolveCoreTrustPreset({ companyId, agent, project, issue: parent });
    if (trust.kind === "denied") throw forbidden(trust.detail);
    if (adjustedParent) {
      // Intersect low-trust boundaries. Moving up the tree cannot discard a
      // restriction inherited from the requested child.
      const placedTrust = resolveCoreTrustPreset({ companyId, agent, project, issue: adjustedParent,
        teamBoundary: trust.boundary });
      if (placedTrust.kind === "denied") throw forbidden(placedTrust.detail);
      if (placedTrust.kind === "low_trust_review") trust = placedTrust;
    }
    const executionPolicy = trust.kind === "low_trust_review"
      ? { ...normalizeIssueExecutionPolicy({ authorizationPolicy: { trustPreset: trust.preset, trustBoundary: trust.boundary } }) }
      : undefined;
    const privacyInput = { assigneeAgentId, projectId, executionPolicy };
    const privacy = await assertLowTrustTaskCreationAllowed(tx, companyId, {
      ...privacyInput, parentId: effectiveParentId,
    }, actors[0]);
    if (parent && parent.id !== effectiveParentId) {
      await assertLowTrustTaskCreationAllowed(tx, companyId, { ...privacyInput, parentId: parent.id }, actors[0]);
    }
    await assertMuseBudget(tx, subject, projectId);
    const created = await svc.create(companyId, {
      title: command.title, description: command.description, parentId: parent?.id, projectId,
      expectedParentId: effectiveParentId, status: command.status ?? "todo", priority: command.priority,
      assigneeAgentId, assigneeUserId, createdByAgentId: subject.agentId, responsibleUserId: subject.authorizingUserId,
      actorResponsibleUserId: subject.authorizingUserId,
      ...(privacy ?? (trust.kind === "low_trust_review" ? { visibility: "private" as const } : {})),
      ...(executionPolicy ? { executionPolicy } : {}),
    }, tx);
    // Private tasks may default to a personal project during creation. Check
    // the actual project while the task and its receipt can still roll back.
    if (created.projectId !== projectId) await assertMuseBudget(tx, subject, created.projectId);
    issue = created;
    shouldWake = !options.assignToSelf && issue.status === "todo";
  } else {
    const existing = await ordinaryTask(command.issueId);
    await assertAccess("issue:mutate", issueResource(existing));
    await assertDirectTaskEdit(tx, existing);
    const changesAssignee = command.assigneeAgentId !== undefined || command.assigneeUserId !== undefined;
    const assigneeAgentId = changesAssignee ? command.assigneeAgentId ?? null : existing.assigneeAgentId;
    const assigneeUserId = changesAssignee ? command.assigneeUserId ?? null : existing.assigneeUserId;
    const assigneeChanged = assigneeAgentId !== existing.assigneeAgentId || assigneeUserId !== existing.assigneeUserId;
    const statusChanged = command.status !== undefined && command.status !== existing.status;
    if (statusChanged && existing.status !== "todo" && existing.status !== "backlog") {
      throw conflict("Only Backlog and Todo tasks can change status through Muse. Use Paperclip for the current status.");
    }
    await assertLowTrustTaskUpdateAllowed(tx, companyId, existing, { assigneeAgentId: command.assigneeAgentId }, actors[0]);
    if (assigneeChanged) {
      if (assigneeAgentId) await assertAssigneeVisible(assigneeAgentId);
      await assertAccess("tasks:assign", { ...issueResource(existing), assigneeAgentId, assigneeUserId });
      if (assigneeAgentId && assigneeAgentId !== existing.assigneeAgentId) {
        await svc.assertReassignmentStorageCompatible({
          companyId, target: existing, previousProjectId: existing.projectId,
          explicitWorkspaceFieldsChanged: false, assigneeWillChange: true, assigneeAgentId,
        });
      }
    }
    if (assigneeChanged || (statusChanged && command.status === "todo")) {
      await assertNoDelegationCycle(existing.parentId, assigneeAgentId);
    }
    const { title, description, priority } = command;
    await assertMuseBudget(tx, subject, existing.projectId);
    const updated = await svc.update(existing.id, {
      ...(title === undefined ? {} : { title }),
      ...(description === undefined ? {} : { description }),
      ...(priority === undefined ? {} : { priority }),
      ...(statusChanged ? { status: command.status } : {}),
      ...(assigneeChanged ? { assigneeAgentId, assigneeUserId } : {}),
      actorAgentId: subject.agentId, companyGuard: companyId, workspaceSelectionActor: actors[0],
      expectedExecutionLock: { executionRunId: existing.executionRunId, checkoutRunId: existing.checkoutRunId },
    }, tx, options.publications, options.postCommitActions);
    if (!updated) throw notFound("Task is unavailable to the current Muse agent and authorizer.");
    issue = updated;
    shouldWake = (statusChanged && issue.status === "todo") ||
      (assigneeChanged && !["backlog", "done", "cancelled"].includes(issue.status));
  }

  if (command.command === "task.create" || command.title !== undefined || command.description !== undefined) {
    await issueReferenceService(db).syncIssue(issue.id, tx);
  }
  const mutation = command.command === "task.create" ? "create" : "update";
  const { id: issueId, identifier, assigneeAgentId, assigneeUserId, priority, status: taskStatus } = issue;
  return {
    outcome: { status: mutation === "create" ? "created" : "updated", issueId, identifier, taskStatus,
      assigneeAgentId, assigneeUserId, priority },
    wake: shouldWake && assigneeAgentId ? directWake(command.requestId, mutation, issue) : null,
  };
}
