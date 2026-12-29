import {
  activityLog, externalAgentHolds as holds, heartbeatRuns, museRunnerAssignments, type Db,
} from "@paperclipai/db";
import { MUSE_TASK_ACCESS_CLIENT_VERSION, type AgentConnectionSubject } from "@paperclipai/shared";
import { and, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { MuseDirectWake } from "./muse-direct.js";
import { conflict, forbidden, HttpError } from "../../errors.js";
import { budgetServiceInTransaction } from "../../services/budgets.js";
import { CROSS_ISSUE_INFLUENCE_LIMIT } from "../../services/cross-issue-influence-limit.js";
import {
  assertNoExternalOverlap, externalOverlapSubqueriesSql, extractSingleSqlRow, type ExternalAdmissionTransaction,
} from "./admission.js";

type Readiness = { lifecycleState: string; noLifecycleHolds: boolean };

// A skipped request records the pause at admission. The hold may already
// have cleared by the time Muse reconciles the receipt.
export const musePauseRecovery =
  "If work is paused, open the task in Paperclip. Choose Resume task or Resume work for one task, or Resume subtree for a group. " +
  "Check for resumed work before requesting another run.";

// Private to the database receipt. Never return wake details to the worker.
// Old receipts with no pending field represent already completed operations.
const pendingWake = z.object({
  version: z.literal(1),
  wake: z.object({
    requestId: z.uuid(), receiptId: z.uuid(), requestedAt: z.iso.datetime(),
    mutation: z.enum(["create", "update", "comment"]), commentId: z.uuid().optional(),
    issue: z.object({
      id: z.uuid(), assigneeAgentId: z.uuid(), status: z.string(), statusVersion: z.int().nonnegative(),
    }).strict(),
  }).strict(),
}).strict();

export function readPendingMuseWake(
  value: unknown, command: string, requestId: string, outcome: Record<string, unknown>,
): MuseDirectWake | null {
  if (value === undefined) return null;
  const parsed = pendingWake.safeParse(value);
  if (parsed.success) {
    const { wake } = parsed.data;
    if (wake.requestId === requestId && command === `task.${wake.mutation}` &&
        wake.issue.id === outcome.issueId && wake.commentId === outcome.commentId &&
        (wake.mutation === "comment" ? !!wake.commentId : wake.issue.assigneeAgentId === outcome.assigneeAgentId)) return wake;
  }
  throw conflict("The saved task wake does not match its receipt. Reconcile it in Paperclip.");
}

export function requireTaskClient(binding: { clientVersion: string | null }) {
  if (binding.clientVersion !== MUSE_TASK_ACCESS_CLIENT_VERSION) {
    throw conflict("Upgrade this Muse connection and verify its client before using this task operation.");
  }
}

function assertReady(agent: Readiness) {
  if (agent.lifecycleState !== "ready" || !agent.noLifecycleHolds) {
    throw forbidden("Muse is not ready for independent task access.");
  }
}

// An independent question never borrows the assignment's actor or workspace.
// A running agent must have exactly one matching live lease. A pending offer,
// unresolved Stop, or recovery with no proven owner cannot confer this access.
export async function assertMuseDirectRead(
  db: Db, subject: AgentConnectionSubject, agent: Readiness, authorize: (id: string) => Promise<boolean>,
) {
  assertReady(agent);
  const { companyId, agentId, bindingId, generation } = subject;
  const rows = await db.execute(sql`select ${externalOverlapSubqueriesSql(companyId, agentId, "direct")}`);
  const overlap = extractSingleSqlRow<{
    hasHold: boolean; hasMuse: boolean; dotBindingId: string | null; hasClaimed: boolean;
  }>(rows, "museDirectRead");
  if (overlap.hasHold || overlap.dotBindingId || overlap.hasMuse || overlap.hasClaimed) {
    if (overlap.hasHold && !overlap.dotBindingId && overlap.hasMuse && overlap.hasClaimed) {
      // Claim creates a worker hold even for a healthy assignment. Only the
      // exact accepted owner may coexist with a question. Any second live
      // run, other hold, stop boundary or uncertain native effect fails closed.
      const live = await db.select({
        id: museRunnerAssignments.id, status: museRunnerAssignments.status,
        binding: museRunnerAssignments.bindingId, generation: museRunnerAssignments.bindingGeneration,
        accepted: museRunnerAssignments.nativeAcceptedAt, completed: museRunnerAssignments.acceptedResultAt,
        runId: heartbeatRuns.id, holdRunId: holds.runId, holdBinding: holds.bindingId,
        holdGeneration: holds.bindingGeneration, owner: holds.assignmentId, provider: holds.provider,
        stopping: holds.stopBoundary, uncertain: holds.nativeEffectsUnknown,
      }).from(heartbeatRuns).leftJoin(museRunnerAssignments, and(
        eq(museRunnerAssignments.runId, heartbeatRuns.id), eq(museRunnerAssignments.companyId, companyId),
        eq(museRunnerAssignments.agentId, agentId),
        inArray(museRunnerAssignments.status, ["offered", "claimed", "accepted"]),
      )).innerJoin(holds, and(eq(holds.companyId, companyId), eq(holds.agentId, agentId), isNull(holds.releasedAt)))
        .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, agentId),
          eq(heartbeatRuns.status, "running"))).limit(2);
      const [a] = live;
      if (live.length === 1 && a?.id && a.binding === bindingId && a.generation === generation &&
          a.status === "accepted" && a.accepted && !a.completed && a.provider === "muse" &&
          a.holdRunId === a.runId && a.owner === a.id && a.holdBinding === bindingId &&
          a.holdGeneration === generation && !a.stopping && !a.uncertain && await authorize(a.id)) return;
    }
    throw conflict("Independent task access is unavailable until Muse accepts its assignment or resolves pending work.",
      { code: "external_agent_overlap" });
  }
  await assertMuseBudget(db, subject);
}

export async function assertMuseBudget(db: Db | ExternalAdmissionTransaction, subject: AgentConnectionSubject,
  projectId?: string | null) {
  if (await budgetServiceInTransaction(db as Db).getInvocationBlock(subject.companyId, subject.agentId, { projectId })) {
    throw forbidden("Check the Muse agent's budget in Paperclip before retrying.");
  }
}

// Must run after the durable receipt lookup, inside the same admission guard
// and transaction as the issue mutation. A committed replay is not new work.
export async function assertMuseDirectWrite(tx: ExternalAdmissionTransaction, subject: AgentConnectionSubject, agent: Readiness) {
  assertReady(agent);
  const { companyId, agentId } = subject;
  await assertNoExternalOverlap(tx, companyId, agentId);
  const recent = await tx.select({ id: activityLog.id }).from(activityLog).where(and(
    eq(activityLog.companyId, companyId), eq(activityLog.actorType, "agent"), eq(activityLog.actorId, agentId),
    inArray(activityLog.action, ["muse.task.create", "muse.task.update", "muse.task.comment"]),
    gt(activityLog.createdAt, sql`statement_timestamp() - interval '1 minute'`),
  )).limit(CROSS_ISSUE_INFLUENCE_LIMIT);
  if (recent.length >= CROSS_ISSUE_INFLUENCE_LIMIT) {
    throw new HttpError(429, "Muse task change limit reached. Retry this request later with the same key.");
  }
}
