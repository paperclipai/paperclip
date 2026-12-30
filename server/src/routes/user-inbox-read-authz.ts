import type { Request } from "express";
import type { Db } from "@paperclipai/db";
import { badRequest, forbidden } from "../errors.js";
import { accessService } from "../services/access.js";
import { authorizationDeniedDetails, authorizationService } from "../services/authorization.js";
import { assertBoardOrAgent, assertCompanyAccess } from "./authz.js";

export type UserInboxReadContext = {
  userId: string;
  isAgent: boolean;
  canReadJoinRequests: boolean;
};

export function parseOptionalUserIdQuery(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim()) {
    throw badRequest("userId must be a non-empty string");
  }
  return value.trim();
}

/**
 * Resolves the target user for personal inbox, decisions, prioritization, and
 * preference reads.
 *
 * - Board callers always read their own state (passing another userId returns 403).
 * - Agent callers default to their responsible user (`onBehalfOfUserId`) or an
 *   explicit `?userId=...`, authorized through the user's `inbox:manage` policy
 *   (default-open for the responsible user, opt-in/grant for cross-user, and
 *   strictly denied when disabled or excluded from the user's allowlist).
 * - Returning a context never widens task, approval, or join-request visibility:
 *   callers must still filter results with `req.actor`'s own read permissions.
 */
export async function resolveUserInboxReadContext(
  db: Db,
  req: Request,
  companyId: string,
  options: { requestedUserId?: string } = {},
): Promise<UserInboxReadContext> {
  assertCompanyAccess(req, companyId);
  assertBoardOrAgent(req);

  const requestedUserId = options.requestedUserId?.trim() || undefined;

  if (req.actor.type === "board") {
    const userId = req.actor.userId?.trim();
    if (!userId) {
      throw forbidden("User context required");
    }
    if (requestedUserId && requestedUserId !== userId) {
      throw forbidden("Cannot read another user's personal inbox or decisions");
    }
    return {
      userId,
      isAgent: false,
      canReadJoinRequests: true,
    };
  }

  const targetUserId = requestedUserId ?? req.actor.onBehalfOfUserId?.trim() ?? null;
  const decision = await authorizationService(db).decide({
    actor: req.actor,
    action: "inbox:manage",
    resource: { type: "company", companyId },
    scope: targetUserId ? { userId: targetUserId } : undefined,
  });
  if (!decision.allowed || !targetUserId) {
    throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
  }

  const canReadJoinRequests = req.actor.agentId
    ? await accessService(db).hasPermission(companyId, "agent", req.actor.agentId, "joins:approve")
    : false;

  return {
    userId: targetUserId,
    isAgent: true,
    canReadJoinRequests,
  };
}
