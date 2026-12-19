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
}, result: PrpStructuredRunResult): Promise<void> {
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
        eq(issueThreadInteractions.effectiveResolverPolicy, "human_only"),
        ownerUserId ? eq(issueThreadInteractions.addresseeUserId, ownerUserId) : undefined,
      ),
      eq(issueThreadInteractions.continuationPolicy, "wake_assignee"), isNull(issueThreadInteractions.addresseeAgentId),
      ownerUserId ? or(isNull(issueThreadInteractions.addresseeUserId), eq(issueThreadInteractions.addresseeUserId, ownerUserId)) : undefined,
      inArray(issueThreadInteractions.kind, ["ask_user_questions", "request_confirmation", "request_checkbox_confirmation", "request_item_verdicts", "request_decision_view"]),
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
  throw new Error("A human-owned blocker requires an active request restricted to human responders or addressed to its verified human owner, a linked pending approval, or an open decision with automatic continuation. For an ordinary question, use request_human_input with continuationPolicy:wake_assignee and report a yielded response_wake. Cite interaction:<id> from the saved receipt in evidence. Reuse an existing active request. If it was answered or dismissed, read that outcome and reassess.");
}
