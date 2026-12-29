import { and, eq, isNull } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { companyMemberships, companySecretBindings, companySecrets } from "@paperclipai/db";
import { CLASS3_STATIC_LEASE_ALLOWLIST } from "@paperclipai/shared";
import { inUuidArray } from "../../../database-id-filter.js";
import { forbidden, unprocessable } from "../../../errors.js";
import { loadAgentGrantedCompanySecretIds } from "../../agent-secret-bindings.js";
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
  stage?: "all" | "company_only" | "caller_only";
  /**
   * Set only after `assertSecretsIssuedForAddress` / `destinationsAfterSettingsChange`
   * has confirmed the secret's destination origin matches the target connection.
   * Allows a board connection manager to reuse an existing non-system tool-connection
   * API key at the exact same destination origin without granting access to general
   * company secrets.
   */
  allowExistingToolConnectionReuse?: boolean;
  db?: Pick<Db, "select">;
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
    const stage = options?.stage ?? "all";
    const queryDb = options?.db ?? db;
    if (stage !== "caller_only") {
      for (const ref of refs) {
        assertClass3ToolCredentialRefAllowed(ref);
      }
    }
    const secretIds = [...new Set(refs.map((ref) => ref.secretId.trim().toLowerCase()))];
    const rows = await queryDb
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
          inUuidArray(companySecrets.id, secretIds),
          isNull(companySecrets.deletedAt),
        ),
      );
    const byId = new Map(rows.map((row) => [row.id.toLowerCase(), row]));
    for (const secretId of secretIds) {
      if (!byId.has(secretId)) {
        throw unprocessable(
          "Tool connection credential secrets must belong to the same company",
        );
      }
    }
    if (stage === "company_only") return;

    const existingSet = new Set(
      Array.from(options?.existingSecretIds ?? [], (id) => id.trim().toLowerCase()),
    );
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
          : (actor?.actorId ?? null);
      const responsibleUserId =
        managementContext?.responsibleUserId ?? actor?.responsibleUserId ?? null;
      const companySecretIds: string[] = [];
      for (const secret of newlyReferenced) {
        if (secret.scope === "user") {
          if (!responsibleUserId || secret.ownerUserId !== responsibleUserId) {
            throw forbidden(
              "Agents can only bind personal secrets owned by their responsible user",
            );
          }
          continue;
        }
        companySecretIds.push(secret.id.toLowerCase());
      }
      if (companySecretIds.length === 0) return;
      if (!callerAgentId) {
        throw forbidden("Agents cannot bind ungranted company secrets to a tool connection");
      }
      const granted = await loadAgentGrantedCompanySecretIds(
        queryDb,
        companyId,
        callerAgentId,
        companySecretIds,
      );
      if (companySecretIds.some((id) => !granted.has(id))) {
        throw forbidden("Agents cannot bind ungranted company secrets to a tool connection");
      }
      return;
    }

    const isBoardUser =
      managementContext?.actor.type === "board" ||
      (!managementContext && actor?.actorType === "user");
    if (!isBoardUser) {
      if (!managementContext && (!actor || actor.actorType === "system")) {
        return;
      }
      throw forbidden(
        "Caller identity is required to bind credential secrets to a tool connection",
      );
    }

    const boardActor = managementContext?.actor.type === "board" ? managementContext.actor : null;
    const callerUserId = boardActor?.userId ?? (actor?.actorType === "user" ? actor.actorId : null);
    const isPrivilegedBoard = Boolean(
      boardActor?.source === "local_implicit" ||
      (boardActor?.isInstanceAdmin && !boardActor?.ignoreInstanceAdmin) ||
      (!boardActor && actor?.actorSource === "local_implicit"),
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
      const memberships = await queryDb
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
      const nonOwnedCompanySecretIds = companyScopedSecrets
        .filter((secret) => secret.createdByUserId !== callerUserId)
        .map((secret) => secret.id.toLowerCase());
      if (options?.allowExistingToolConnectionReuse && nonOwnedCompanySecretIds.length > 0) {
        const connectionBindings = await queryDb
          .select({ secretId: companySecretBindings.secretId })
          .from(companySecretBindings)
          .where(
            and(
              eq(companySecretBindings.companyId, companyId),
              eq(companySecretBindings.targetType, "tool_connection"),
              inUuidArray(companySecretBindings.secretId, nonOwnedCompanySecretIds),
            ),
          );
        const alreadyBoundToConnection = new Set(
          connectionBindings.map((row) => row.secretId.toLowerCase()),
        );
        if (nonOwnedCompanySecretIds.every((id) => alreadyBoundToConnection.has(id))) {
          return;
        }
      }
      throw forbidden(
        "Only company admins or the secret creator can bind this company secret to a tool connection",
      );
    }
  }
  return assertSecretRefs;
}
