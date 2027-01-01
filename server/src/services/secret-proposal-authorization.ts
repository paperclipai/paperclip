import type { Db } from "@paperclipai/db";
import { forbidden, unprocessable } from "../errors.js";
import { accessService } from "./access.js";
import { authorizationDeniedDetails, type AuthorizationActor } from "./authorization.js";

type ResolvableSecretProposal = {
  kind: string;
  targetId: string | null;
  proposedByAgentId?: string | null;
  selfEnvVarName?: string | null;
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

export async function assertCanResolveProposal(input: {
  db: Db;
  actor: AuthorizationActor;
  companyId: string;
  proposal: ResolvableSecretProposal;
  assertSecretDefinitionAdmin?: () => void;
}) {
  if (input.proposal.kind === "secret") {
    let hasAdmin = false;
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
