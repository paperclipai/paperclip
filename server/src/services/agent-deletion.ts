import { notifyStatusCardIssueChange } from "./status-card-notifications.js";
import { notifyAttentionRetentionWork } from "./retention-work-notifications.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import { notifyExternalConversationSettlement } from "./external-conversation-settlement-notifications.js";
import { notifyUnsafeWorkspaceExportRecovery } from "./unsafe-workspace-export-notifications.js";
import { notifyCancelledWorkspacePreservation } from "./cancelled-workspace-preservation-notifications.js";
import { notifyInstructionCollection } from "./instruction-collection-notifications.js";
import { notifyDirectoryCleanup } from "./directory-cleanup-notifications.js";
import { notifyInstructionCommit } from "./instruction-commit-notifications.js";
import { notifyScheduledRetryCancellation } from "./scheduled-retry-cancellation-notifications.js";
import { and, eq, or, sql } from "drizzle-orm";
import { agents, agentApiKeys, agentRuntimeState, agentTaskSessions, agentWakeupRequests, activityLog,
  approvals, approvalComments, assets, browserUseRuns, browserUseSessions, budgetIncidents, budgetPolicies,
  budgetReservations, caseHandoffs, chatEndpoints, chatVoiceSessions, companySkillTestRuns, costEvents,
  decisionArchiveNotificationOutbox, decisionBundles, decisionQueueItems, decisionQueues, decisionRetention,
  decisions, decisionTriage, decisionTriageEvents, financeEvents, goals, heartbeatRunEvents, heartbeatRuns,
  issueExecutionDecisions, issues, issueComments, issueThreadInteractions, issueWatchdogs, joinRequests,
  nativeRunFinalizations, nativeRunResults, principalPermissionGrants, projects, routines, statusDecisionEffects, statusDecisions, workAssessments, type Db } from "@paperclipai/db";
import { conflict } from "../errors.js";
import { issueThreadInteractionService } from "./issue-thread-interactions.js";
import { deleteAgentAdmissionHistory } from "../modules/execution-admission/index.js";

