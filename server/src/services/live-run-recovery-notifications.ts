import { databaseWorkCommitNotification, publishDatabaseWorkSettled } from "@paperclipai/db/work-signals";
import { DELIVERY_QUEUES, notifyDeliveryWork, type DeliveryQueue } from "./delivery-work-notifications.js";

export type LiveRunRecoveryScope = { companyId: string; runId?: string; issueId?: string; agentId?: string };

function activeRunSilenceHint(scope?: LiveRunRecoveryScope): string {
  return scope ? JSON.stringify({ companyId: scope.companyId, runId: scope.runId, issueId: scope.issueId }) : "*";
}

export async function notifyActiveRunSilence(tx: object, scope?: LiveRunRecoveryScope) {
  await notifyDeliveryWork(tx, DELIVERY_QUEUES.activeRunSilence, activeRunSilenceHint(scope));
}

export async function notifyActiveExecutionRecovery(tx: object, scope: { companyId: string; runId: string }) {
  await notifyDeliveryWork(tx, DELIVERY_QUEUES.activeExecutionRecovery,
    JSON.stringify({ companyId: scope.companyId, runId: scope.runId }));
}

function liveRunRecoveryHints(scope?: LiveRunRecoveryScope): Array<[queue: DeliveryQueue, hint: string]> {
  const run = scope ? JSON.stringify({ companyId: scope.companyId, runId: scope.runId }) : "*";
  return [
    [DELIVERY_QUEUES.nativeProcessSessions, run],
    [DELIVERY_QUEUES.nativeQuestionCancellations, run],
    [DELIVERY_QUEUES.activeExecutionRecovery, run],
    [DELIVERY_QUEUES.settledNativeProcesses, run],
    [DELIVERY_QUEUES.strandedAgentStatus, scope ? JSON.stringify({ companyId: scope.companyId, agentId: scope.agentId }) : "*"],
    [DELIVERY_QUEUES.activeRunSilence, activeRunSilenceHint(scope)],
  ];
}

export async function notifyLiveRunRecovery(tx: object, scope?: LiveRunRecoveryScope) {
  for (const [queue, hint] of liveRunRecoveryHints(scope)) await notifyDeliveryWork(tx, queue, hint);
}

export function liveRunRecoveryCommitNotifications(owner: object, scope: LiveRunRecoveryScope): string[] {
  return liveRunRecoveryHints(scope).flatMap(([queue, hint]) => databaseWorkCommitNotification(owner, queue, hint) ?? []);
}

export function publishLiveRunRecoverySettled(owner: object, scope: LiveRunRecoveryScope): void {
  for (const [queue, hint] of liveRunRecoveryHints(scope)) publishDatabaseWorkSettled(owner, queue, hint);
}

export type LiveResourceRecoveryScope = { companyId: string; runId?: string; leaseId?: string };

export async function notifyLiveResourceRecovery(tx: object, scope?: LiveResourceRecoveryScope) {
  const hint = scope ? JSON.stringify({ companyId: scope.companyId, runId: scope.runId, leaseId: scope.leaseId }) : "*";
  for (const queue of [DELIVERY_QUEUES.orphanActiveLeases, DELIVERY_QUEUES.legacyShutdownSettlement])
    await notifyDeliveryWork(tx, queue, hint);
  await notifyDeliveryWork(tx, DELIVERY_QUEUES.settledNativeProcesses, scope
    ? JSON.stringify({ companyId: scope.companyId, runId: scope.runId }) : "*");
  await notifyDeliveryWork(tx, DELIVERY_QUEUES.strandedAgentStatus, scope
    ? JSON.stringify({ companyId: scope.companyId }) : "*");
}

export async function notifyStrandedAgentStatus(tx: object, scope: { companyId: string; agentId: string }) {
  await notifyDeliveryWork(tx, DELIVERY_QUEUES.strandedAgentStatus,
    JSON.stringify({ companyId: scope.companyId, agentId: scope.agentId }));
}
