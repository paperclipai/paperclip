import { and, eq } from "drizzle-orm";
import { heartbeatRuns, issues, type Db } from "@paperclipai/db";
import type { SecretVisibility } from "@paperclipai/shared";
import { forbidden, unprocessable } from "../errors.js";
import { accessService } from "./access.js";
import { authorizationDeniedDetails, type AuthorizationActor } from "./authorization.js";

type ResolvableSecretProposal = {
  kind: string;
  targetId: string | null;
  proposedByAgentId?: string | null;
  selfEnvVarName?: string | null;
  originIssueId?: string | null;
  originRunId?: string | null;
};

type BoardAdminActor = AuthorizationActor & {
  source?: string | null;
  isInstanceAdmin?: boolean;
  memberships?: Array<{
    companyId: string;
    status?: string | null;
    membershipRole?: string | null;
  }>;
};

export function hasSecretDefinitionAdminForActor(
  actor: BoardAdminActor,
  companyId: string,
): boolean {
  if (actor.type !== "board") return false;
  if (actor.source === "local_implicit" || actor.isInstanceAdmin) return true;
  const membership = actor.memberships?.find((item) => item.companyId === companyId);
  return (
    membership?.status === "active" &&
    ["owner", "admin"].includes(String(membership.membershipRole))
  );
}

export async function isActorResponsibleUserForProposal(input: {
  db: Db;
  actor: AuthorizationActor;
  companyId: string;
  proposal: Pick<ResolvableSecretProposal, "originIssueId" | "originRunId">;
}): Promise<boolean> {
  const boardActor = input.actor as BoardAdminActor;
  if (boardActor.type !== "board" || !boardActor.userId || boardActor.userId === "board") {
    return false;
  }
  if (typeof (input.db as { select?: unknown })?.select !== "function") {
    return false;
  }
  // Check active non-viewer membership
  const inlineMembership = boardActor.memberships?.find((item) => item.companyId === input.companyId);
  if (inlineMembership) {
    if (inlineMembership.status !== "active" || inlineMembership.membershipRole === "viewer") {
      return false;
    }
  } else {
    const membership = await accessService(input.db).getMembership(input.companyId, "user", boardActor.userId);
    if (!membership || membership.status !== "active" || membership.membershipRole === "viewer") {
      return false;
    }
  }

  const [runRow, issueRow] = await Promise.all([
    input.proposal.originRunId
      ? input.db
          .select({ responsibleUserId: heartbeatRuns.responsibleUserId })
          .from(heartbeatRuns)
          .where(and(eq(heartbeatRuns.id, input.proposal.originRunId), eq(heartbeatRuns.companyId, input.companyId)))
          .limit(1)
          .then((r) => r[0] ?? null)
      : Promise.resolve(null),
    input.proposal.originIssueId
      ? input.db
          .select({ responsibleUserId: issues.responsibleUserId, createdByUserId: issues.createdByUserId })
          .from(issues)
          .where(and(eq(issues.id, input.proposal.originIssueId), eq(issues.companyId, input.companyId)))
          .limit(1)
          .then((r) => r[0] ?? null)
      : Promise.resolve(null),
  ]);

  const effectiveResponsibleUserId =
    runRow?.responsibleUserId ??
    issueRow?.responsibleUserId ??
    issueRow?.createdByUserId ??
    null;

  return effectiveResponsibleUserId === boardActor.userId;
}

export async function assertCanResolveProposal(input: {
  db: Db;
  actor: AuthorizationActor;
  companyId: string;
  proposal: ResolvableSecretProposal;
  requestedVisibility?: SecretVisibility | null;
  assertSecretDefinitionAdmin?: () => void;
}) {
  if (input.proposal.kind === "secret") {
    // Non-admin operators who are the task/run's responsible user may resolve a secret proposal
    // when creating a restricted (`visibility = "private"`) secret scoped to themselves + proposer agent.
    let hasAdmin =
      input.requestedVisibility === "private" &&
      (await isActorResponsibleUserForProposal({
        db: input.db,
        actor: input.actor,
        companyId: input.companyId,
        proposal: input.proposal,
      }));
    if (!hasAdmin) {
      if (input.assertSecretDefinitionAdmin) {
        input.assertSecretDefinitionAdmin();
        hasAdmin = true;
      } else {
        const boardActor = input.actor as BoardAdminActor;
        if (hasSecretDefinitionAdminForActor(boardActor, input.companyId)) {
          hasAdmin = true;
        } else if (
          boardActor.type === "board" &&
          boardActor.userId &&
          boardActor.memberships === undefined
        ) {
          const access = accessService(input.db);
          if (
            !boardActor.ignoreInstanceAdmin &&
            (await access.isInstanceAdmin(boardActor.userId))
          ) {
            hasAdmin = true;
          } else {
            const membership = await access.getMembership(
              input.companyId,
              "user",
              boardActor.userId,
            );
            if (
              membership?.status === "active" &&
              ["owner", "admin"].includes(String(membership.membershipRole))
            ) {
              hasAdmin = true;
            }
          }
        }
      }
    }
    if (!hasAdmin) {
      throw forbidden("Company admin access required");
    }
    if (!input.proposal.selfEnvVarName) {
      return;
    }
    if (!input.proposal.proposedByAgentId) {
      throw unprocessable("Secret proposal agent is missing");
    }
    const decision = await accessService(input.db).decide({
      actor: input.actor,
      action: "agent_config:update",
      resource: {
        type: "agent",
        companyId: input.companyId,
        agentId: input.proposal.proposedByAgentId,
      },
      scope: { requiresChangeGrant: true },
    });
    if (!decision.allowed) {
      throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
    }
    return;
  }
  if (input.proposal.kind !== "binding" || !input.proposal.targetId) {
    throw unprocessable("Binding proposal target is missing");
  }
  const decision = await accessService(input.db).decide({
    actor: input.actor,
    action: "agent_config:update",
    resource: {
      type: "agent",
      companyId: input.companyId,
      agentId: input.proposal.targetId,
    },
    scope: { requiresChangeGrant: true },
  });
  if (!decision.allowed) {
    throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
  }
}