export async function deleteAgentDependencies(tx: Db, companyId: string, id: string) {
  // Lifecycle callers use READ COMMITTED. Fence admissions before inspecting
  // holds, so the next statement sees any admission that committed while waiting.
  await tx.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, companyId), eq(agents.id, id))).for("update");
  const [decisionHold] = await tx.select({ id: budgetReservations.id }).from(budgetReservations).where(and(
    eq(budgetReservations.companyId, companyId), eq(budgetReservations.agentId, id),
    eq(budgetReservations.state, "held"), sql`${budgetReservations.decisionInvocationId} is not null`,
  )).limit(1);
  if (decisionHold) throw conflict("Wait for active decisions or resolve their unknown charges in Costs before deleting this agent", {
    code: "agent_decision_accounting_pending",
  });
  const [classifierHold] = await tx.select({ id: budgetReservations.id }).from(budgetReservations).where(and(
    eq(budgetReservations.companyId, companyId), eq(budgetReservations.agentId, id),
    eq(budgetReservations.state, "held"), sql`${budgetReservations.promptInjectionInvocationId} is not null`,
  )).limit(1);
  if (classifierHold) throw conflict("Wait for active prompt injection checks or resolve their unknown charges in Costs before deleting this agent", {
    code: "agent_prompt_injection_accounting_pending",
  });
  const [fastResponseHold] = await tx.select({ id: budgetReservations.id }).from(budgetReservations).where(and(
    eq(budgetReservations.companyId, companyId), eq(budgetReservations.agentId, id),
    eq(budgetReservations.state, "held"), sql`${budgetReservations.fastResponseRequestId} is not null`,
  )).limit(1);
  if (fastResponseHold) throw conflict("Wait for active fast responses or resolve their unknown charges in Costs before deleting this agent", {
    code: "agent_fast_response_accounting_pending",
  });
  const agentRuns = sql`select ${heartbeatRuns.id} from ${heartbeatRuns} where ${heartbeatRuns.agentId} = ${id}`;
  const [retainedCost] = await tx.select({ id: costEvents.id }).from(costEvents).where(and(
    eq(costEvents.companyId, companyId), or(eq(costEvents.agentId, id), sql`${costEvents.heartbeatRunId} in (${agentRuns})`),
  )).limit(1);
  const [retainedFinance] = await tx.select({ id: financeEvents.id }).from(financeEvents).where(and(
    eq(financeEvents.companyId, companyId), or(eq(financeEvents.agentId, id), sql`${financeEvents.heartbeatRunId} in (${agentRuns})`),
  )).limit(1);
  if (retainedCost || retainedFinance) throw conflict("Cost history requires this agent record. Keep the agent terminated instead of permanently deleting it", {
    code: "agent_cost_history_retained",
  });
  const [assignedEndpoint] = await tx.select({ id: chatEndpoints.id }).from(chatEndpoints).where(and(
    eq(chatEndpoints.companyId, companyId),
    eq(chatEndpoints.assignedAgentId, id),
  )).limit(1);
  if (assignedEndpoint) throw conflict("Reassign or remove chat endpoints assigned to this agent before permanently deleting it", {
    code: "agent_chat_endpoints_assigned",
  });
  await notifyAttentionRetentionWork(tx, { companyId });
  await notifyExternalConversationSettlement(tx, { companyId });
  await issueThreadInteractionService(tx).cancelPendingForDeletedAddressee(companyId, id);
  await notifyDeliveryWork(tx, DELIVERY_QUEUES.issueMonitors);
  await notifyDeliveryWork(tx, DELIVERY_QUEUES.agentTimers);
  await notifyStatusCardIssueChange(tx, companyId);
  await tx.update(agents).set({ reportsTo: null }).where(eq(agents.reportsTo, id));
  await tx
    .update(issues)
    .set({
      assigneeAgentId: null,
      conversationAgentId: null,
      conversationUserId: null,
      conversationState: null,
    })
    .where(eq(issues.conversationAgentId, id));
  await tx
    .update(issues)
    .set({ assigneeAgentId: null, createdByAgentId: null })
    .where(or(eq(issues.assigneeAgentId, id), eq(issues.createdByAgentId, id)));
  await tx.update(routines).set({ assigneeAgentId: null }).where(and(eq(routines.companyId, companyId), eq(routines.assigneeAgentId, id)));
  await tx.update(goals).set({ ownerAgentId: null }).where(and(eq(goals.companyId, companyId), eq(goals.ownerAgentId, id)));
  await tx.update(projects).set({ leadAgentId: null }).where(and(eq(projects.companyId, companyId), eq(projects.leadAgentId, id)));
  await tx.update(approvals).set({ requestedByAgentId: null }).where(and(eq(approvals.companyId, companyId), eq(approvals.requestedByAgentId, id)));
  await tx.update(approvalComments).set({ authorAgentId: null }).where(and(eq(approvalComments.companyId, companyId), eq(approvalComments.authorAgentId, id)));
  await tx.update(assets).set({ createdByAgentId: null }).where(and(eq(assets.companyId, companyId), eq(assets.createdByAgentId, id)));
  await tx.update(joinRequests).set({ createdAgentId: null }).where(eq(joinRequests.createdAgentId, id));
  await tx.update(issueThreadInteractions).set({ createdByAgentId: null }).where(and(eq(issueThreadInteractions.companyId, companyId), eq(issueThreadInteractions.createdByAgentId, id)));
  await tx.update(issueThreadInteractions).set({ resolvedByAgentId: null }).where(and(eq(issueThreadInteractions.companyId, companyId), eq(issueThreadInteractions.resolvedByAgentId, id)));
  await tx.update(decisionQueues)
    .set({ createdByType: "system", createdByAgentId: null, createdByRunId: null, createdByAgentApiKeyId: null })
    .where(and(eq(decisionQueues.companyId, companyId), or(eq(decisionQueues.createdByAgentId, id), sql`${decisionQueues.createdByRunId} in (${agentRuns})`)));
  await tx.delete(issueWatchdogs).where(and(eq(issueWatchdogs.companyId, companyId), eq(issueWatchdogs.watchdogAgentId, id)));
  await tx.delete(companySkillTestRuns).where(and(eq(companySkillTestRuns.companyId, companyId), eq(companySkillTestRuns.agentId, id)));
  await tx.delete(chatVoiceSessions).where(and(eq(chatVoiceSessions.companyId, companyId), eq(chatVoiceSessions.assignedAgentId, id)));
  const agentBrowserSessions = sql`select ${browserUseSessions.id} from ${browserUseSessions} where ${browserUseSessions.companyId} = ${companyId} and ${browserUseSessions.agentId} = ${id}`;
  await tx.delete(browserUseRuns).where(and(eq(browserUseRuns.companyId, companyId), or(sql`${browserUseRuns.heartbeatRunId} in (${agentRuns})`, sql`${browserUseRuns.sessionId} in (${agentBrowserSessions})`)));
  await tx.delete(browserUseSessions).where(and(eq(browserUseSessions.companyId, companyId), eq(browserUseSessions.agentId, id)));
  await tx.delete(decisionArchiveNotificationOutbox).where(and(eq(decisionArchiveNotificationOutbox.companyId, companyId), eq(decisionArchiveNotificationOutbox.originAgentId, id)));
  await tx.delete(decisionQueueItems).where(and(eq(decisionQueueItems.companyId, companyId), or(eq(decisionQueueItems.addedByAgentId, id), sql`${decisionQueueItems.addedByRunId} in (${agentRuns})`)));
  await tx.delete(decisionTriageEvents).where(and(eq(decisionTriageEvents.companyId, companyId), or(eq(decisionTriageEvents.actorAgentId, id), sql`${decisionTriageEvents.actorRunId} in (${agentRuns})`)));
  await tx.delete(decisionTriage).where(and(eq(decisionTriage.companyId, companyId), or(eq(decisionTriage.setByAgentId, id), sql`${decisionTriage.setByRunId} in (${agentRuns})`)));
  await tx.delete(decisionRetention).where(and(eq(decisionRetention.companyId, companyId), or(eq(decisionRetention.archivedByAgentId, id), sql`${decisionRetention.archivedByRunId} in (${agentRuns})`)));
  await tx.delete(decisions).where(and(eq(decisions.companyId, companyId), or(eq(decisions.originAgentId, id), sql`${decisions.originRunId} in (${agentRuns})`)));
  await tx.delete(decisionBundles).where(and(eq(decisionBundles.companyId, companyId), or(eq(decisionBundles.originAgentId, id), sql`${decisionBundles.originRunId} in (${agentRuns})`)));
  // Dormant case_handoffs rows have ON DELETE RESTRICT on from_agent_id / to_agent_id.
  await tx.delete(caseHandoffs).where(and(
    eq(caseHandoffs.companyId, companyId),
    or(eq(caseHandoffs.fromAgentId, id), eq(caseHandoffs.toAgentId, id)),
  ));
  await tx.delete(heartbeatRunEvents).where(eq(heartbeatRunEvents.agentId, id));
  await tx.delete(agentTaskSessions).where(eq(agentTaskSessions.agentId, id));
  await tx.delete(activityLog).where(
    or(
      eq(activityLog.agentId, id),
      sql`${activityLog.runId} in (${agentRuns})`,
    ),
  );
  await tx.delete(issueExecutionDecisions).where(eq(issueExecutionDecisions.actorAgentId, id));
  await tx.delete(issueComments).where(eq(issueComments.authorAgentId, id));
  await notifyScheduledRetryCancellation(tx, { companyId: companyId });
  await notifyInstructionCommit(tx, { companyId: companyId });
  await notifyDirectoryCleanup(tx, { companyId: companyId });
  await notifyInstructionCollection(tx, { companyId: companyId });
  await notifyCancelledWorkspacePreservation(tx, { companyId: companyId });
  await notifyUnsafeWorkspaceExportRecovery(tx, { companyId });
  if ((await deleteAgentAdmissionHistory(tx, { companyId, agentId: id })).kind === "unsettled") {
    throw conflict("Wait for this agent's admitted task executions to settle before deleting it", {
      code: "agent_execution_admission_pending",
    });
  }
  const agentStatusDecisions = sql`select ${statusDecisions.id} from ${statusDecisions} where ${statusDecisions.companyId} = ${companyId} and ${statusDecisions.runId} in (${agentRuns})`;
  await tx.delete(statusDecisionEffects).where(and(eq(statusDecisionEffects.companyId, companyId), sql`${statusDecisionEffects.decisionId} in (${agentStatusDecisions})`));
  await tx.delete(nativeRunFinalizations).where(and(eq(nativeRunFinalizations.companyId, companyId), sql`${nativeRunFinalizations.runId} in (${agentRuns})`));
  await tx
    .update(statusDecisions)
    .set({ supersedesDecisionId: null })
    .where(and(
      eq(statusDecisions.companyId, companyId),
      sql`${statusDecisions.supersedesDecisionId} in (${agentStatusDecisions})`,
    ));
  await tx.delete(statusDecisions).where(and(eq(statusDecisions.companyId, companyId), sql`${statusDecisions.runId} in (${agentRuns})`));
  await tx.delete(workAssessments).where(and(eq(workAssessments.companyId, companyId), sql`${workAssessments.runId} in (${agentRuns})`));
  await tx.delete(nativeRunResults).where(and(eq(nativeRunResults.companyId, companyId), sql`${nativeRunResults.runId} in (${agentRuns})`));
  await tx.delete(heartbeatRuns).where(eq(heartbeatRuns.agentId, id));
  await tx.delete(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, id));
  await tx.delete(agentApiKeys).where(eq(agentApiKeys.agentId, id));
  await tx.delete(agentRuntimeState).where(eq(agentRuntimeState.agentId, id));
  await tx.delete(budgetIncidents).where(and(
    eq(budgetIncidents.companyId, companyId),
    eq(budgetIncidents.scopeType, "agent"),
    eq(budgetIncidents.scopeId, id),
  ));
  await tx.delete(budgetPolicies).where(and(
    eq(budgetPolicies.companyId, companyId),
    eq(budgetPolicies.scopeType, "agent"),
    eq(budgetPolicies.scopeId, id),
  ));
  await tx.delete(principalPermissionGrants).where(and(
    eq(principalPermissionGrants.companyId, companyId),
    eq(principalPermissionGrants.principalType, "agent"),
    eq(principalPermissionGrants.principalId, id),
  ));
}
