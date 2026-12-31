import { agentWakeupRequests, type Db, type heartbeatRuns } from "@paperclipai/db";
import { and, eq } from "drizzle-orm";
import type { ActivityPublication } from "../activity-log.js";
import { prepareConversationTurn, settleConversationTurn } from "../agent-conversations.js";
import { notifyCancelledWorkspacePreservation } from "../cancelled-workspace-preservation-notifications.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../delivery-work-notifications.js";
import { notifyExternalConversationSettlement } from "../external-conversation-settlement-notifications.js";
import { terminalizeLegacyExecution } from "../legacy-execution-recovery.js";
import { notifyStrandedAgentStatus } from "../live-run-recovery-notifications.js";
import { notifyRetainedNativeSessionCleanup } from "../retained-native-session-cleanup-notifications.js";
import { notifyTerminalWorkspaceWork } from "../terminal-workspace-work.js";
import { notifyUnsafeWorkspaceExportRunChange } from "../unsafe-workspace-export-notifications.js";

export async function completeQueuedConversationReset(tx: Db, run: typeof heartbeatRuns.$inferSelect) {
  const { companyId, agentId, issueId, wakeupRequestId } = run;
  if (!issueId || !wakeupRequestId || run.startedAt || run.status !== "queued") return null;
  const publications: ActivityPublication[] = [];
  const prepared = await prepareConversationTurn(tx, run, { publications });
  if (!prepared.reset) return null;
  await notifyUnsafeWorkspaceExportRunChange(tx, run);
  await notifyCancelledWorkspacePreservation(tx, { companyId, runId: run.id });
  await notifyRetainedNativeSessionCleanup(tx, { companyId, runId: run.id });
  await notifyDeliveryWork(tx, DELIVERY_QUEUES.accounting, companyId);
  await notifyTerminalWorkspaceWork(tx, `issue:${issueId}`);
  await notifyExternalConversationSettlement(tx, { companyId, issueId, runId: run.id });
  await notifyStrandedAgentStatus(tx, { companyId, agentId });
  const now = new Date();
  const completed = await terminalizeLegacyExecution({
    db: tx, run, status: "succeeded", fromStatuses: ["queued"], reconcileIfNeeded: true,
    patch: { startedAt: now, finishedAt: now, issueCommentStatus: "not_applicable",
      contextSnapshot: { ...prepared.context, conversationReset: true }, resultJson: { conversationReset: true } },
  });
  if (!completed || !await settleConversationTurn(tx, completed, publications)) return null;
  const [wake] = await tx.update(agentWakeupRequests).set({ status: "completed", claimedAt: now, finishedAt: now, updatedAt: now })
    .where(and(eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.agentId, agentId),
      eq(agentWakeupRequests.id, wakeupRequestId), eq(agentWakeupRequests.runId, run.id), eq(agentWakeupRequests.status, "queued")))
    .returning({ id: agentWakeupRequests.id });
  return wake ? { kind: "reset" as const, run: completed, publications } : null;
}
