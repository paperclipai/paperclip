import { assertAgentToolAssignmentInteractions } from "../../connection-management.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../../delivery-work-notifications.js";
import { connectionActorUserId } from "../actor.js";
import { toConnection, toConnectionInstall } from "./projection.js";
import { projectEffectiveConnectionSummary } from "../profiles/projection.js";
import { actorBinding } from "../actor.js";
import { lockToolAssignmentAgents, lockToolConnectionRuntimeInputs } from "../assignment-locks.js";
import type { ActorInfo } from "../types.js";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, connectionGrantDelegations, connectionGrants, teamMembers, teams, toolAccessAuditEvents, toolConnectionInstalls, toolConnections, toolProfileBindings, toolProfileEntries, toolProfiles } from "@paperclipai/db";
import type { ToolConnection, ToolConnectionInstall, ToolConnectionInstallSnapshot, PutToolConnectionInstalls } from "@paperclipai/shared";
import { unprocessable } from "../../../errors.js";
import { permissionsImplyLowTrust } from "../../../lib/agent-permissions.js";
import { logActivity } from "../../activity-log.js";
import { agentLowTrustPermissionsSql } from "../connection-access-boundary.js";
import { safeTeamUuidSql } from "../../authorization-read-scope.js";
import { inUuidArray } from "../../../database-id-filter.js";

type InstallDependencies = {
  now: () => Date;
  getConnectionRow(idOrUid: string, companyId?: string): Promise<typeof toolConnections.$inferSelect>;
  assertOptionalAgent(companyId: string, agentId: string | null | undefined, label: string): Promise<{ id: string; permissions: unknown } | void>;
};

export async function readConnectionInstallRows(
  db: Db,
  companyId: string,
  connectionId: string,
): Promise<ToolConnectionInstall[]> {
  const rows = await db
    .select()
    .from(toolConnectionInstalls)
    .where(
      and(
        eq(toolConnectionInstalls.companyId, companyId),
        eq(toolConnectionInstalls.connectionId, connectionId),
      ),
    )
    .orderBy(
      asc(toolConnectionInstalls.targetType),
      asc(toolConnectionInstalls.targetId),
    );
  return rows.map(toConnectionInstall);
}

export async function assertPerAgentInstallAdditions(
  tx: Pick<Db, "select">,
  input: {
    companyId: string;
    connectionId: string;
    credentialPolicy: string;
    status: string;
    additions: Array<{ targetType: string; targetId: string }>;
  },
): Promise<void> {
  if (input.credentialPolicy !== "per_agent" || input.status === "draft" || input.additions.length === 0) return;
  if (input.additions.some((install) => install.targetType !== "agent")) {
    throw unprocessable(
      "A per-agent connection can only be installed for agents with an active authorization",
      { code: "agent_authorization_required" },
    );
  }
  const addedAgentIds = input.additions.map((install) => install.targetId);
  const grants = await tx.select({ id: connectionGrants.id, subjectAgentId: connectionGrants.subjectAgentId })
    .from(connectionGrants)
    .where(and(
      eq(connectionGrants.companyId, input.companyId),
      eq(connectionGrants.connectionId, input.connectionId),
      eq(connectionGrants.kind, "agent"),
      eq(connectionGrants.status, "active"),
    ));
  const authorized = new Set(grants.map((grant) => grant.subjectAgentId).filter((id): id is string => id !== null));
  if (grants.length > 0) {
    const delegations = await tx.select({ agentId: connectionGrantDelegations.agentId })
      .from(connectionGrantDelegations)
      .where(and(
        eq(connectionGrantDelegations.companyId, input.companyId),
        inUuidArray(connectionGrantDelegations.grantId, grants.map((grant) => grant.id)),
      ));
    for (const delegation of delegations) authorized.add(delegation.agentId);
  }
  const unauthorizedIds = addedAgentIds.filter((agentId) => !authorized.has(agentId));
  if (unauthorizedIds.length === 0) return;
  const rows = await tx.select({ id: agents.id, name: agents.name }).from(agents)
    .where(and(eq(agents.companyId, input.companyId), inArray(agents.id, unauthorizedIds)));
  const names = new Map(rows.map((row) => [row.id, row.name]));
  const unauthorizedAgents = unauthorizedIds.map((agentId) => ({ agentId, name: names.get(agentId) ?? agentId }));
  throw unprocessable(
    `These agents have no active authorization for this connection: ${unauthorizedAgents.map((agent) => agent.name).join(", ")}`,
    { code: "agent_authorization_required", unauthorizedAgents },
  );
}

