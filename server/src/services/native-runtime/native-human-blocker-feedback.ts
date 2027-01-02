import { and, eq, gt, inArray, isNull, or } from "drizzle-orm";
import { approvals, decisions, issueApprovals, issueThreadInteractions, type Db } from "@paperclipai/db";
import type { PrpStructuredRunResult } from "../../vendor/paperclip-runner/index.js";
import { activeIssueInteractionCondition } from "../issue-question-context.js";
import { nativeBlockerUserId } from "./native-blocker-owner.js";

export async function assertNativeHumanBlockerRequest(db: Db, binding: {
  companyId: string;
  issueId: string;
  runId: string;
  agentId: string;
  conversationMode: boolean;
}, result: PrpStructuredRunResult): Promise<string | undefined> {
  if (result.reportedWorkDisposition !== "blocked" || result.blocker?.owner.kind !== "user") return;
  const refs = [
    ...result.evidence.map(entry => entry.ref),
    ...result.completionClaim.criteria.filter(entry => entry.status !== "satisfied").flatMap(entry => entry.evidenceRefs),
  ];
  const ids = (kind: string) => refs.flatMap(ref => {
    if (typeof ref !== "string") return [];
    const match = new RegExp(`^${kind}:([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$`, "i").exec(ref);
    return match ? [match[1]!] : [];
  });
  const interactionIds = ids("interaction"), approvalIds = ids("approval"), decisionIds = ids("decision");
  if (interactionIds.length) {
    const ownerUserId = await nativeBlockerUserId({ db, ...binding, owner: result.blocker.owner });
    const [request] = await db.select({ id: issueThreadInteractions.id }).from(issueThreadInteractions).where(and(
      eq(issueThreadInteractions.companyId, binding.companyId), eq(issueThreadInteractions.issueId, binding.issueId),
      inArray(issueThreadInteractions.id, interactionIds), eq(issueThreadInteractions.createdByAgentId, binding.agentId),
      eq(issueThreadInteractions.status, "pending"), isNull(issueThreadInteractions.dismissedAt),
      or(
        eq(issueThreadInteractions.kind, "ask_user_questions"),
        and(
          inArray(issueThreadInteractions.kind, ["request_confirmation", "request_checkbox_confirmation", "request_item_verdicts", "request_decision_view"]),
          eq(issueThreadInteractions.effectiveResolverPolicy, "human_only"),
        ),
      ),
      eq(issueThreadInteractions.continuationPolicy, "wake_assignee"), isNull(issueThreadInteractions.addresseeAgentId),
      ownerUserId ? or(isNull(issueThreadInteractions.addresseeUserId), eq(issueThreadInteractions.addresseeUserId, ownerUserId)) : undefined,
      activeIssueInteractionCondition({ runId: binding.runId, conversationMode: binding.conversationMode }),
    )).limit(1);
    if (request) return;
  }
  if (approvalIds.length) {
    const [request] = await db.select({ id: approvals.id }).from(issueApprovals).innerJoin(approvals, and(
      eq(approvals.id, issueApprovals.approvalId), eq(approvals.companyId, binding.companyId),
    )).where(and(
      eq(issueApprovals.companyId, binding.companyId), eq(issueApprovals.issueId, binding.issueId),
      inArray(approvals.id, approvalIds), eq(approvals.requestedByAgentId, binding.agentId),
      inArray(approvals.status, ["pending", "revision_requested"]),
    )).limit(1);
    if (request) return;
    if (binding.conversationMode) {
      const [budget] = await db.select({ id: approvals.id }).from(approvals).where(and(
        eq(approvals.companyId, binding.companyId), inArray(approvals.id, approvalIds),
        eq(approvals.type, "budget_override_required"), isNull(approvals.requestedByAgentId), eq(approvals.status, "pending"),
      )).limit(1);
      if (budget) return budget.id;
    }
  }
  if (decisionIds.length) {
    const [request] = await db.select({ id: decisions.id }).from(decisions).where(and(
      eq(decisions.companyId, binding.companyId), eq(decisions.originIssueId, binding.issueId),
      eq(decisions.originAgentId, binding.agentId), inArray(decisions.id, decisionIds),
      eq(decisions.status, "open"), gt(decisions.expiresAt, new Date()),
      eq(decisions.continuationPolicy, "wake_origin_agent"),
    )).limit(1);
    if (request) return;
  }
  const budgetGuidance = binding.conversationMode
    ? " In a chat, the pending budget approval that Paperclip filed for a budget stop also qualifies: cite its approval:<id> in evidence. Do not ask for a budget amount that you cannot apply."
    : "";
  throw new Error(`A human-owned blocker requires a saved, answerable request. Call request_human_input with the exact question or choices, continuationPolicy:wake_assignee, and a stable idempotencyKey (omit resolverPolicy for questions; use resolverPolicy:human_only for confirmations or reviews). Cite interaction:<id> from its saved receipt in evidence, then report the wait. Reuse an existing active request instead of creating a duplicate. A linked pending approval:<id> or open decision:<id> with automatic continuation also qualifies.${budgetGuidance} A blocker description or attentionRequests entry alone does not ask the user. If the request was answered or dismissed, read that outcome and reassess; do not repeat the request.`);
}
