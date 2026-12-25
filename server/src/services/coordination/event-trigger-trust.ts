import { and, eq, inArray } from "drizzle-orm";
import { agents, projects, recordDatabases, type Db } from "@paperclipai/db";
import {
  evaluateEffectivePermissions,
  loadDatabasePermissionRows,
  type RecordServiceActor,
} from "../records/common.js";
import { resolveCoreTrustPreset } from "../trust-preset-resolver.js";

export interface RecordEventTriggerTrustCandidate {
  assigneeAgentId: string | null;
  projectId: string | null;
}

/**
 * Filters record_event / review_event routine triggers by verifying that the
 * routine's assigneeAgentId has `read` permission on `databaseId` (so a
 * standard-trust or any other agent's routine never fires on a restricted DB
 * it cannot read).
 */
export async function filterRecordEventTriggersForTrustInTx<
  T extends RecordEventTriggerTrustCandidate,
>(params: {
  tx: Db;
  companyId: string;
  databaseId?: string;
  triggers: readonly T[];
}): Promise<T[]> {
  const { tx, companyId, databaseId, triggers } = params;
  if (triggers.length === 0) {
    return [];
  }

  if (!databaseId) {
    return [...triggers];
  }

  const [database, permRows] = await Promise.all([
    tx
      .select({
        id: recordDatabases.id,
        accessMode: recordDatabases.accessMode,
        createdByUserId: recordDatabases.createdByUserId,
      })
      .from(recordDatabases)
      .where(and(eq(recordDatabases.companyId, companyId), eq(recordDatabases.id, databaseId)))
      .limit(1)
      .then((rows) => rows[0] ?? null),
    loadDatabasePermissionRows(tx, companyId, databaseId),
  ]);

  if (!database) {
    return [];
  }

  const assigneeIds = [
    ...new Set(
      triggers
        .map((t) => t.assigneeAgentId)
        .filter((id): id is string => Boolean(id)),
    ),
  ];

  const projectIds = [
    ...new Set(
      triggers
        .map((t) => t.projectId)
        .filter((id): id is string => Boolean(id)),
    ),
  ];

  const [assigneeRows, projectRows] = await Promise.all([
    assigneeIds.length > 0
      ? tx
          .select({
            id: agents.id,
            companyId: agents.companyId,
            role: agents.role,
            permissions: agents.permissions,
          })
          .from(agents)
          .where(and(eq(agents.companyId, companyId), inArray(agents.id, assigneeIds)))
      : Promise.resolve([]),
    projectIds.length > 0
      ? tx
          .select({
            id: projects.id,
            companyId: projects.companyId,
            executionWorkspacePolicy: projects.executionWorkspacePolicy,
          })
          .from(projects)
          .where(and(eq(projects.companyId, companyId), inArray(projects.id, projectIds)))
      : Promise.resolve([]),
  ]);

  const agentById = new Map(assigneeRows.map((a) => [a.id, a]));
  const projectById = new Map(projectRows.map((p) => [p.id, p]));

  return triggers.filter((item) => {
    if (!item.assigneeAgentId) {
      return database.accessMode !== "restricted";
    }
    const agent = agentById.get(item.assigneeAgentId);
    if (!agent) return false;
    const project = item.projectId ? (projectById.get(item.projectId) ?? null) : null;
    const trust = resolveCoreTrustPreset({ companyId, agent, project });

    const agentActor: RecordServiceActor = {
      actorType: "agent",
      actorId: agent.id,
      userId: null,
      agentId: agent.id,
      agentRole: agent.role,
      trustPreset: trust.kind === "standard" ? "standard" : "low_trust_review",
      isPositivelyLowTrust: trust.kind === "low_trust_review",
      unverifiedRun: false,
      trustDeniedDetail: trust.kind === "denied" ? trust.detail : null,
    };
    return evaluateEffectivePermissions(agentActor, database, permRows).read;
  });
}