export function createConnectionInstalls(db: Db, { now, getConnectionRow, assertOptionalAgent }: InstallDependencies) {
  async function appProfileForConnection(
    dbClient: Pick<Db, "select" | "insert" | "delete">,
    connection: typeof toolConnections.$inferSelect,
  ) {
    const profileKey = `app:${connection.id}`;
    let [profile] = await dbClient
      .select()
      .from(toolProfiles)
      .where(
        and(
          eq(toolProfiles.companyId, connection.companyId),
          eq(toolProfiles.profileKey, profileKey),
        ),
      )
      .limit(1);
    if (!profile) {
      const [sameName] = await dbClient
        .select({ id: toolProfiles.id })
        .from(toolProfiles)
        .where(
          and(
            eq(toolProfiles.companyId, connection.companyId),
            eq(toolProfiles.name, connection.name),
          ),
        )
        .limit(1);
      const profileName = sameName
        ? `${connection.name} (${connection.id.replace(/-/g, "").slice(0, 8)})`
        : connection.name;
      [profile] = await dbClient
        .insert(toolProfiles)
        .values({
          companyId: connection.companyId,
          profileKey,
          name: profileName,
          description: `Access profile for ${connection.name}.`,
          status: "active",
          defaultAction: "deny",
          metadata: {
            source: "tool_connection_install",
            connectionId: connection.id,
          },
        })
        .returning();
    }
    // Installation controls where a connection is exposed, not which actions
    // it grants. The app wizard's catalog-entry includes are the authority for
    // action selection, so remove the legacy connection-wide include that used
    // to silently turn every installed action on.
    await dbClient
      .delete(toolProfileEntries)
      .where(
        and(
          eq(toolProfileEntries.companyId, connection.companyId),
          eq(toolProfileEntries.profileId, profile.id),
          eq(toolProfileEntries.selectorType, "connection"),
          eq(toolProfileEntries.effect, "include"),
          eq(toolProfileEntries.connectionId, connection.id),
        ),
      );
    return profile;
  }

  async function listConnectionInstalls(
    connectionId: string,
    companyId?: string,
    existingConnection?: typeof toolConnections.$inferSelect,
  ): Promise<ToolConnectionInstall[]> {
    const connection =
      existingConnection
      && (existingConnection.id === connectionId || existingConnection.uid === connectionId)
      && (companyId === undefined || existingConnection.companyId === companyId)
        ? existingConnection
        : await getConnectionRow(connectionId, companyId);
    return readConnectionInstallRows(db, connection.companyId, connection.id);
  }

  async function resolveInstalledConnectionsForAgent(
    companyId: string,
    agentId: string,
    options?: { agentVerified?: boolean; view?: "full" | "connections"; lowTrust?: boolean },
  ): Promise<ToolConnection[]> {
    const companyInstallAllowedSql = options?.lowTrust
      ? sql`false`
      : sql`not exists (
          select 1 from ${agents}
          where ${agents.id} = ${agentId}
            and ${agents.companyId} = ${companyId}
            and ${agentLowTrustPermissionsSql(agents.permissions)}
        )`;
    const teamInstallSql = sql` or (${toolConnectionInstalls.targetType} = 'team' and exists (
      select 1 from ${teamMembers} tm
      join ${teams} t on t.id = tm.team_id and t.company_id = tm.company_id
      where tm.company_id = ${toolConnectionInstalls.companyId}
        and tm.team_id = ${safeTeamUuidSql(sql`${toolConnectionInstalls.targetId}`)}
        and tm.subject_type = 'agent'
        and tm.subject_id = ${agentId}
        and t.archived_at is null
    ))`;
    if (options?.view === "connections") {
      const summaryQuery = db
        .select({
          id: toolConnections.id,
          companyId: toolConnections.companyId,
          applicationId: toolConnections.applicationId,
          name: toolConnections.name,
          uid: toolConnections.uid,
          connectionKind: toolConnections.connectionKind,
          connectionPurpose: toolConnections.connectionPurpose,
          ownership: toolConnections.ownership,
          transport: toolConnections.transport,
          authKind: toolConnections.authKind,
          credentialSource: toolConnections.credentialSource,
          credentialPolicy: toolConnections.credentialPolicy,
          status: toolConnections.status,
          enabled: toolConnections.enabled,
          agentInstructions: toolConnections.agentInstructions,
          healthStatus: toolConnections.healthStatus,
          healthCheckedAt: toolConnections.healthCheckedAt,
          createdByAgentId: toolConnections.createdByAgentId,
          createdByUserId: toolConnections.createdByUserId,
          createdAt: toolConnections.createdAt,
          updatedAt: toolConnections.updatedAt,
          configSourceTemplateKey: sql<string | null>`${toolConnections.config} ->> 'sourceTemplateKey'`,
          configProvider: sql<string | null>`${toolConnections.config} ->> 'provider'`,
          configConnectionMethodKey: sql<string | null>`case when ${toolConnections.agentInstructions} is not null then ${toolConnections.config} ->> 'connectionMethodKey' else null end`,
          configMethodConfig: sql<Record<string, unknown> | null>`case when ${toolConnections.agentInstructions} is not null then ${toolConnections.config} -> 'methodConfig' else null end`,
          transportSourceTemplateKey: sql<string | null>`case when ${toolConnections.agentInstructions} is not null then ${toolConnections.transportConfig} ->> 'sourceTemplateKey' else null end`,
          transportConnectionMethodKey: sql<string | null>`case when ${toolConnections.agentInstructions} is not null then ${toolConnections.transportConfig} ->> 'connectionMethodKey' else null end`,
          transportMethodConfig: sql<Record<string, unknown> | null>`case when ${toolConnections.agentInstructions} is not null then ${toolConnections.transportConfig} -> 'methodConfig' else null end`,
        })
        .from(toolConnections)
        .where(
          and(
            eq(toolConnections.companyId, companyId),
            sql`exists (
              select 1 from ${toolConnectionInstalls}
              where ${toolConnectionInstalls.companyId} = ${toolConnections.companyId}
                and ${toolConnectionInstalls.connectionId} = ${toolConnections.id}
                and (
                  (${toolConnectionInstalls.targetType} = 'agent' and ${toolConnectionInstalls.targetId} = ${agentId})
                  ${teamInstallSql}
                  or (
                    ${toolConnectionInstalls.targetType} = 'company'
                    and ${toolConnectionInstalls.targetId} = ${companyId}
                    and ${companyInstallAllowedSql}
                  )
                )
            )`,
          ),
        )
        .orderBy(asc(toolConnections.name));
      let rows;
      if (!options?.agentVerified) {
        const summaryPromise = summaryQuery.then((result) => result);
        summaryPromise.catch(() => undefined);
        [, rows] = await Promise.all([
          assertOptionalAgent(
            companyId,
            agentId,
            "Tool connection install agent",
          ),
          summaryPromise,
        ]);
      } else {
        rows = await summaryQuery;
      }
      return rows.map((row) => {
        const config: Record<string, unknown> = {};
        if (row.configSourceTemplateKey !== null) config.sourceTemplateKey = row.configSourceTemplateKey;
        if (row.configProvider !== null) config.provider = row.configProvider;
        if (row.configConnectionMethodKey !== null) config.connectionMethodKey = row.configConnectionMethodKey;
        if (row.configMethodConfig !== null) config.methodConfig = row.configMethodConfig;
        const transportConfig: Record<string, unknown> = {};
        if (row.transportSourceTemplateKey !== null) transportConfig.sourceTemplateKey = row.transportSourceTemplateKey;
        if (row.transportConnectionMethodKey !== null) transportConfig.connectionMethodKey = row.transportConnectionMethodKey;
        if (row.transportMethodConfig !== null) transportConfig.methodConfig = row.transportMethodConfig;
        return projectEffectiveConnectionSummary({
          id: row.id,
          companyId: row.companyId,
          applicationId: row.applicationId,
          name: row.name,
          uid: row.uid,
          connectionKind: row.connectionKind,
          connectionPurpose: row.connectionPurpose,
          ownership: row.ownership,
          transport: row.transport,
          authKind: row.authKind,
          credentialSource: row.credentialSource,
          credentialPolicy: row.credentialPolicy,
          status: row.status,
          enabled: row.enabled,
          agentInstructions: row.agentInstructions,
          healthStatus: row.healthStatus,
          healthCheckedAt: row.healthCheckedAt,
          createdByAgentId: row.createdByAgentId,
          createdByUserId: row.createdByUserId,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
          config,
          transportConfig,
        });
      });
    }
    const installRowsQuery = db
      .select()
      .from(toolConnectionInstalls)
      .where(
        and(
          eq(toolConnectionInstalls.companyId, companyId),
          options?.lowTrust
            ? sql`((${toolConnectionInstalls.targetType} = 'agent' and ${toolConnectionInstalls.targetId} = ${agentId})${teamInstallSql})`
            : sql`((${toolConnectionInstalls.targetType} = 'agent' and ${toolConnectionInstalls.targetId} = ${agentId})${teamInstallSql} or (${toolConnectionInstalls.targetType} = 'company' and ${toolConnectionInstalls.targetId} = ${companyId}))`,
        ),
      );
    let installRows: Array<typeof toolConnectionInstalls.$inferSelect>;
    let lowTrust = Boolean(options?.lowTrust);
    if (!options?.agentVerified) {
      const installRowsPromise = installRowsQuery.then((rows) => rows);
      installRowsPromise.catch(() => undefined);
      const [agentRow, fetchedRows] = await Promise.all([
        assertOptionalAgent(
          companyId,
          agentId,
          "Tool connection install agent",
        ),
        installRowsPromise,
      ]);
      installRows = fetchedRows;
      if (permissionsImplyLowTrust(agentRow?.permissions)) lowTrust = true;
    } else {
      installRows = await installRowsQuery;
    }
    if (lowTrust) {
      installRows = installRows.filter(
        (install) =>
          (install.targetType === "agent" && install.targetId === agentId)
          || install.targetType === "team",
      );
    }
    if (installRows.length === 0) return [];
    const connectionIds = [
      ...new Set(installRows.map((install) => install.connectionId)),
    ];
    const rows = await db
      .select()
      .from(toolConnections)
      .where(
        and(
          eq(toolConnections.companyId, companyId),
          inArray(toolConnections.id, connectionIds),
        ),
      )
      .orderBy(asc(toolConnections.name));
    return rows.map((row) => ({
      ...toConnection(row),
      installs: installRows
        .filter((install) => install.connectionId === row.id)
        .map(toConnectionInstall),
    }));
  }
  return {
    resolveInstalledConnectionsForAgent,
    listConnectionInstalls,
    putConnectionInstalls: async (
      connectionId: string,
      input: PutToolConnectionInstalls,
      actor?: ActorInfo,
    ): Promise<ToolConnectionInstallSnapshot> => {
      await actor?.managementContext?.reauthorize();
      const connection = await getConnectionRow(connectionId);
      const requested = new Map(
        input.installs.map((install) => [
          `${install.targetType}:${install.targetId}`,
          install,
        ]),
      );
      for (const install of requested.values()) {
        if (install.targetType === "company") {
          if (install.targetId !== connection.companyId)
            throw unprocessable(
              "Company installs must target the connection company",
            );
        } else if (install.targetType === "team") {
          const [team] = await db
            .select({ id: teams.id })
            .from(teams)
            .where(
              and(
                eq(teams.id, install.targetId),
                eq(teams.companyId, connection.companyId),
                isNull(teams.archivedAt),
              ),
            )
            .limit(1);
          if (!team) {
            throw unprocessable(
              "Tool connection install team must belong to the connection company",
            );
          }
        } else {
          await assertOptionalAgent(
            connection.companyId,
            install.targetId,
            "Tool connection install agent",
          );
        }
      }
      const markAgentAccessConfigured = connection.connectionPurpose !== "ai"
        && connection.config.agentAccessConfigured !== true;
      const markMcpAccessConfigured = connection.transport === "mcp_remote"
        && connection.config.mcpAgentAccessConfigured !== true;
      const accessMarkerPatch = {
        ...(markAgentAccessConfigured ? { agentAccessConfigured: true } : {}),
        ...(markMcpAccessConfigured ? { mcpAgentAccessConfigured: true } : {}),
      };
      const markAccessConfigured = Object.keys(accessMarkerPatch).length > 0;
      const accessExtensions: Array<{
        targetType: "company" | "agent" | "team";
        targetId: string;
        profileId: string;
      }> = [];
      await db.transaction(async (tx) => {
        if (connection.connectionPurpose === "ai") await notifyDeliveryWork(tx, DELIVERY_QUEUES.connection, connection.companyId);
        await lockToolConnectionRuntimeInputs(tx, connection.companyId, connection.id);
        if (markAccessConfigured) {
          // Preserve explicit install selections (including zero agents) across
          // OAuth and uninstalls. Merge in SQL so concurrent changes stay intact.
          const patchJson = JSON.stringify(accessMarkerPatch);
          await tx.update(toolConnections).set({
            config: sql`${toolConnections.config} || ${patchJson}::jsonb`,
            transportConfig: sql`${toolConnections.transportConfig} || ${patchJson}::jsonb`,
            updatedAt: now(),
          }).where(and(
            eq(toolConnections.companyId, connection.companyId),
            eq(toolConnections.id, connection.id),
          ));
        }
        const existing = await tx
          .select()
          .from(toolConnectionInstalls)
          .where(
            and(
              eq(toolConnectionInstalls.companyId, connection.companyId),
              eq(toolConnectionInstalls.connectionId, connection.id),
            ),
          );
        const existingKeys = new Set(
          existing.map(
            (install) => `${install.targetType}:${install.targetId}`,
          ),
        );
        const bindings = await tx.select({ targetType: toolProfileBindings.targetType, targetId: toolProfileBindings.targetId })
          .from(toolProfileBindings).innerJoin(toolProfiles, eq(toolProfiles.id, toolProfileBindings.profileId))
          .where(and(eq(toolProfileBindings.companyId, connection.companyId), eq(toolProfiles.companyId, connection.companyId), eq(toolProfiles.profileKey, `app:${connection.id}`)));
        const sourceAgentId = actor?.managementContext?.actor.type === "agent" ? actor.managementContext.actor.agentId
          : actor?.actorType === "agent" ? actor.actorId : null;
        await lockToolAssignmentAgents(tx, connection.companyId, [...existing, ...requested.values(), ...bindings], sourceAgentId);
        const changedAgentIds = [...existing.filter(install => !requested.has(`${install.targetType}:${install.targetId}`)),
          ...[...requested.entries()].filter(([key]) => !existingKeys.has(key)).map(([, install]) => install)]
          .filter(install => install.targetType === "agent").map(install => install.targetId);
        await assertAgentToolAssignmentInteractions(tx as unknown as Db, sourceAgentId, connection.companyId, changedAgentIds, false);
        const additions = [...requested.entries()]
          .filter(([key]) => !existingKeys.has(key))
          .map(([, install]) => install);
        const [currentConnection] = await tx.select({ credentialPolicy: toolConnections.credentialPolicy, status: toolConnections.status })
          .from(toolConnections)
          .where(and(eq(toolConnections.companyId, connection.companyId), eq(toolConnections.id, connection.id)))
          .limit(1);
        if (currentConnection) {
          await assertPerAgentInstallAdditions(tx, {
            companyId: connection.companyId,
            connectionId: connection.id,
            credentialPolicy: currentConnection.credentialPolicy,
            status: currentConnection.status,
            additions,
          });
        }
        const removals = existing.filter(
          (install) =>
            !requested.has(`${install.targetType}:${install.targetId}`),
        );
        const removeIds = removals.map((install) => install.id);
        if (removeIds.length > 0) {
          await tx
            .delete(toolConnectionInstalls)
            .where(inArray(toolConnectionInstalls.id, removeIds));
          // Uninstalling must also drop the binding this path created. Installing
          // writes both an install row and a profile binding, so deleting only the
          // install row leaves a binding that no surface can see or remove. The
          // install row is the reach gate (`mintConnectionTokenForAgent` fails with
          // `installation_required`, and the heartbeat only hands over installed
          // connections), so a stale binding grants no reach on its own — but it
          // still makes `finishApp`, which rebuilds `access` from the bindings,
          // read a target the operator already removed.
          //
          // Only managed connection-access bindings are removed. For tool
          // connections, `finishApp` (`app_gallery_finish`) and
          // `putConnectionInstalls` (`tool_connection_install`) share the same
          // `app:<connectionId>` access boundary, so removing an install target
          // must also remove any `app_gallery_finish` binding for that target;
          // otherwise the Permissions UI still displays the removed agent as
          // Allowed while runtime denies it with `deny_connection_not_installed`.
          // A binding authored outside the managed app access flow carries a
          // different source and survives an uninstall.
          const [installProfile] = await tx
            .select({ id: toolProfiles.id })
            .from(toolProfiles)
            .where(
              and(
                eq(toolProfiles.companyId, connection.companyId),
                eq(toolProfiles.profileKey, `app:${connection.id}`),
              ),
            )
            .limit(1);
          if (installProfile) {
            const managedSourceCondition = connection.connectionPurpose === "tool"
              ? sql`${toolProfileBindings.metadata}->>'source' in ('tool_connection_install', 'app_gallery_finish')`
              : sql`${toolProfileBindings.metadata}->>'source' = 'tool_connection_install'`;
            for (const install of removals) {
              await tx
                .delete(toolProfileBindings)
                .where(
                  and(
                    eq(toolProfileBindings.companyId, connection.companyId),
                    eq(toolProfileBindings.profileId, installProfile.id),
                    eq(toolProfileBindings.targetType, install.targetType),
                    eq(toolProfileBindings.targetId, install.targetId),
                    managedSourceCondition,
                  ),
                );
            }
          }
        }
        if (additions.length > 0) {
          await tx.insert(toolConnectionInstalls).values(
            additions.map((install) => ({
              companyId: connection.companyId,
              connectionId: connection.id,
              targetType: install.targetType,
              targetId: install.targetId,
              createdByAgentId:
                actor?.actorType === "agent" ? (actor.actorId ?? null) : null,
              createdByUserId:
                connectionActorUserId(actor),
            })),
          );
        }
        if (requested.size > 0 && connection.connectionPurpose !== "ai") {
          const profile = await appProfileForConnection(tx, connection);
          for (const install of additions) {
            const [binding] = await tx
              .insert(toolProfileBindings)
              .values({
                companyId: connection.companyId,
                profileId: profile.id,
                targetType: install.targetType,
                targetId: install.targetId,
                priority: 100,
                metadata: {
                  source: "tool_connection_install",
                  connectionId: connection.id,
                },
                createdByAgentId:
                  actor?.actorType === "agent" ? (actor.actorId ?? null) : null,
                createdByUserId:
                  connectionActorUserId(actor),
              })
              .onConflictDoNothing()
              .returning({ id: toolProfileBindings.id });
            if (binding)
              accessExtensions.push({
                targetType: install.targetType,
                targetId: install.targetId,
                profileId: profile.id,
              });
          }
        }
        if (markAccessConfigured || removeIds.length > 0 || additions.length > 0) {
          const binding = actorBinding(actor);
          await tx.insert(toolAccessAuditEvents).values({
            companyId: connection.companyId,
            connectionId: connection.id,
            actorType: binding.actorType ?? "system",
            actorId: binding.actorId,
            action: "connection_installs.changed",
            outcome: "success",
            reasonCode: "installs_changed",
            details: {
              ...(markAgentAccessConfigured ? { agentAccessConfigured: true } : {}),
              ...(markMcpAccessConfigured ? { mcpAgentAccessConfigured: true } : {}),
              added: additions.map((install) => ({
                targetType: install.targetType,
                targetId: install.targetId,
              })),
              removed: existing
                .filter((install) => removeIds.includes(install.id))
                .map((install) => ({
                  targetType: install.targetType,
                  targetId: install.targetId,
                })),
            },
          });
        }
      });
      for (const extension of accessExtensions) {
        await logActivity(db, {
          companyId: connection.companyId,
          actorType: actor?.actorType ?? "system",
          actorId: actor?.actorId ?? "system",
          action: "tool_connection.install_access_extended",
          entityType: "tool_connection",
          entityId: connection.id,
          details: extension,
        });
      }
      return {
        connectionId: connection.id,
        installs: await listConnectionInstalls(
          connection.id,
          connection.companyId,
        ),
      };
    },
    ensureAgentConnectionInstalls: async (
      connectionId: string,
      agentIds: readonly string[],
      actor?: ActorInfo,
    ): Promise<ToolConnectionInstallSnapshot> => {
      await actor?.managementContext?.reauthorize();
      const connection = await getConnectionRow(connectionId);
      const uniqueAgentIds = [...new Set(agentIds)];
      for (const agentId of uniqueAgentIds) {
        await assertOptionalAgent(
          connection.companyId,
          agentId,
          "Tool connection install agent",
        );
      }
      if (uniqueAgentIds.length > 0) {
        await db.transaction(async (tx) => {
          await lockToolConnectionRuntimeInputs(tx, connection.companyId, connection.id);
          const existing = await tx
            .select()
            .from(toolConnectionInstalls)
            .where(
              and(
                eq(toolConnectionInstalls.companyId, connection.companyId),
                eq(toolConnectionInstalls.connectionId, connection.id),
              ),
            );
          const hasCompanyInstall = existing.some(
            (install) =>
              install.targetType === "company" && install.targetId === connection.companyId,
          );
          if (hasCompanyInstall) return;
          const existingAgentIds = new Set(
            existing
              .filter((install) => install.targetType === "agent")
              .map((install) => install.targetId),
          );
          const additions = uniqueAgentIds
            .filter((agentId) => !existingAgentIds.has(agentId))
            .map((agentId) => ({ targetType: "agent" as const, targetId: agentId }));
          if (additions.length === 0) return;
          const sourceAgentId =
            actor?.managementContext?.actor.type === "agent"
              ? actor.managementContext.actor.agentId
              : actor?.actorType === "agent"
                ? actor.actorId
                : null;
          await lockToolAssignmentAgents(
            tx,
            connection.companyId,
            [...existing, ...additions],
            sourceAgentId,
          );
          await assertAgentToolAssignmentInteractions(
            tx as unknown as Db,
            sourceAgentId,
            connection.companyId,
            additions.map((install) => install.targetId),
            false,
          );
          await tx.insert(toolConnectionInstalls).values(
            additions.map((install) => ({
              companyId: connection.companyId,
              connectionId: connection.id,
              targetType: install.targetType,
              targetId: install.targetId,
              createdByAgentId:
                actor?.actorType === "agent" ? (actor.actorId ?? null) : null,
              createdByUserId: connectionActorUserId(actor),
            })),
          );
          await logActivity(tx as unknown as Db, {
            companyId: connection.companyId,
            actorType: actor?.actorType ?? "system",
            actorId: actor?.actorId ?? "system",
            action: "tool_connection.installs_updated",
            entityType: "tool_connection",
            entityId: connection.id,
            details: {
              added: additions,
              removed: [],
            },
          });
        });
      }
      return {
        connectionId: connection.id,
        installs: await listConnectionInstalls(
          connection.id,
          connection.companyId,
        ),
      };
    },
  };
}
