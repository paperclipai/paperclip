import { and, eq, inArray } from "drizzle-orm";
import { agents, agentWakeupRequests, issueThreadInteractions, type Db } from "@paperclipai/db";
import { evaluateAgentInvokabilityFromDb } from "../../../services/agent-invokability.js";
import { authorizationService } from "../../../services/authorization.js";
import { issueThreadInteractionAttentionAgentAllowed } from "../../../services/issue-thread-interaction-resolution.js";

export function isPendingQuestionRecipientWake(context: Record<string, unknown>): boolean {
  return context.wakeReason === "interaction_pending" && context.interactionKind === "ask_user_questions";
}

type RecipientInput = {
  companyId: string; issueId: string; agentId: string;
  contextSnapshot: Record<string, unknown>;
};

async function readAddressedPendingQuestion(db: Pick<Db, "select">, input: RecipientInput, lock: boolean) {
  const context = input.contextSnapshot;
  const id = context.interactionId;
  if (context.source !== "issue.interaction.created" || typeof id !== "string"
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return null;
  const query = db.select().from(issueThreadInteractions).where(and(
    eq(issueThreadInteractions.id, id), eq(issueThreadInteractions.companyId, input.companyId),
    eq(issueThreadInteractions.issueId, input.issueId)));
  const [interaction] = await (lock ? query.for("update") : query);
  if (!interaction || interaction.kind !== "ask_user_questions" || interaction.status !== "pending"
    || interaction.resolvedAt || interaction.dismissedAt || interaction.result
    || interaction.addresseeAgentId !== input.agentId || interaction.addresseeUserId
    || context.interactionKind !== interaction.kind
    || (context.sourceRunId ?? null) !== interaction.sourceRunId
    || (context.sourceCommentId ?? null) !== interaction.sourceCommentId
    || !issueThreadInteractionAttentionAgentAllowed({ agentId: input.agentId, interaction })) return null;
  return interaction;
}

export async function isPendingQuestionAddressee(db: Pick<Db, "select">, input: RecipientInput): Promise<boolean> {
  return isPendingQuestionRecipientWake(input.contextSnapshot)
    && (await readAddressedPendingQuestion(db, input, false)) !== null;
}

export async function readPendingQuestionRecipient(db: Db, input: RecipientInput & { runId: string },
  lock: boolean): Promise<"authorized" | "stale" | null> {
  if (!isPendingQuestionRecipientWake(input.contextSnapshot)) return null;
  const interaction = await readAddressedPendingQuestion(db, input, lock);
  if (!interaction) return "stale";
  const id = interaction.id;

  const [receipt] = await db.select().from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, input.companyId), eq(agentWakeupRequests.agentId, input.agentId),
    eq(agentWakeupRequests.runId, input.runId),
    eq(agentWakeupRequests.idempotencyKey, `interaction-pending:${id}`),
    eq(agentWakeupRequests.source, "automation"),
    inArray(agentWakeupRequests.reason, ["interaction_pending", "issue_execution_promoted"])));
  if (!receipt || ["failed", "cancelled", "skipped"].includes(receipt.status)
    || receipt.payload?.issueId !== input.issueId || receipt.payload?.interactionId !== id
    || receipt.requestedByActorType !== (interaction.createdByAgentId ? "agent" : "user")
    || receipt.requestedByActorId !== (interaction.createdByAgentId ?? interaction.createdByUserId)) return "stale";

  const [agent] = await db.select().from(agents).where(and(
    eq(agents.id, input.agentId), eq(agents.companyId, input.companyId)));
  if (!agent || agent.lifecycleState !== "ready" || agent.lifecycleHolds.length
    || !(await evaluateAgentInvokabilityFromDb(db, agent)).invokable) return "stale";
  const access = await authorizationService(db).decide({
    actor: { type: "agent", agentId: input.agentId, companyId: input.companyId, runId: input.runId },
    action: "issue:read", resource: { type: "issue", companyId: input.companyId, issueId: input.issueId },
  });
  return access.allowed ? "authorized" : "stale";
}
