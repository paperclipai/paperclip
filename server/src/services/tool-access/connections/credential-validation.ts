import { and, eq, inArray, isNull } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { companyMemberships, companySecretBindings, companySecrets } from "@paperclipai/db";
import { CLASS3_STATIC_LEASE_ALLOWLIST } from "@paperclipai/shared";
import { forbidden, unprocessable } from "../../../errors.js";
import type { ConnectionManagementContext } from "../../connection-management.js";
import type { ActorInfo } from "../types.js";

function assertClass3ToolCredentialRefAllowed(ref: {
  configPath?: string | null;
  projectionClass?: string | null;
  projectionAllowlistKey?: string | null;
}) {
  const projectionClass = ref.projectionClass ?? "unclassified";
  if (projectionClass !== "class_3_static_lease") return;
  if (!ref.configPath?.trim() || !ref.projectionAllowlistKey?.trim()) {
    throw unprocessable(
      "Class-3 static lease tool credentials require an allowlist key and config path",
      {
        code: "class_3_static_lease_allowlist_required",
        targetType: "tool_connection",
        configPath: ref.configPath ?? null,
      },
    );
  }
  const allowed = CLASS3_STATIC_LEASE_ALLOWLIST.some(
    (entry) =>
      entry.key === ref.projectionAllowlistKey &&
      entry.targetType === "tool_connection" &&
      entry.configPath === ref.configPath,
  );
  if (!allowed) {
    throw unprocessable(
      "Class-3 static lease tool credential is outside the approved allowlist",
      {
        code: "class_3_static_lease_not_allowed",
        allowlistKey: ref.projectionAllowlistKey,
        targetType: "tool_connection",
        configPath: ref.configPath,
      },
    );
  }
}

export type AssertSecretRefsOptions = {
  actor?: ActorInfo | null;
  managementContext?: ConnectionManagementContext | null;
  existingSecretIds?: Iterable<string>;
};

export function createConnectionCredentialValidation(db: Db) {
  async function assertSecretRefs(
    companyId: string,
    refs: Array<{
      secretId: string;
      configPath?: string | null;
      projectionClass?: string | null;
      projectionAllowlistKey?: string | null;
    }>,
    options?: AssertSecretRefsOptions,
  ) {
    if (refs.length === 0) return;
    for (const ref of refs) {
      assertClass3ToolCredentialRefAllowed(ref);
    }
    const secretIds = [...new Set(refs.map((ref) => ref.secretId))];
    const rows = await db
      .select({
        id: companySecrets.id,
        scope: companySecrets.scope,
        ownerUserId: companySecrets.ownerUserId,
        createdByUserId: companySecrets.createdByUserId,
        systemPurpose: companySecrets.systemPurpose,
        key: companySecrets.key,
      })
      .from(companySecrets)
      .where(
        and(
          eq(companySecrets.companyId, companyId),
          inArray(companySecrets.id, secretIds),
          isNull(companySecrets.deletedAt),
        ),
      );
    const byId = new Map(rows.map((row) => [row.id, row]));
    for (const secretId of secretIds) {
      if (!byId.has(secretId)) {
        throw unprocessable(
          "Tool connection credential secrets must belong to the same company",
        );
      }
    }

    const existingSet = new Set(options?.existingSecretIds ?? []);
    const newlyReferenced = secretIds
      .filter((id) => !existingSet.has(id))
      .map((id) => byId.get(id)!);
    if (newlyReferenced.length === 0) return;

    for (const secret of newlyReferenced) {
      if (secret.scope === "instance") {
        throw forbidden("Instance-scoped secrets cannot be bound to tool connections");
      }
      if (secret.systemPurpose != null) {
        throw forbidden("System-managed secrets cannot be bound to another tool connection");
      }
    }

    const managementContext = options?.managementContext ?? options?.actor?.managementContext ?? null;
    const actor = options?.actor ?? null;
    const isAgent =
      managementContext?.actor.type === "agent" ||
      (!managementContext && actor?.actorType === "agent");

    if (isAgent) {
      const callerAgentId =
        managementContext?.actor.type === "agent"
          ? managementContext.actor.agentId
          : (actor?.agentId ?? actor?.actorId ?? null);
      for (const secret of newlyReferenced) {
        if (secret.scope === "user") {
          throw forbidden("Agents cannot bind user-scoped secrets to tool connections");
        }
      }
      if (!callerAgentId) {
        throw forbidden("Agents cannot bind ungranted company secrets to a tool connection");
      }
      const companySecretIds = newlyReferenced.map((secret) => secret.id);
      const bindingRows = await db
        .select({ secretId: companySecretBindings.secretId })
        .from(companySecretBindings)
        .where(
          and(
            eq(companySecretBindings.companyId, companyId),
            eq(companySecretBindings.targetType, "agent"),
            eq(companySecretBindings.targetId, callerAgentId),
            inArray(companySecretBindings.secretId, companySecretIds),
          ),
        );
      const granted = new Set(bindingRows.map((row) => row.secretId));
      if (companySecretIds.some((id) => !granted.has(id))) {
        throw forbidden("Agents cannot bind ungranted company secrets to a tool connection");
      }
      return;
    }

    const isBoardUser =
      managementContext?.actor.type === "board" ||
      (!managementContext && actor?.actorType === "user");
    if (!isBoardUser) return;

    const boardActor = managementContext?.actor.type === "board" ? managementContext.actor : null;
    const callerUserId = boardActor?.userId ?? (actor?.actorType === "user" ? actor.actorId : null);
    const isPrivilegedBoard = Boolean(
      boardActor?.source === "local_implicit" || boardActor?.isInstanceAdmin,
    );

    const userScopedSecrets = newlyReferenced.filter((secret) => secret.scope === "user");
    for (const secret of userScopedSecrets) {
      if (!callerUserId || secret.ownerUserId !== callerUserId) {
        throw forbidden("Only the secret owner can bind a user-scoped secret to a tool connection");
      }
    }

    const companyScopedSecrets = newlyReferenced.filter((secret) => secret.scope === "company");
    if (companyScopedSecrets.length === 0 || isPrivilegedBoard) return;

    if (!callerUserId) {
      throw forbidden("Only company admins or the secret creator can bind this company secret to a tool connection");
    }

    const allOwnedByCaller = companyScopedSecrets.every(
      (secret) => secret.createdByUserId === callerUserId,
    );
    if (allOwnedByCaller) return;

    const membershipFromActor = boardActor?.memberships?.find(
      (membership) => membership.companyId === companyId && membership.status === "active",
    );
    let isCompanyAdmin =
      membershipFromActor?.membershipRole === "owner" ||
      membershipFromActor?.membershipRole === "admin";
    if (!membershipFromActor) {
      const memberships = await db
        .select({ membershipRole: companyMemberships.membershipRole })
        .from(companyMemberships)
        .where(
          and(
            eq(companyMemberships.companyId, companyId),
            eq(companyMemberships.principalType, "user"),
            eq(companyMemberships.principalId, callerUserId),
            eq(companyMemberships.status, "active"),
          ),
        );
      isCompanyAdmin = memberships.some(
        (row) => row.membershipRole === "owner" || row.membershipRole === "admin",
      );
    }

    if (!isCompanyAdmin) {
      throw forbidden(
        "Only company admins or the secret creator can bind this company secret to a tool connection",
      );
    }
  }
  return assertSecretRefs;
}
