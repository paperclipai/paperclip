import { eq, and, inArray } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents as agentsTable, issues as issuesTable, issueComments } from "@paperclipai/db";
import type { Request } from "express";

/**
 * Pure validation utilities for terminate/pause approval guards.
 * Used by both route handlers and unit tests.
 * All knobs are externalized in terminate-pause-approval-config.ts.
 */

import { RETURN_PLAN_REQUIRED_FIELDS, APPROVAL_MARKER, EXEMPT_AGENT_IDS } from "./terminate-pause-approval-config.js";

export const RETURN_PLAN_FIELDS = RETURN_PLAN_REQUIRED_FIELDS;

/**
 * Validate that a return-plan object contains all required fields with non-empty string values.
 */
export function validateReturnPlan(plan: unknown): string | null {
  if (!plan || typeof plan !== "object" || !Array.isArray((plan as Record<string, unknown>).constructor?.name ? Object.keys(plan as object) : [])) {
    // Accept any object-like value
  }
  if (!plan || typeof plan !== "object") {
    return "Return plan must be an object";
  }
  const planObj = plan as Record<string, unknown>;
  const missing: string[] = [];
  for (const field of RETURN_PLAN_FIELDS) {
    const val = planObj[field];
    if (typeof val !== "string" || !val.trim()) {
      missing.push(field);
    }
  }
  if (missing.length > 0) {
    return `Return plan missing required fields: ${missing.join(", ")}`;
  }
  return null;
}

/**
 * Check whether a comment body contains an APPROVED marker (case-insensitive substring match).
 */
export function hasApprovalMarker(body: string): boolean {
  return body.toUpperCase().includes(APPROVAL_MARKER.toUpperCase());
}

/**
 * Check if the requester is exempt from approval requirements.
 * Board actors are always exempt. Agents with IDs in EXEMPT_AGENT_IDS are also exempt.
 * EXEMPT_AGENT_IDS comes from config (terminate-pause-approval-config.ts).
 */
const _EXEMPT_AGENT_IDS_SET = new Set(EXEMPT_AGENT_IDS);

export function isExemptActor(req: Request): boolean {
  if (req.actor.type === "board") return true;
  if (req.actor.agentId && _EXEMPT_AGENT_IDS_SET.has(req.actor.agentId)) return true;
  return false;
}

/**
 * Validate that an approval issue links to the target agent, belongs to the same company,
 * is assigned to the requester's manager, and has an APPROVED comment from that manager.
 * Returns null on success, or an error message string on failure.
 */
export async function validateApprovalIssue(
  db: Db,
  approvalIssueId: string,
  targetAgentId: string,
  companyId: string,
  requesterAgentId: string,
): Promise<string | null> {
  // 1. Issue must exist and belong to the same company
  const [approvalIssue] = await db
    .select()
    .from(issuesTable)
    .where(eq(issuesTable.id, approvalIssueId));
  if (!approvalIssue) {
    return "Approval issue not found";
  }
  if (approvalIssue.companyId !== companyId) {
    return "Approval issue does not belong to this company";
  }

  // 2. Issue must link to the target agent via parentId
  if (approvalIssue.parentId !== targetAgentId) {
    return "Approval issue is not linked to the target agent";
  }

  // 3. Find the requester's manager (reportsTo)
  const [requesterAgent] = await db
    .select({ reportsTo: agentsTable.reportsTo })
    .from(agentsTable)
    .where(eq(agentsTable.id, requesterAgentId));
  if (!requesterAgent || !requesterAgent.reportsTo) {
    return "Requester has no manager assigned";
  }
  const managerId = requesterAgent.reportsTo;

  // 4. Approval issue must be assigned to the manager
  if (approvalIssue.assigneeAgentId !== managerId) {
    return "Approval issue must be assigned to your manager";
  }

  // 5. Check for an APPROVED comment from the manager on the approval issue
  const managerComments = await db
    .select({ body: issueComments.body })
    .from(issueComments)
    .where(
      and(
        eq(issueComments.issueId, approvalIssueId),
        eq(issueComments.authorUserId, managerId),
      ),
    );
  const approvedComment = managerComments.find((c) => hasApprovalMarker(c.body));
  if (!approvedComment) {
    return "Your manager must comment APPROVED on the approval issue";
  }

  // 6. Validate return plan fields in the approval issue description
  const description = approvalIssue.description ?? "";
  // Parse return plan from description - look for JSON or structured text
  let returnPlan: unknown = null;
  try {
    // Try to find JSON in the description
    const jsonMatch = description.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      returnPlan = JSON.parse(jsonMatch[0]);
    }
  } catch {
    // If JSON parsing fails, check for line-based fields
    const planFields: Record<string, string> = {};
    for (const field of RETURN_PLAN_FIELDS) {
      const regex = new RegExp(`${field}\\s*[:\\-]\\s*(.+?)($|\\n\\s*[a-z]+\\s*[:\\-])`, "i");
      const match = description.match(regex);
      if (match) {
        planFields[field] = match[1].trim();
      }
    }
    if (Object.keys(planFields).length === RETURN_PLAN_FIELDS.length) {
      returnPlan = planFields;
    }
  }

  const planError = validateReturnPlan(returnPlan);
  if (planError) {
    return planError;
  }

  return null;
}
