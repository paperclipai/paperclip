import { dotAgentBindings, dotMailboxItems, dotRunnerAssignments, heartbeatRuns, issues, mcpEventSubscriptions as subscriptions, mcpOauthGrants, type Db } from "@paperclipai/db";
import { and, eq, gt, isNull, or, sql } from "drizzle-orm";
import { assignmentStopFieldsSql, assignmentStopRequested, isTerminalOrStoppingNativePhase } from "./dot-assignment-fencing.js";
import { noPendingDotAcceptance } from "./dot.js";
import { activeNativeReviewRunIds, readNativeReviewAssignmentContext } from "../../services/native-runtime/native-review-participant.js";

type DotWorkEventKind = "assignment" | "follow_up";
export async function readDotCallbackWork(
  query: Pick<Db, "select">,
  s: Pick<typeof subscriptions.$inferSelect, "id" | "companyId" | "bindingId" | "grantId">,
  itemId: number,
  { kind, at, now, offeredOnly = false }: { kind: DotWorkEventKind; at: number; now: () => number; offeredOnly?: boolean },
) {
  if (!s.bindingId) return undefined;
  const cutoff = new Date(at);
  const [work] = await query.select({ assignmentId: dotRunnerAssignments.id, bindingId: dotMailboxItems.bindingId,
    assignmentStatus: dotRunnerAssignments.status, acceptBy: dotRunnerAssignments.acceptBy, expiresAt: dotRunnerAssignments.expiresAt,
    canRemind: offeredOnly ? noPendingDotAcceptance(query, s.companyId, dotRunnerAssignments.id) : sql<boolean>`true`,
    bindingGeneration: dotMailboxItems.bindingGeneration, references: dotMailboxItems.references,
    subscriptionExpiresAt: subscriptions.expiresAt, stop: assignmentStopFieldsSql,
    runId: heartbeatRuns.id, nativePhase: heartbeatRuns.nativePhase,
    ownsTask: sql<boolean>`coalesce(${issues.assigneeAgentId} = ${heartbeatRuns.agentId}
      and ${heartbeatRuns.id} in (${issues.checkoutRunId}, ${issues.executionRunId}), false)`,
    nativeReviewInteractionId: sql<string | null>`${heartbeatRuns.contextSnapshot}->>'nativeReviewInteractionId'`,
    nativeReviewDecisionId: sql<string | null>`${heartbeatRuns.contextSnapshot}->>'nativeReviewDecisionId'`,
  }).from(dotMailboxItems)
    .innerJoin(subscriptions, and(eq(subscriptions.id, s.id), eq(subscriptions.companyId, dotMailboxItems.companyId),
      eq(subscriptions.bindingId, dotMailboxItems.bindingId), eq(subscriptions.grantId, s.grantId),
      isNull(subscriptions.stoppedAt), gt(subscriptions.expiresAt, cutoff)))
    .innerJoin(dotAgentBindings, and(eq(dotAgentBindings.id, dotMailboxItems.bindingId), eq(dotAgentBindings.companyId, s.companyId),
      eq(dotAgentBindings.generation, dotMailboxItems.bindingGeneration), eq(dotAgentBindings.grantId, s.grantId),
      eq(dotAgentBindings.providerKind, "openai_dot"), isNull(dotAgentBindings.revokedAt)))
    .innerJoin(mcpOauthGrants, and(eq(mcpOauthGrants.id, dotAgentBindings.grantId), eq(mcpOauthGrants.companyId, s.companyId),
      eq(mcpOauthGrants.agentId, dotAgentBindings.agentId), eq(mcpOauthGrants.userId, dotAgentBindings.operatorId),
      eq(mcpOauthGrants.purpose, "agent"), isNull(mcpOauthGrants.revokedAt)))
    .innerJoin(dotRunnerAssignments, and(eq(dotRunnerAssignments.id, dotMailboxItems.assignmentId), eq(dotRunnerAssignments.companyId, s.companyId),
      eq(dotRunnerAssignments.agentId, dotAgentBindings.agentId), eq(dotRunnerAssignments.bindingId, dotMailboxItems.bindingId),
      eq(dotRunnerAssignments.bindingGeneration, dotMailboxItems.bindingGeneration)))
    .innerJoin(heartbeatRuns, and(eq(heartbeatRuns.id, dotRunnerAssignments.runId), eq(heartbeatRuns.companyId, s.companyId),
      eq(heartbeatRuns.agentId, dotRunnerAssignments.agentId), eq(heartbeatRuns.status, "running")))
    .innerJoin(issues, and(eq(issues.id, heartbeatRuns.nativeIssueId), eq(issues.companyId, s.companyId), isNull(issues.hiddenAt)))
    .where(and(eq(dotMailboxItems.id, itemId), eq(dotMailboxItems.companyId, s.companyId), eq(dotMailboxItems.bindingId, s.bindingId),
      eq(dotMailboxItems.kind, kind),
      kind === "follow_up" ? sql`(${dotMailboxItems.references}->'consumed') is distinct from 'true'::jsonb` : undefined,
      or(offeredOnly ? undefined : eq(dotRunnerAssignments.status, "accepted"),
        and(eq(dotRunnerAssignments.status, "offered"), gt(dotRunnerAssignments.acceptBy, cutoff))),
      gt(dotRunnerAssignments.expiresAt, cutoff)));
  if (!work || isTerminalOrStoppingNativePhase(work.nativePhase) || assignmentStopRequested(work.stop)) return undefined;
  const ownsTask = readNativeReviewAssignmentContext(work)
    ? (await activeNativeReviewRunIds(query, s.companyId, [work.runId])).has(work.runId)
    : work.ownsTask;
  if (!ownsTask) return undefined;
  const deadline = Math.min(work.expiresAt.getTime(), work.subscriptionExpiresAt.getTime(),
    work.assignmentStatus === "offered" ? work.acceptBy.getTime() : Infinity);
  const checkedAt = Math.max(at, now());
  return checkedAt < deadline ? { ...work, deadline, checkedAt } : undefined;
}
